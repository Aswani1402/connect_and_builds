import hashlib
import hmac
import json
import os
import secrets
import time
from collections import defaultdict, deque
from datetime import date, datetime, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field
from sqlalchemy import or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from apps.api.src.core.security import log_audit_event, require_roles
from apps.api.src.core.ssrf import OutboundUrlError, validate_outbound_webhook_url
from apps.api.src.core.webhooks import (
    _attempt_delivery,
    build_rfq_comparison_data,
    dispatch_due_comparison_jobs,
    emit_integration_event_best_effort,
    encrypt_webhook_secret,
    resolve_comparison_window_minutes,
    schedule_comparison_window_if_configured,
)
from apps.api.src.modules.procurement import (
    _is_unique_violation,
    generate_requirement_code,
    generate_rfq_number,
)
from packages.db.models import (
    ActiveRFQLineItemClaim,
    ExternalVendorReference,
    InboundIdempotencyRecord,
    Integration,
    IntegrationCredential,
    Material,
    MaterialAlias,
    Organization,
    Project,
    RFQ,
    RFQLineItem,
    RFQVendorInvitation,
    Requirement,
    RequirementLineItem,
    Service,
    User,
    Vendor,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookScheduledJob,
    PurchaseOrder,
    PurchaseOrderItem,
)
from packages.db.session import get_db

router = APIRouter(prefix="/integrations", tags=["Builder Integration Framework"])

# Lightweight in-process sliding-window rate limiter per API key (max 120 req / 60s)
_RATE_WINDOW_SEC = 60
_RATE_MAX_REQUESTS = 120
_rate_buckets: Dict[str, deque] = defaultdict(deque)
ALLOWED_WEBHOOK_EVENTS = {
    "rfq.created",
    "quote.received",
    "rfq.comparison_ready",
    "rfq.completed",
    "purchase_order.created",
    "purchase_order.status_updated",
}


def _hash_api_key(raw_key: str) -> str:
    return hashlib.sha256(raw_key.strip().encode("utf-8")).hexdigest()


def _is_valid_webhook_url(url: str) -> bool:
    try:
        validate_outbound_webhook_url(url, resolve_dns=True)
        return True
    except OutboundUrlError:
        return False


def _ensure_builder_org(user: User, db: Session) -> Organization:
    org = db.query(Organization).filter(Organization.id == user.org_id).first()
    if not org or org.org_type == "vendor" or not bool(org.is_active):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Builder or administrator organization required for integration settings.",
        )
    return org


def _get_or_create_org_integration(db: Session, org: Organization) -> Integration:
    intg = (
        db.query(Integration)
        .filter(Integration.org_id == org.id)
        .order_by(Integration.created_at.asc())
        .first()
    )
    if not intg:
        intg = Integration(
            org_id=org.id,
            provider="generic",
            display_name=f"{org.name} Builder Integration",
            is_enabled=True,
            comparison_window_minutes=30,
        )
        db.add(intg)
        db.flush()
    return intg


def require_integration_auth(
    request: Request,
    authorization: Optional[str] = Header(None, alias="Authorization"),
    db: Session = Depends(get_db),
) -> tuple[IntegrationCredential, Integration, str]:
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(
            status_code=status.HTTP_401_UNAUTHORIZED,
            detail="Missing or invalid Authorization: Bearer <API_KEY> header.",
        )
    raw_key = authorization[7:].strip()
    if not raw_key or len(raw_key) < 16:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="Invalid API key format.")

    key_hash = _hash_api_key(raw_key)
    cred = (
        db.query(IntegrationCredential)
        .filter(IntegrationCredential.api_key_hash == key_hash)
        .first()
    )
    if not cred or not cred.is_active or cred.revoked_at is not None:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="API key is invalid or revoked.")

    if not cred.org_id:
        raise HTTPException(status_code=status.HTTP_401_UNAUTHORIZED, detail="API key is invalid or revoked.")
    org = db.query(Organization).filter(Organization.id == cred.org_id).first()
    if not org or not bool(org.is_active) or org.org_type == "vendor":
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Organisation is inactive.")

    intg = None
    if cred.integration_id:
        intg = db.query(Integration).filter(Integration.id == cred.integration_id).first()
    else:
        intg = db.query(Integration).filter(Integration.org_id == cred.org_id).first()
    if (
        not intg
        or not intg.is_enabled
        or str(intg.org_id or "") != str(cred.org_id or "")
    ):
        raise HTTPException(status_code=status.HTTP_403_FORBIDDEN, detail="Integration is disabled for this organisation.")

    # Sliding-window rate limit check
    now_ts = time.time()
    bucket = _rate_buckets[cred.id]
    while bucket and (now_ts - bucket[0]) > _RATE_WINDOW_SEC:
        bucket.popleft()
    if len(bucket) >= _RATE_MAX_REQUESTS:
        raise HTTPException(status_code=status.HTTP_429_TOO_MANY_REQUESTS, detail="Rate limit exceeded.")
    bucket.append(now_ts)

    cred.last_used_at = datetime.now(timezone.utc)
    db.commit()
    return cred, intg, cred.org_id


# ---------------------------------------------------------------------------
# Portal Management Endpoints (Builder Settings -> Integrations -> API & Webhooks)
# ---------------------------------------------------------------------------

class UpdateIntegrationConfigRequest(BaseModel):
    display_name: Optional[str] = None
    provider: Optional[str] = None
    is_enabled: Optional[bool] = None
    comparison_window_minutes: Optional[int] = None


class CreateApiKeyRequest(BaseModel):
    label: Optional[str] = None


class ConfigureWebhookRequest(BaseModel):
    url: str
    subscribed_events: List[str] = Field(default_factory=lambda: ["rfq.created", "quote.received", "rfq.completed"])
    is_enabled: bool = True
    rotate_secret: bool = False


@router.get("/config")
def get_integration_config(
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org = _ensure_builder_org(user, db)
    intg = _get_or_create_org_integration(db, org)
    db.commit()

    creds = (
        db.query(IntegrationCredential)
        .filter(IntegrationCredential.org_id == org.id)
        .order_by(IntegrationCredential.created_at.desc())
        .all()
    )
    endpoints = (
        db.query(WebhookEndpoint)
        .filter(WebhookEndpoint.integration_id == intg.id)
        .order_by(WebhookEndpoint.created_at.desc())
        .all()
    )
    deliveries = (
        db.query(WebhookDelivery)
        .filter(WebhookDelivery.org_id == org.id)
        .order_by(WebhookDelivery.created_at.desc())
        .limit(50)
        .all()
    )
    recent_reqs = (
        db.query(Requirement)
        .filter(Requirement.org_id == org.id, Requirement.source != "portal")
        .order_by(Requirement.created_at.desc())
        .limit(20)
        .all()
    )

    return {
        "integration": {
            "id": intg.id,
            "org_id": intg.org_id,
            "provider": intg.provider,
            "display_name": intg.display_name,
            "is_enabled": bool(intg.is_enabled),
            "comparison_window_minutes": resolve_comparison_window_minutes(intg),
        },
        "api_keys": [
            {
                "id": c.id,
                "key_prefix": c.key_prefix or c.client_id,
                "integration_name": c.integration_name,
                "is_active": bool(c.is_active) and c.revoked_at is None,
                "created_at": c.created_at.isoformat() if c.created_at else None,
                "last_used_at": c.last_used_at.isoformat() if getattr(c, "last_used_at", None) else None,
                "revoked_at": c.revoked_at.isoformat() if getattr(c, "revoked_at", None) else None,
            }
            for c in creds
            if c.api_key_hash is not None
        ],
        "webhook": (
            {
                "id": endpoints[0].id,
                "url": endpoints[0].url,
                "secret_prefix": endpoints[0].secret_prefix,
                "subscribed_events": json.loads(endpoints[0].subscribed_events or "[]"),
                "is_enabled": bool(endpoints[0].is_enabled),
                "last_verified_at": endpoints[0].last_verified_at.isoformat() if endpoints[0].last_verified_at else None,
            }
            if endpoints
            else None
        ),
        "deliveries": [
            {
                "id": d.id,
                "event_id": d.event_id,
                "event_type": d.event_type,
                "entity_type": d.entity_type,
                "entity_id": d.entity_id,
                "status": d.status,
                "attempt_count": d.attempt_count,
                "last_http_status": d.last_http_status,
                "last_error": d.last_error,
                "next_retry_at": d.next_retry_at.isoformat() if d.next_retry_at else None,
                "delivered_at": d.delivered_at.isoformat() if d.delivered_at else None,
                "created_at": d.created_at.isoformat() if d.created_at else None,
            }
            for d in deliveries
        ],
        "recent_inbound_requirements": [
            {
                "id": r.id,
                "requirement_code": r.requirement_code,
                "external_id": r.external_id,
                "title": r.title,
                "source": r.source,
                "status": r.status,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in recent_reqs
        ],
        "scheduled_jobs": [
            {
                "id": sj.id,
                "rfq_id": sj.rfq_id,
                "event_type": sj.event_type,
                "status": sj.status,
                "scheduled_for": sj.scheduled_for.isoformat() if sj.scheduled_for else None,
                "dispatched_at": sj.dispatched_at.isoformat() if sj.dispatched_at else None,
            }
            for sj in db.query(WebhookScheduledJob)
            .filter(WebhookScheduledJob.org_id == org.id)
            .order_by(WebhookScheduledJob.created_at.desc())
            .limit(20)
            .all()
        ],
    }


@router.patch("/config")
def update_integration_config(
    req: UpdateIntegrationConfigRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org = _ensure_builder_org(user, db)
    intg = _get_or_create_org_integration(db, org)
    if req.display_name is not None and req.display_name.strip():
        intg.display_name = req.display_name.strip()[:255]
    if req.provider is not None and req.provider.strip():
        intg.provider = req.provider.strip()[:50]
    if req.is_enabled is not None:
        intg.is_enabled = bool(req.is_enabled)
    if req.comparison_window_minutes is not None:
        val = int(req.comparison_window_minutes)
        if val < 0 or val > 1440:
            raise HTTPException(status_code=400, detail="comparison_window_minutes must be between 0 and 1440.")
        intg.comparison_window_minutes = val
    db.commit()
    log_audit_event(
        db,
        "INTEGRATION_CONFIG_UPDATED",
        "integration",
        intg.id,
        user=user,
        org_id=org.id,
        details={"is_enabled": intg.is_enabled, "provider": intg.provider, "comparison_window_minutes": resolve_comparison_window_minutes(intg)},
    )
    return {
        "id": intg.id,
        "display_name": intg.display_name,
        "provider": intg.provider,
        "is_enabled": bool(intg.is_enabled),
        "comparison_window_minutes": resolve_comparison_window_minutes(intg),
    }


@router.post("/api-keys")
def generate_api_key(
    req: CreateApiKeyRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    """Generate a new API key (shown ONCE; stored strictly as SHA-256 hash)."""
    org = _ensure_builder_org(user, db)
    intg = _get_or_create_org_integration(db, org)

    key_mode = (os.getenv("INTEGRATION_KEY_MODE") or os.getenv("NANJIL_INTEGRATION_KEY_MODE") or "").strip().lower()
    live_mode = key_mode == "live" or (os.getenv("ENVIRONMENT") or "").strip().lower() == "production"
    key_prefix_env = "nb_live_" if live_mode else "nb_test_"
    raw_key = f"{key_prefix_env}{secrets.token_urlsafe(24)}"
    key_prefix = raw_key[:16]
    key_hash = _hash_api_key(raw_key)

    cred = IntegrationCredential(
        org_id=org.id,
        integration_id=intg.id,
        integration_name=intg.provider,
        client_id=f"key_{secrets.token_hex(8)}",
        secret_key="[bearer_hashed_only]",
        key_prefix=key_prefix,
        api_key_hash=key_hash,
        created_by=user.id,
        is_active=True,
    )
    db.add(cred)
    db.commit()
    db.refresh(cred)

    log_audit_event(
        db,
        "INTEGRATION_KEY_CREATED",
        "integration_credential",
        cred.id,
        user=user,
        org_id=org.id,
        details={"key_prefix": key_prefix, "label": req.label or ""},
    )

    return {
        "id": cred.id,
        "key_prefix": key_prefix,
        "api_key": raw_key, # Displayed ONCE only
        "created_at": cred.created_at.isoformat() if cred.created_at else None,
        "warning": "Copy this API key now. It cannot be retrieved again.",
    }


@router.post("/api-keys/{key_id}/revoke")
def revoke_api_key(
    key_id: str,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org = _ensure_builder_org(user, db)
    cred = (
        db.query(IntegrationCredential)
        .filter(IntegrationCredential.id == key_id, IntegrationCredential.org_id == org.id)
        .first()
    )
    if not cred:
        raise HTTPException(status_code=404, detail="API key not found")
    cred.is_active = False
    cred.revoked_at = datetime.now(timezone.utc)
    db.commit()
    log_audit_event(
        db,
        "INTEGRATION_KEY_REVOKED",
        "integration_credential",
        cred.id,
        user=user,
        org_id=org.id,
        details={"key_prefix": cred.key_prefix or cred.client_id},
    )
    return {"status": "revoked", "id": cred.id}


@router.put("/webhook")
def configure_webhook_endpoint(
    req: ConfigureWebhookRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org = _ensure_builder_org(user, db)
    intg = _get_or_create_org_integration(db, org)
    clean_url = req.url.strip()
    if not _is_valid_webhook_url(clean_url):
        raise HTTPException(status_code=422, detail="Webhook URL must be a public HTTPS endpoint.")
    events = [ev for ev in req.subscribed_events if ev in ALLOWED_WEBHOOK_EVENTS]
    if not events:
        events = ["rfq.created", "quote.received", "rfq.completed"]

    ep = db.query(WebhookEndpoint).filter(WebhookEndpoint.integration_id == intg.id).first()
    plaintext_secret: Optional[str] = None
    if not ep:
        plaintext_secret = f"whsec_{secrets.token_hex(24)}"
        ep = WebhookEndpoint(
            integration_id=intg.id,
            org_id=org.id,
            url=clean_url,
            signing_secret_encrypted=encrypt_webhook_secret(plaintext_secret),
            secret_prefix=plaintext_secret[:14],
            subscribed_events=json.dumps(events),
            is_enabled=req.is_enabled,
        )
        db.add(ep)
    else:
        ep.url = clean_url
        ep.subscribed_events = json.dumps(events)
        ep.is_enabled = req.is_enabled
        if req.rotate_secret:
            plaintext_secret = f"whsec_{secrets.token_hex(24)}"
            ep.signing_secret_encrypted = encrypt_webhook_secret(plaintext_secret)
            ep.secret_prefix = plaintext_secret[:14]
    db.commit()
    db.refresh(ep)

    log_audit_event(
        db,
        "WEBHOOK_ENDPOINT_UPDATED",
        "webhook_endpoint",
        ep.id,
        user=user,
        org_id=org.id,
        details={"url": ep.url, "events": events, "is_enabled": ep.is_enabled, "rotated": bool(plaintext_secret)},
    )

    resp = {
        "id": ep.id,
        "url": ep.url,
        "secret_prefix": ep.secret_prefix,
        "subscribed_events": events,
        "is_enabled": bool(ep.is_enabled),
    }
    if plaintext_secret:
        resp["signing_secret"] = plaintext_secret
    return resp


@router.post("/webhook/test")
def send_test_webhook(
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org = _ensure_builder_org(user, db)
    intg = _get_or_create_org_integration(db, org)
    ep = db.query(WebhookEndpoint).filter(WebhookEndpoint.integration_id == intg.id).first()
    if not ep:
        raise HTTPException(status_code=400, detail="Configure a webhook URL before sending a test event.")
    was_enabled = ep.is_enabled
    ep.is_enabled = True
    db.commit()
    try:
        ids = emit_integration_event_best_effort(
            db,
            org_id=org.id,
            event_type="webhook.test",
            entity_type="integration",
            entity_id=intg.id,
            extra_data={"message": "Connect and Builds test webhook ping", "org_id": org.id},
        )
    finally:
        if not was_enabled:
            ep.is_enabled = was_enabled
            db.commit()
    deliv = db.query(WebhookDelivery).filter(WebhookDelivery.id == ids[0]).first() if ids else None
    return {
        "status": deliv.status if deliv else "skipped",
        "delivery_id": deliv.id if deliv else None,
        "http_status": deliv.last_http_status if deliv else None,
        "error": deliv.last_error if deliv else None,
    }


@router.post("/webhook/deliveries/{delivery_id}/retry")
def retry_webhook_delivery(
    delivery_id: str,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org = _ensure_builder_org(user, db)
    deliv = (
        db.query(WebhookDelivery)
        .filter(WebhookDelivery.id == delivery_id, WebhookDelivery.org_id == org.id)
        .first()
    )
    if not deliv:
        raise HTTPException(status_code=404, detail="Webhook delivery record not found")
    ep = db.query(WebhookEndpoint).filter(WebhookEndpoint.id == deliv.webhook_endpoint_id).first()
    if not ep:
        raise HTTPException(status_code=404, detail="Webhook endpoint no longer exists")

    # 28H-A: atomic manual-retry ownership claim. Authorization and org isolation
    # above are preserved; the claim only serializes the actual retry. Terminal
    # delivered/cancelled rows and actively-leased (inline/scheduled/other manual)
    # deliveries are not re-driven, and no outbound HTTP is attempted on conflict.
    from apps.api.src.core.webhook_claims import claim_manual_retry
    claim_token = claim_manual_retry(db, deliv.id, worker_id=f"manual:{user.id}")
    if not claim_token:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This delivery is already being processed, was delivered/cancelled, or cannot be retried.",
        )

    updated = _attempt_delivery(
        db,
        deliv,
        ep,
        claim_id=claim_token["claim_id"],
        lease_version=claim_token.get("lease_version"),
    )
    log_audit_event(
        db,
        "WEBHOOK_DELIVERY_RETRIED",
        "webhook_delivery",
        updated.id,
        user=user,
        org_id=org.id,
        details={"status": updated.status, "attempt_count": updated.attempt_count},
    )
    return {
        "id": updated.id,
        "status": updated.status,
        "attempt_count": updated.attempt_count,
        "last_http_status": updated.last_http_status,
        "last_error": updated.last_error,
    }


# ---------------------------------------------------------------------------
# Machine-to-Machine Inbound Builder API (Bearer nb_live_...)
# ---------------------------------------------------------------------------

class IntegrationProjectInput(BaseModel):
    code: Optional[str] = None
    id: Optional[str] = None
    name: Optional[str] = None


class IntegrationItemInput(BaseModel):
    material: Optional[str] = None
    material_name: Optional[str] = None
    material_code: Optional[str] = None
    material_id: Optional[str] = None
    service_code: Optional[str] = None
    service_id: Optional[str] = None
    quantity: int = 0
    unit: str = ""
    specifications: Optional[str] = None
    spec_notes: Optional[str] = None
    subcategory_name: Optional[str] = None


class ExternalVendorInput(BaseModel):
    vendor_ref: str
    name: str
    contact_hint: Optional[str] = None


class CreateIntegrationRequirementRequest(BaseModel):
    builder_reference: str
    project: Optional[IntegrationProjectInput] = None
    project_code: Optional[str] = None
    title: Optional[str] = None
    delivery_location: str
    required_by: Optional[date] = None
    submission_deadline: Optional[date] = None
    instructions: Optional[str] = None
    items: List[IntegrationItemInput]
    nanjil_vendor_ids: List[str] = Field(default_factory=list)
    external_vendors: List[ExternalVendorInput] = Field(default_factory=list)
    comparison_window_minutes: Optional[int] = None


class ReviseRfqRequest(BaseModel):
    title: Optional[str] = None
    delivery_location: Optional[str] = None
    submission_deadline: Optional[date] = None
    instructions: Optional[str] = None
    items: Optional[List[IntegrationItemInput]] = None
    comparison_window_minutes: Optional[int] = None


def _resolve_project_for_org(
    db: Session,
    org_id: str,
    project_input: Optional[IntegrationProjectInput],
    project_code: Optional[str],
    delivery_location: str,
) -> Project:
    candidates = [c.strip() for c in [project_code, project_input.code if project_input else None, project_input.id if project_input else None] if c and c.strip()]
    for c in candidates:
        p = db.query(Project).filter(Project.org_id == org_id, or_(Project.project_code == c, Project.id == c)).first()
        if p:
            return p
        other = db.query(Project).filter(or_(Project.project_code == c, Project.id == c)).first()
        if other:
            raise HTTPException(status_code=403, detail="Forbidden: Project belongs to another organization.")

    if project_input and project_input.name and project_input.name.strip():
        pname = project_input.name.strip()
        p = db.query(Project).filter(Project.org_id == org_id, Project.name.ilike(pname)).first()
        if p:
            return p
        new_code = f"EXT-{secrets.token_hex(4).upper()}"
        p = Project(
            org_id=org_id,
            name=pname[:255],
            project_code=new_code,
            site_address=delivery_location,
            town="Nagercoil",
            pincode="629001",
            budget_paise=0,
            status="active",
        )
        db.add(p)
        db.flush()
        return p

    suffix = "".join(ch for ch in org_id if ch.isalnum())[-8:].upper() or "ORG"
    direct_code = f"PRJ-DIRECT-{suffix}"
    direct = db.query(Project).filter(Project.org_id == org_id, Project.project_code == direct_code).first()
    if not direct:
        direct = Project(
            org_id=org_id,
            name="Direct Requisitions (Integrated App)",
            project_code=direct_code,
            site_address=delivery_location,
            town="Nagercoil",
            pincode="629001",
            budget_paise=0,
            status="active",
        )
        db.add(direct)
        db.flush()
    return direct


def _resolve_catalog_ref(db: Session, item: IntegrationItemInput) -> tuple[Optional[str], Optional[str], str, str]:
    """Return (material_id, service_id, resolved_name, resolved_subcategory)."""
    raw_name = (item.material or item.material_name or "").strip()
    subcat = (item.subcategory_name or "General").strip() or "General"

    if item.service_id or item.service_code:
        svc = db.query(Service).filter(
            or_(
                Service.id == (item.service_id or ""),
                Service.service_code == (item.service_code or ""),
            )
        ).first()
        if svc:
            return None, svc.id, raw_name or svc.name, svc.service_category.name if svc.service_category else "Services"

    if item.material_id or item.material_code:
        mat = db.query(Material).filter(
            or_(
                Material.id == (item.material_id or ""),
                Material.material_code == (item.material_code or ""),
            )
        ).first()
        if mat:
            sname = mat.subcategory.name if mat.subcategory else subcat
            return mat.id, None, raw_name or mat.name, sname

    if raw_name:
        mat = db.query(Material).filter(Material.name.ilike(raw_name)).first()
        if mat:
            sname = mat.subcategory.name if mat.subcategory else subcat
            return mat.id, None, raw_name, sname
        mal = db.query(MaterialAlias).filter(MaterialAlias.alias_name.ilike(raw_name)).first()
        if mal and mal.material:
            sname = mal.material.subcategory.name if mal.material.subcategory else subcat
            return mal.material_id, None, raw_name, sname

    return None, None, raw_name, subcat


def _resolve_or_create_external_vendor(
    db: Session,
    org_id: str,
    integration_id: str,
    ext: ExternalVendorInput,
) -> Vendor:
    ref = ext.vendor_ref.strip()[:100]
    if not ref or not ext.name.strip():
        raise HTTPException(status_code=422, detail="External vendor entries require both vendor_ref and name.")
    existing = (
        db.query(ExternalVendorReference)
        .filter(ExternalVendorReference.org_id == org_id, ExternalVendorReference.external_vendor_ref == ref)
        .first()
    )
    if existing:
        v = db.query(Vendor).filter(Vendor.id == existing.shadow_vendor_id).first()
        if v:
            return v
    shadow_vendor = Vendor(
        org_id=None,
        name=ext.name.strip()[:255],
        phone=(ext.contact_hint or "External")[:100],
        contact_person=ext.name.strip()[:255],
        address="Builder External Supplier",
        town="External",
        pincode="629001",
        district="Kanyakumari",
        state="Tamil Nadu",
        products_summary=f"External vendor ({ref})",
        verification_status="external_builder_vendor",
        is_verified=False,
        whatsapp_opt_in=False,
        is_active=True,
        is_public_directory=False, # Never leaks into public /vendors directory
        lead_origin="BUILDER_EXTERNAL",
        duplicate_review_status="none",
    )
    db.add(shadow_vendor)
    db.flush()
    ext_ref = ExternalVendorReference(
        org_id=org_id,
        integration_id=integration_id,
        external_vendor_ref=ref,
        vendor_name=ext.name.strip()[:255],
        contact_hint=ext.contact_hint.strip()[:255] if ext.contact_hint else None,
        shadow_vendor_id=shadow_vendor.id,
    )
    db.add(ext_ref)
    db.flush()
    return shadow_vendor


@router.post("/requirements")
def ingest_integration_requirement(
    req: CreateIntegrationRequirementRequest,
    idempotency_key: Optional[str] = Header(None, alias="Idempotency-Key"),
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    """
    Generic, multi-tenant inbound requirement API for external builder applications (e.g. Amal).
    Treats payload strictly as Purchase Request / Indent and atomically creates Requirement + RFQ.
    """
    _, intg, org_id = auth

    idem_key = (idempotency_key or "").strip()
    if not idem_key:
        raise HTTPException(status_code=422, detail="Idempotency-Key header is required.")
    builder_ref = (req.builder_reference or "").strip()
    if not builder_ref:
        raise HTTPException(status_code=422, detail="builder_reference is required.")
    deliv_loc = (req.delivery_location or "").strip()
    if not deliv_loc:
        raise HTTPException(status_code=422, detail="delivery_location is required.")
    if not req.items:
        raise HTTPException(status_code=422, detail="At least one material or service item is required.")

    for idx, item in enumerate(req.items):
        mat_label = (item.material or item.material_name or "").strip()
        if not mat_label and not (item.material_id or item.material_code or item.service_id or item.service_code):
            raise HTTPException(status_code=422, detail=f"Item #{idx+1}: material name or code is required.")
        if item.quantity <= 0:
            raise HTTPException(status_code=422, detail=f"Item #{idx+1}: quantity must be greater than zero.")
        if not (item.unit or "").strip():
            raise HTTPException(status_code=422, detail=f"Item #{idx+1}: unit is required.")

    rfq_window: Optional[int] = None
    if req.comparison_window_minutes is not None:
        try:
            rfq_window = int(req.comparison_window_minutes)
        except (TypeError, ValueError):
            raise HTTPException(status_code=422, detail="comparison_window_minutes must be an integer.")
        if rfq_window < 0 or rfq_window > 1440:
            raise HTTPException(status_code=422, detail="comparison_window_minutes must be between 0 and 1440.")

    canonical_payload = json.dumps(req.model_dump(mode="json"), sort_keys=True)
    req_hash = hashlib.sha256(canonical_payload.encode("utf-8")).hexdigest()

    # Check idempotency record
    existing_idem = (
        db.query(InboundIdempotencyRecord)
        .filter(
            InboundIdempotencyRecord.integration_id == intg.id,
            InboundIdempotencyRecord.idempotency_key == idem_key,
        )
        .first()
    )
    if existing_idem:
        if existing_idem.request_hash != req_hash:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Idempotency-Key reused with a different request payload.",
            )
        stored = json.loads(existing_idem.response_body)
        return JSONResponse(
            status_code=status.HTTP_200_OK,
            content={
                "detail": "Duplicate idempotency key; returning existing requirement.",
                "duplicate": True,
                **stored,
            },
        )

    existing_ext = (
        db.query(Requirement)
        .filter(Requirement.org_id == org_id, Requirement.external_id == builder_ref)
        .first()
    )
    if existing_ext:
        existing_rfq = db.query(RFQ).filter(RFQ.requirement_id == existing_ext.id).order_by(RFQ.revision.desc()).first()
        return JSONResponse(
            status_code=status.HTTP_409_CONFLICT,
            content={
                "detail": "Duplicate builder_reference; returning existing requirement.",
                "duplicate": True,
                "nanjil_requirement_id": existing_ext.requirement_code or existing_ext.id,
                "requirement_id": existing_ext.id,
                "nanjil_rfq_id": existing_rfq.rfq_number if existing_rfq else None,
                "rfq_id": existing_rfq.id if existing_rfq else None,
                "status": existing_ext.status,
            },
        )

    project = _resolve_project_for_org(db, org_id, req.project, req.project_code, deliv_loc)
    org_user = db.query(User).filter(User.org_id == org_id).order_by(User.created_at.asc()).first()
    if not org_user:
        raise HTTPException(status_code=422, detail="No active user account exists in the builder organisation.")

    req_title = (req.title or "").strip() or f"{intg.provider.upper()} Indent {builder_ref}"

    new_req: Optional[Requirement] = None
    for attempt in range(10):
        try:
            with db.begin_nested():
                req_code = generate_requirement_code(db)
                new_req = Requirement(
                    org_id=org_id,
                    project_id=project.id,
                    requirement_code=req_code,
                    title=req_title[:255],
                    source=intg.provider,
                    integration_id=intg.id,
                    external_id=builder_ref,
                    status="rfq_created",
                    delivery_address=deliv_loc,
                    delivery_date=req.required_by,
                    created_by=org_user.id,
                )
                db.add(new_req)
                db.flush()
            break
        except IntegrityError as exc:
            if not _is_unique_violation(exc, ("requirement_code", "ix_requirements_requirement_code")):
                db.rollback()
                raise
            if attempt == 9:
                db.rollback()
                raise HTTPException(status_code=500, detail="Failed to allocate unique requirement code.")

    line_items: List[RequirementLineItem] = []
    for item in req.items:
        mat_id, svc_id, r_name, r_sub = _resolve_catalog_ref(db, item)
        rli = RequirementLineItem(
            requirement_id=new_req.id,
            material_id=mat_id,
            service_id=svc_id,
            material_name=r_name[:255],
            subcategory_name=r_sub[:255],
            quantity=item.quantity,
            unit=item.unit.strip()[:50],
            spec_notes=(item.specifications or item.spec_notes or "").strip() or None,
        )
        db.add(rli)
        line_items.append(rli)
    db.flush()

    new_rfq: Optional[RFQ] = None
    rfq_title = f"RFQ: {req_title}"[:255]
    for attempt in range(10):
        try:
            with db.begin_nested():
                rfq_num = generate_rfq_number(db)
                new_rfq = RFQ(
                    org_id=org_id,
                    requirement_id=new_req.id,
                    rfq_number=rfq_num,
                    revision=1,
                    title=rfq_title,
                    status="open",
                    submission_deadline=req.submission_deadline or req.required_by,
                    delivery_address=deliv_loc,
                    instructions=(req.instructions or "Please submit unit rates, GST %, and delivery timeline.").strip(),
                    comparison_window_minutes=rfq_window,
                )
                db.add(new_rfq)
                db.flush()
            break
        except IntegrityError as exc:
            if not _is_unique_violation(exc, ("rfq_number", "ix_rfqs_rfq_number")):
                db.rollback()
                raise
            if attempt == 9:
                db.rollback()
                raise HTTPException(status_code=500, detail="Failed to allocate unique RFQ number.")

    for rli in line_items:
        db.add(RFQLineItem(rfq_id=new_rfq.id, requirement_line_item_id=rli.id))
        db.add(ActiveRFQLineItemClaim(requirement_line_item_id=rli.id, rfq_id=new_rfq.id))

    # Invitations: Connect and Builds directory vendors + External builder vendors
    invited_v_ids = set()
    for vid in req.nanjil_vendor_ids:
        v = db.query(Vendor).filter(Vendor.id == vid.strip(), Vendor.is_active == True, Vendor.is_public_directory == True).first()
        if v and v.id not in invited_v_ids:
            db.add(RFQVendorInvitation(rfq_id=new_rfq.id, vendor_id=v.id, status="invited"))
            invited_v_ids.add(v.id)

    for ext_in in req.external_vendors:
        shadow_v = _resolve_or_create_external_vendor(db, org_id, intg.id, ext_in)
        if shadow_v.id not in invited_v_ids:
            db.add(RFQVendorInvitation(rfq_id=new_rfq.id, vendor_id=shadow_v.id, status="invited"))
            invited_v_ids.add(shadow_v.id)

    resp_payload = {
        "nanjil_requirement_id": new_req.requirement_code,
        "requirement_id": new_req.id,
        "nanjil_rfq_id": new_rfq.rfq_number,
        "rfq_id": new_rfq.id,
        "revision": new_rfq.revision,
        "status": "rfq_created",
        "invited_vendors_count": len(invited_v_ids),
    }

    db.add(
        InboundIdempotencyRecord(
            integration_id=intg.id,
            org_id=org_id,
            idempotency_key=idem_key,
            external_ref=builder_ref,
            request_hash=req_hash,
            requirement_id=new_req.id,
            rfq_id=new_rfq.id,
            response_status=200,
            response_body=json.dumps(resp_payload),
        )
    )
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        if _is_unique_violation(exc, ("uq_inbound_idem_intg_key", "idempotency_key")):
            replay = (
                db.query(InboundIdempotencyRecord)
                .filter(
                    InboundIdempotencyRecord.integration_id == intg.id,
                    InboundIdempotencyRecord.idempotency_key == idem_key,
                )
                .first()
            )
            if replay:
                return JSONResponse(
                    status_code=status.HTTP_409_CONFLICT,
                    content={"detail": "Duplicate idempotency key; returning existing requirement.", "duplicate": True, **json.loads(replay.response_body)},
                )
        raise

    log_audit_event(
        db,
        "INTEGRATION_REQ_INGESTED",
        "requirement",
        new_req.id,
        org_id=org_id,
        details={"builder_reference": builder_ref, "rfq_number": new_rfq.rfq_number, "invited_count": len(invited_v_ids)},
    )

    # Decoupled outbound webhook emission (never rolls back committed RFQ)
    emit_integration_event_best_effort(
        db,
        org_id=org_id,
        event_type="rfq.created",
        entity_type="rfq",
        entity_id=new_rfq.id,
        rfq=new_rfq,
        req_obj=new_req,
    )
    schedule_comparison_window_if_configured(db, org_id=org_id, rfq=new_rfq)

    return resp_payload


@router.post("/rfqs/{rfq_ref}/revise")
def revise_integration_rfq(
    rfq_ref: str,
    req: ReviseRfqRequest,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    """Create a new RFQ revision when a builder amends an already-sent RFQ."""
    _, intg, org_id = auth
    old_rfq = (
        db.query(RFQ)
        .filter(RFQ.org_id == org_id, or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref))
        .first()
    )
    if not old_rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")
    if (old_rfq.status or "").lower() == "awarded":
        raise HTTPException(status_code=400, detail="Cannot revise an already-awarded RFQ.")

    req_obj = db.query(Requirement).filter(Requirement.id == old_rfq.requirement_id).first()
    rev_window = (
        int(req.comparison_window_minutes)
        if req.comparison_window_minutes is not None
        else getattr(old_rfq, "comparison_window_minutes", None)
    )
    if rev_window is not None and (rev_window < 0 or rev_window > 1440):
        raise HTTPException(status_code=422, detail="comparison_window_minutes must be between 0 and 1440.")
    old_rfq.status = "closed"
    db.query(ActiveRFQLineItemClaim).filter(ActiveRFQLineItemClaim.rfq_id == old_rfq.id).delete(synchronize_session=False)

    new_items: List[RequirementLineItem] = []
    if req.items:
        for idx, item in enumerate(req.items):
            if item.quantity <= 0 or not (item.unit or "").strip():
                raise HTTPException(status_code=422, detail=f"Item #{idx+1} requires positive quantity and unit.")
            mat_id, svc_id, r_name, r_sub = _resolve_catalog_ref(db, item)
            rli = RequirementLineItem(
                requirement_id=req_obj.id,
                material_id=mat_id,
                service_id=svc_id,
                material_name=r_name[:255],
                subcategory_name=r_sub[:255],
                quantity=item.quantity,
                unit=item.unit.strip()[:50],
                spec_notes=(item.specifications or item.spec_notes or "").strip() or None,
            )
            db.add(rli)
            new_items.append(rli)
        db.flush()
    else:
        for ri in old_rfq.line_items:
            if ri.requirement_line_item:
                new_items.append(ri.requirement_line_item)

    new_rfq = RFQ(
        org_id=org_id,
        requirement_id=req_obj.id,
        rfq_number=generate_rfq_number(db),
        revision=(getattr(old_rfq, "revision", 1) or 1) + 1,
        parent_rfq_id=old_rfq.id,
        title=(req.title or old_rfq.title or "")[:255],
        status="open",
        submission_deadline=req.submission_deadline or old_rfq.submission_deadline,
        delivery_address=(req.delivery_location or old_rfq.delivery_address),
        instructions=(req.instructions or old_rfq.instructions),
        comparison_window_minutes=rev_window,
    )
    db.add(new_rfq)
    db.flush()

    for rli in new_items:
        db.add(RFQLineItem(rfq_id=new_rfq.id, requirement_line_item_id=rli.id))
        db.add(ActiveRFQLineItemClaim(requirement_line_item_id=rli.id, rfq_id=new_rfq.id))
    for old_inv in old_rfq.invitations:
        if old_inv.status != "declined":
            db.add(RFQVendorInvitation(rfq_id=new_rfq.id, vendor_id=old_inv.vendor_id, status="invited"))

    db.commit()
    emit_integration_event_best_effort(
        db,
        org_id=org_id,
        event_type="rfq.created",
        entity_type="rfq",
        entity_id=new_rfq.id,
        rfq=new_rfq,
        req_obj=req_obj,
    )
    schedule_comparison_window_if_configured(db, org_id=org_id, rfq=new_rfq)
    return {
        "status": "revised",
        "previous_rfq_id": old_rfq.id,
        "rfq_id": new_rfq.id,
        "nanjil_rfq_id": new_rfq.rfq_number,
        "revision": new_rfq.revision,
    }


@router.get("/requirements/{req_ref}")
def get_integration_requirement(
    req_ref: str,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    _, _, org_id = auth
    req_obj = (
        db.query(Requirement)
        .filter(
            Requirement.org_id == org_id,
            or_(Requirement.id == req_ref, Requirement.requirement_code == req_ref, Requirement.external_id == req_ref),
        )
        .first()
    )
    if not req_obj:
        raise HTTPException(status_code=404, detail="Requirement not found")
    rfqs = db.query(RFQ).filter(RFQ.requirement_id == req_obj.id).order_by(RFQ.revision.desc()).all()
    return {
        "id": req_obj.id,
        "nanjil_requirement_id": req_obj.requirement_code,
        "builder_reference": req_obj.external_id,
        "title": req_obj.title,
        "status": req_obj.status,
        "delivery_address": req_obj.delivery_address,
        "delivery_date": req_obj.delivery_date.isoformat() if req_obj.delivery_date else None,
        "rfqs": [
            {"id": r.id, "rfq_number": r.rfq_number, "revision": getattr(r, "revision", 1), "status": r.status}
            for r in rfqs
        ],
    }


@router.get("/rfqs/{rfq_ref}")
def get_integration_rfq(
    rfq_ref: str,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    _, _, org_id = auth
    rfq = (
        db.query(RFQ)
        .filter(RFQ.org_id == org_id, or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref))
        .first()
    )
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")
    items = []
    for ri in rfq.line_items:
        rli = ri.requirement_line_item
        if rli:
            items.append({
                "requirement_line_item_id": rli.id,
                "material_id": rli.material_id,
                "service_id": getattr(rli, "service_id", None),
                "material_name": rli.material_name,
                "quantity": int(rli.quantity),
                "unit": rli.unit,
                "spec_notes": rli.spec_notes,
            })
    invs = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq.id).all()
    return {
        "id": rfq.id,
        "nanjil_rfq_id": rfq.rfq_number,
        "revision": getattr(rfq, "revision", 1),
        "status": rfq.status,
        "delivery_address": rfq.delivery_address,
        "submission_deadline": rfq.submission_deadline.isoformat() if rfq.submission_deadline else None,
        "items": items,
        "invitations_count": len(invs),
    }


@router.get("/rfqs/{rfq_ref}/quotes")
def get_integration_rfq_quotes(
    rfq_ref: str,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    _, _, org_id = auth
    rfq = (
        db.query(RFQ)
        .filter(RFQ.org_id == org_id, or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref))
        .first()
    )
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")
    return build_rfq_comparison_data(db, rfq)


class DispatchScheduledWebhooksRequest(BaseModel):
    force: bool = False


@router.post("/webhooks/dispatch-due")
def dispatch_due_webhooks_portal(
    req: DispatchScheduledWebhooksRequest = DispatchScheduledWebhooksRequest(),
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    org_id = None if user.role in {"admin", "platform_admin"} and req.force else user.org_id
    dispatched = dispatch_due_comparison_jobs(db, org_id=org_id, force=bool(req.force))
    return {"dispatched_count": len(dispatched), "jobs": dispatched}


@router.get("/purchase-orders")
def list_integration_purchase_orders(
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    _, _, org_id = auth
    pos = db.query(PurchaseOrder).filter(PurchaseOrder.org_id == org_id).order_by(PurchaseOrder.created_at.desc()).all()
    results = []
    for po in pos:
        v = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
        rfq = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
        results.append({
            "po_id": po.id,
            "po_number": po.po_number,
            "rfq_id": po.rfq_id,
            "nanjil_rfq_id": rfq.rfq_number if rfq else None,
            "status": po.status,
            "vendor_name": v.name if v else "Supplier",
            "total_paise": int(po.total_paise),
            "expected_delivery_date": po.expected_delivery_date.isoformat() if getattr(po, "expected_delivery_date", None) else None,
            "created_at": po.created_at.isoformat() if po.created_at else None,
        })
    return {"purchase_orders": results}


@router.get("/purchase-orders/{po_ref}")
def get_integration_purchase_order(
    po_ref: str,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    _, _, org_id = auth
    po = (
        db.query(PurchaseOrder)
        .filter(PurchaseOrder.org_id == org_id, or_(PurchaseOrder.id == po_ref, PurchaseOrder.po_number == po_ref))
        .first()
    )
    if not po:
        raise HTTPException(status_code=404, detail="Purchase order not found")
    items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
    return {
        "po_id": po.id,
        "po_number": po.po_number,
        "status": po.status,
        "total_paise": int(po.total_paise),
        "delivery_address": po.delivery_address,
        "expected_delivery_date": po.expected_delivery_date.isoformat() if getattr(po, "expected_delivery_date", None) else None,
        "items": [
            {
                "material_name": it.material_name,
                "quantity": int(it.quantity),
                "unit": it.unit,
                "unit_price_paise": int(it.unit_price_paise),
                "total_paise": int(it.total_paise),
            }
            for it in items
        ],
    }
