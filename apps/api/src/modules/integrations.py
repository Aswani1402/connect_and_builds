import hashlib
import hmac
import json
import os
import secrets
import time
from collections import defaultdict, deque
from datetime import date, datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.responses import JSONResponse
from pydantic import BaseModel, Field, SecretStr
from sqlalchemy import or_, text
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from apps.api.src.core.rfq_collection import (collection_fields, issue_collection, rfq_submission_closes_at,
    new_rfq_invitation_expires_at)
from apps.api.src.core.security import log_audit_event, require_roles
from apps.api.src.core.rfq_short_link import register_rfq_share_code, registered_rfq_share_url
from apps.api.src.core.ssrf import OutboundUrlError, validate_outbound_webhook_url
from apps.api.src.core.webhooks import (
    _attempt_delivery,
    _build_rfq_created_payload,
    _public_base_url,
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
    AmalSyncLog,
    AuditLog,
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
    RFQCollectionExtension,
    RFQDigestCheckpoint,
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
    "rfq.collection_extended",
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


MAX_INBOUND_PAYLOAD_BYTES = 1_000_000  # 1 MB hard cap for external purchase payloads


async def _enforce_inbound_payload_limit(request: Request) -> bool:
    """Reject oversized inbound purchase payloads (defence-in-depth).

    Pydantic validates field types/required values; this caps the actual received
    body size. The declared Content-Length is used as a fast early reject, but the
    received bytes are always measured too, so chunked / HTTP-2 / missing or
    under-declared Content-Length bodies are still bounded. Starlette caches the
    body on ``request``, so the downstream Pydantic model can still parse it.
    """
    content_length = request.headers.get("content-length")
    if content_length:
        try:
            if int(content_length) > MAX_INBOUND_PAYLOAD_BYTES:
                raise HTTPException(
                    status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
                    detail="Request payload is too large.",
                )
        except ValueError:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="Invalid Content-Length header.",
            )

    body = await request.body()
    if len(body) > MAX_INBOUND_PAYLOAD_BYTES:
        raise HTTPException(
            status_code=status.HTTP_413_REQUEST_ENTITY_TOO_LARGE,
            detail="Request payload is too large.",
        )
    return True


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
    signing_secret: Optional[SecretStr] = None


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

    webhooks = [
        {
            "id": ep.id,
            "url": ep.url,
            "secret_prefix": ep.secret_prefix,
            "subscribed_events": json.loads(ep.subscribed_events or "[]"),
            "is_enabled": bool(ep.is_enabled),
            "last_verified_at": ep.last_verified_at.isoformat() if ep.last_verified_at else None,
            "updated_at": ep.updated_at.isoformat() if getattr(ep, "updated_at", None) else None,
        }
        for ep in endpoints
    ]
    deliveries_payload = [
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
            "updated_at": d.updated_at.isoformat() if getattr(d, "updated_at", None) else None,
        }
        for d in deliveries
    ]

    visible_creds = [c for c in creds if c.api_key_hash is not None]
    active_creds = [c for c in visible_creds if bool(c.is_active) and c.revoked_at is None]
    active_endpoint = next((ep for ep in endpoints if bool(ep.is_enabled)), None)
    last_api_use = max(
        (c.last_used_at for c in visible_creds if c.last_used_at is not None),
        default=None,
    )
    delivered = [d for d in deliveries if d.delivered_at or str(d.status or "").lower() == "delivered"]
    last_webhook_success = max(
        (d.delivered_at or d.created_at for d in delivered if (d.delivered_at or d.created_at) is not None),
        default=None,
    )
    latest_error_delivery = next((d for d in deliveries if d.last_error), None)
    is_connected = bool(intg.is_enabled) and len(active_creds) > 0 and active_endpoint is not None
    public_base = (os.getenv("NANJIL_PUBLIC_BASE_URL") or "https://connectandbuilds.vercel.app").rstrip("/")

    return {
        "organization": {"id": org.id, "name": org.name, "org_type": org.org_type},
        "connection_status": {
            "status": "connected" if is_connected else "disconnected",
            "integration_active": bool(intg.is_enabled),
            "api_key_status": "active" if active_creds else "not_configured",
            "active_api_keys": len(active_creds),
            "callback_url": endpoints[0].url if endpoints else None,
            "webhook_active": active_endpoint is not None,
            "last_successful_api_request": last_api_use.isoformat() if last_api_use else None,
            "last_successful_webhook_delivery": last_webhook_success.isoformat() if last_webhook_success else None,
            "last_error": latest_error_delivery.last_error if latest_error_delivery else None,
            "last_error_at": (
                (latest_error_delivery.updated_at or latest_error_delivery.created_at).isoformat()
                if latest_error_delivery and (getattr(latest_error_delivery, "updated_at", None) or latest_error_delivery.created_at)
                else None
            ),
        },
        "api": {
            "status": "configured" if is_connected else "unconfigured",
            "api_base_url": f"{public_base}/api/v1",
            "inbound_endpoints": [
                {"method": "POST", "path": "/integrations/requirements", "description": "Create a purchase requirement and RFQ."},
                {"method": "GET", "path": "/integrations/requirements/{ref}", "description": "Fetch a requirement by Connect and Build reference or builder reference."},
                {"method": "GET", "path": "/integrations/rfqs/{ref}", "description": "Fetch an RFQ with signed vendor quote links."},
                {"method": "POST", "path": "/integrations/rfqs/{ref}/revise", "description": "Create the next RFQ revision."},
                {"method": "GET", "path": "/integrations/rfqs/{ref}/quotes", "description": "Fetch quotations and the comparison matrix."},
            ],
        },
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
                "label": getattr(c, "key_label", None),
                "integration_name": c.integration_name,
                "is_active": bool(c.is_active) and c.revoked_at is None,
                "created_at": c.created_at.isoformat() if c.created_at else None,
                "last_used_at": c.last_used_at.isoformat() if getattr(c, "last_used_at", None) else None,
                "revoked_at": c.revoked_at.isoformat() if getattr(c, "revoked_at", None) else None,
            }
            for c in visible_creds
        ],
        "webhook": webhooks[0] if webhooks else None,
        "webhooks": webhooks,
        "deliveries": deliveries_payload,
        "recent_deliveries": deliveries_payload,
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

    label = (req.label or "").strip()
    if not label:
        raise HTTPException(status_code=422, detail="API key name is required.")
    if len(label) > 100:
        raise HTTPException(status_code=422, detail="API key name must be 100 characters or fewer.")

    cred = IntegrationCredential(
        org_id=org.id,
        integration_id=intg.id,
        integration_name=intg.provider,
        client_id=f"key_{secrets.token_hex(8)}",
        secret_key="[bearer_hashed_only]",
        key_prefix=key_prefix,
        api_key_hash=key_hash,
        key_label=label,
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
        details={"key_prefix": key_prefix, "label": label},
    )

    return {
        "id": cred.id,
        "key_prefix": key_prefix,
        "label": label,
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


@router.post("/api-keys/{key_id}/regenerate")
def regenerate_api_key(
    key_id: str,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    """Rotate an active API key.

    A brand-new raw key is generated and returned ONCE. Only its SHA-256 hash and a
    non-secret display prefix are stored; the previous raw key's hash is overwritten,
    so it stops authenticating immediately. Revoked keys cannot be resurrected —
    create a new key instead.
    """
    org = _ensure_builder_org(user, db)
    cred = (
        db.query(IntegrationCredential)
        .filter(IntegrationCredential.id == key_id, IntegrationCredential.org_id == org.id)
        .with_for_update().first()
    )
    if not cred:
        raise HTTPException(status_code=404, detail="API key not found")
    if not cred.is_active or cred.revoked_at is not None:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Cannot regenerate a revoked key; create a new API key instead.",
        )

    key_mode = (os.getenv("INTEGRATION_KEY_MODE") or os.getenv("NANJIL_INTEGRATION_KEY_MODE") or "").strip().lower()
    live_mode = key_mode == "live" or (os.getenv("ENVIRONMENT") or "").strip().lower() == "production"
    key_prefix_env = "nb_live_" if live_mode else "nb_test_"
    raw_key = f"{key_prefix_env}{secrets.token_urlsafe(24)}"
    new_prefix = raw_key[:16]
    new_hash = _hash_api_key(raw_key)
    previous_prefix = cred.key_prefix or cred.client_id

    cred.api_key_encrypted = None
    cred.api_key_hash = new_hash
    cred.key_prefix = new_prefix
    cred.is_active = True
    cred.revoked_at = None
    db.commit()
    db.refresh(cred)

    log_audit_event(
        db,
        "INTEGRATION_KEY_REGENERATED",
        "integration_credential",
        cred.id,
        user=user,
        org_id=org.id,
        details={"key_prefix": new_prefix, "previous_prefix": previous_prefix},
    )

    return {
        "id": cred.id,
        "key_prefix": new_prefix,
        "api_key": raw_key,  # Displayed ONCE only; never stored or logged in plaintext.
        "regenerated": True,
        "label": cred.key_label,
        "is_active": bool(cred.is_active) and cred.revoked_at is None,
        "created_at": cred.created_at.isoformat() if cred.created_at else None,
        "warning": "Copy this new API key now. It cannot be retrieved again. The previous key is immediately invalid.",
    }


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
    custom_secret = req.signing_secret.get_secret_value() if req.signing_secret is not None else None
    if custom_secret is not None:
        try:
            secret_bytes = custom_secret.encode("utf-8")
        except UnicodeEncodeError:
            raise HTTPException(status_code=422, detail="Custom signing secret must be valid UTF-8.")
        if not custom_secret.strip() or not 16 <= len(secret_bytes) <= 512 or any(ord(ch) < 32 or ord(ch) == 127 for ch in custom_secret):
            raise HTTPException(status_code=422, detail="Custom signing secret must be 16–512 UTF-8 bytes with no control characters.")
        if req.rotate_secret:
            raise HTTPException(status_code=422, detail="Choose either a custom signing secret or automatic rotation, not both.")
    events = [ev for ev in req.subscribed_events if ev in ALLOWED_WEBHOOK_EVENTS]
    if not events:
        events = ["rfq.created", "quote.received", "rfq.completed"]

    ep = db.query(WebhookEndpoint).filter(WebhookEndpoint.integration_id == intg.id).first()
    plaintext_secret: Optional[str] = None
    if not ep:
        plaintext_secret = custom_secret if custom_secret is not None else f"whsec_{secrets.token_hex(24)}"
        ep = WebhookEndpoint(
            integration_id=intg.id,
            org_id=org.id,
            url=clean_url,
            signing_secret_encrypted=encrypt_webhook_secret(plaintext_secret),
            secret_prefix="custom" if custom_secret is not None else plaintext_secret[:14],
            subscribed_events=json.dumps(events),
            is_enabled=req.is_enabled,
        )
        db.add(ep)
    else:
        ep.url = clean_url
        ep.subscribed_events = json.dumps(events)
        ep.is_enabled = req.is_enabled
        if custom_secret is not None or req.rotate_secret:
            plaintext_secret = custom_secret if custom_secret is not None else f"whsec_{secrets.token_hex(24)}"
            ep.signing_secret_encrypted = encrypt_webhook_secret(plaintext_secret)
            ep.secret_prefix = "custom" if custom_secret is not None else plaintext_secret[:14]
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
    if plaintext_secret and custom_secret is None:
        resp["signing_secret"] = plaintext_secret
    if custom_secret is not None:
        resp["custom_secret_saved"] = True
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
            extra_data={"message": "Connect and Build test webhook ping", "org_id": org.id},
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
    external_item_id: Optional[str] = Field(default=None, min_length=1, max_length=128)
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
    brand: Optional[str] = Field(default=None, max_length=255)


def _validate_external_item_ids(items, require_all=False):
    """Preserve exact partner IDs, only unique within an RFQ revision."""
    if not require_all and not any(item.external_item_id is not None for item in items):
        return
    seen = set()
    for idx, item in enumerate(items, 1):
        value = item.external_item_id
        if not isinstance(value, str) or not value or value != value.strip() or len(value) > 128 or any(ord(ch) < 32 or ord(ch) == 127 or 0xD800 <= ord(ch) <= 0xDFFF for ch in value):
            raise HTTPException(status_code=422, detail=f"Item #{idx}: external_item_id must be a nonblank string of 1–128 characters without surrounding spaces or control characters; provide it for every item when mapping is enabled.")
        if value in seen:
            raise HTTPException(status_code=422, detail="Duplicate external_item_id in this RFQ revision.")
        seen.add(value)


def _integration_rfq_items(rfq):
    if not rfq:
        return []
    rows = sorted(rfq.line_items, key=lambda ri: (ri.issue_order is None, ri.issue_order or 0, ri.id))
    return [{
        "requirement_line_item_id": ri.requirement_line_item.id,
        "rfq_line_item_id": ri.id,
        "external_item_id": ri.requirement_line_item.external_item_id,
        "material_id": ri.requirement_line_item.material_id,
        "service_id": ri.requirement_line_item.service_id,
        "material": ri.requirement_line_item.material_name,
        "material_name": ri.requirement_line_item.material_name,
        "quantity": int(ri.requirement_line_item.quantity),
        "unit": ri.requirement_line_item.unit,
        "specifications": ri.requirement_line_item.spec_notes,
        "spec_notes": ri.requirement_line_item.spec_notes,
    } for ri in rows if ri.requirement_line_item]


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
    submission_hours: Optional[int] = None
    submission_closes_at: Optional[datetime] = None
    instructions: Optional[str] = None
    items: List[IntegrationItemInput]
    nanjil_vendor_ids: List[str] = Field(default_factory=list)
    external_vendors: List[ExternalVendorInput] = Field(default_factory=list)
    comparison_window_minutes: Optional[int] = None


class ReviseRfqRequest(BaseModel):
    title: Optional[str] = None
    delivery_location: Optional[str] = None
    submission_deadline: Optional[date] = None
    submission_hours: Optional[int] = None
    submission_closes_at: Optional[datetime] = None
    instructions: Optional[str] = None
    items: Optional[List[IntegrationItemInput]] = None
    comparison_window_minutes: Optional[int] = None


class ExtendCollectionRequest(BaseModel):
    extension_minutes: Optional[int] = None
    minutes: Optional[int] = None
    request_key: Optional[str] = None  # Idempotency key for retry-safe extension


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
    direct_code = "PRJ-DIRECT-" + hashlib.sha256(org_id.encode()).hexdigest()[:24].upper()
    if db.get_bind().dialect.name == "postgresql":
        db.execute(text("select pg_advisory_xact_lock(hashtext(:code))"), {"code": direct_code})
    direct = db.query(Project).filter(
        Project.org_id == org_id,
        Project.project_code.in_([direct_code, f"PRJ-DIRECT-{suffix}", "PRJ-DIRECT"]),
    ).order_by(Project.created_at, Project.id).first()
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


def _resolve_catalog_ref(db: Session, item: IntegrationItemInput) -> tuple[Optional[str], Optional[str], str, str, dict]:
    """Resolve an inbound purchase item to catalogue IDs.

    Returns ``(material_id, service_id, resolved_name, resolved_subcategory, match_info)``
    where ``match_info`` is::

        {"status": "matched"|"ambiguous"|"unmatched", "ambiguous": bool,
         "candidates": [{"id", "name", "material_code"}], "match_by": str|None,
         "reason"?: str}

    Explicit id/code references and unique name/alias matches behave exactly as before.
    When free text matches more than one distinct catalogue material we do NOT silently
    choose one: ``material_id`` is left unset, the raw name is preserved, and the candidate
    list is returned so the caller/human can disambiguate. Requested brands are free text
    and are never matched or invented against catalogue data.
    """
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
            return None, svc.id, raw_name or svc.name, (svc.service_category.name if svc.service_category else "Services"), {
                "status": "matched", "ambiguous": False, "candidates": [], "match_by": "service",
            }

    if item.material_id or item.material_code:
        mat = db.query(Material).filter(
            or_(
                Material.id == (item.material_id or ""),
                Material.material_code == (item.material_code or ""),
            )
        ).first()
        if mat:
            sname = mat.subcategory.name if mat.subcategory else subcat
            return mat.id, None, raw_name or mat.name, sname, {
                "status": "matched", "ambiguous": False, "candidates": [], "match_by": "material_ref",
            }

    if raw_name:
        # 1) Exact (case-insensitive) material name. Multiple distinct materials sharing a
        # name is an ambiguous catalogue match — never auto-pick the first row.
        name_matches = db.query(Material).filter(Material.name.ilike(raw_name)).all()
        if len(name_matches) == 1:
            mat = name_matches[0]
            sname = mat.subcategory.name if mat.subcategory else subcat
            return mat.id, None, raw_name, sname, {
                "status": "matched", "ambiguous": False, "candidates": [], "match_by": "name",
            }
        if len(name_matches) > 1:
            candidates = [
                {"id": m.id, "name": m.name, "material_code": m.material_code}
                for m in name_matches
            ]
            return None, None, raw_name, subcat, {
                "status": "ambiguous",
                "ambiguous": True,
                "candidates": candidates,
                "match_by": "name",
                "reason": f"Multiple catalogue materials match '{raw_name}'; specify material_id or material_code to disambiguate.",
            }

        # 2) Alias lookup (only when no exact material name matched). The unique constraint
        # is (material_id, alias_name), so several alias rows for one alias text point at
        # distinct materials.
        alias_rows = db.query(MaterialAlias).filter(MaterialAlias.alias_name.ilike(raw_name)).all()
        if len(alias_rows) == 1 and alias_rows[0].material is not None:
            mal = alias_rows[0]
            sname = mal.material.subcategory.name if mal.material.subcategory else subcat
            return mal.material_id, None, raw_name, sname, {
                "status": "matched", "ambiguous": False, "candidates": [], "match_by": "alias",
            }
        if len(alias_rows) > 1:
            candidates = []
            seen_ids = []
            for mal in alias_rows:
                if not mal.material_id or mal.material_id in seen_ids:
                    continue
                seen_ids.append(mal.material_id)
                m = mal.material
                candidates.append({
                    "id": mal.material_id,
                    "name": (m.name if m else raw_name),
                    "material_code": (m.material_code if m else None),
                })
            if len(seen_ids) > 1:
                return None, None, raw_name, subcat, {
                    "status": "ambiguous",
                    "ambiguous": True,
                    "candidates": candidates,
                    "match_by": "alias",
                    "reason": f"Multiple catalogue materials match alias '{raw_name}'; specify material_id or material_code to disambiguate.",
                }
            if seen_ids:
                mal = alias_rows[0]
                m = mal.material
                sname = m.subcategory.name if (m and m.subcategory) else subcat
                return seen_ids[0], None, raw_name, sname, {
                    "status": "matched", "ambiguous": False, "candidates": [], "match_by": "alias",
                }

    return None, None, raw_name, subcat, {
        "status": "unmatched", "ambiguous": False, "candidates": [], "match_by": None,
    }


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


@router.post("/requirements", dependencies=[Depends(_enforce_inbound_payload_limit)])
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
    if len(req.items) > 200:
        raise HTTPException(status_code=422, detail="At most 200 purchase items are allowed per request.")

    _validate_external_item_ids(req.items)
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

    canonical_data = req.model_dump(mode="json")
    for timing_key in ("submission_hours", "submission_closes_at"):
        if canonical_data.get(timing_key) is None:
            canonical_data.pop(timing_key, None)
    # Preserve hashes of pre-0048 requests that omitted the optional field.
    for item_data in canonical_data["items"]:
        if item_data.get("external_item_id") is None:
            item_data.pop("external_item_id", None)
    canonical_payload = json.dumps(canonical_data, sort_keys=True)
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
    match_results: List[dict] = []
    warnings: List[str] = []
    for idx, item in enumerate(req.items):
        mat_id, svc_id, r_name, r_sub, match_info = _resolve_catalog_ref(db, item)
        brand = (item.brand or "").strip() or None
        rli = RequirementLineItem(
            requirement_id=new_req.id,
            external_item_id=item.external_item_id,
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
        match_results.append({
            "index": idx,
            "material_name": r_name,
            "brand": brand,
            "quantity": item.quantity,
            "unit": item.unit.strip()[:50],
            "specifications": (item.specifications or item.spec_notes or "").strip() or None,
            "match_status": match_info.get("status"),
            "ambiguous": bool(match_info.get("ambiguous")),
            "material_id": mat_id,
            "service_id": svc_id,
            "candidates": match_info.get("candidates", []),
        })
        if match_info.get("ambiguous"):
            warnings.append(
                f"Item #{idx+1} '{r_name}': multiple catalogue matches; no material was "
                "auto-selected. Confirm material_id/material_code or review the candidate list."
            )
    db.flush()

    new_rfq: Optional[RFQ] = None
    rfq_title = f"RFQ: {req_title}"[:255]
    for attempt in range(10):
        try:
            with db.begin_nested():
                rfq_num = generate_rfq_number(db)
                new_rfq = RFQ(
                    **issue_collection(db, new_req, rfq_window, submission_deadline=req.submission_deadline,
                        submission_hours=req.submission_hours, submission_closes_at=req.submission_closes_at),
                    org_id=org_id,
                    requirement_id=new_req.id,
                    rfq_number=rfq_num,
                    revision=1,
                    title=rfq_title,
                    status="open",
                    submission_deadline=req.submission_deadline,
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

    for idx, rli in enumerate(line_items, start=1):
        db.add(RFQLineItem(rfq_id=new_rfq.id, requirement_line_item_id=rli.id, issue_order=idx))
        db.add(ActiveRFQLineItemClaim(requirement_line_item_id=rli.id, rfq_id=new_rfq.id))

    # Invitations: Connect and Build directory vendors + External builder vendors
    invited_v_ids = set()
    for vid in req.nanjil_vendor_ids:
        v = db.query(Vendor).filter(Vendor.id == vid.strip(), Vendor.is_active == True, Vendor.is_public_directory == True).first()
        if v and v.id not in invited_v_ids:
            db.add(RFQVendorInvitation(rfq_id=new_rfq.id, vendor_id=v.id, status="invited",
                token_expires_at=new_rfq_invitation_expires_at(new_rfq)))
            invited_v_ids.add(v.id)

    for ext_in in req.external_vendors:
        shadow_v = _resolve_or_create_external_vendor(db, org_id, intg.id, ext_in)
        if shadow_v.id not in invited_v_ids:
            db.add(RFQVendorInvitation(rfq_id=new_rfq.id, vendor_id=shadow_v.id, status="invited",
                token_expires_at=new_rfq_invitation_expires_at(new_rfq)))
            invited_v_ids.add(shadow_v.id)

    db.flush()

    register_rfq_share_code(new_rfq, new_req)

    # Reuse the canonical rfq.created payload builder so the synchronous response carries
    # the same signed public quote links as the outbound webhook event. Link generation is
    # derived/read-only: never let it roll back the committed RFQ (the webhook retries after).
    quote_links: List[dict] = []
    public_link: Optional[str] = None
    try:
        created_links = _build_rfq_created_payload(db, new_rfq, new_req)
        if isinstance(created_links, dict):
            quote_links = created_links.get("quote_links", []) or []
        primary_link = quote_links[0] if quote_links else {}
        public_link = primary_link.get("url") or primary_link.get("signed_path")
    except Exception:
        quote_links = []
        public_link = None

    mapped_items = _integration_rfq_items(new_rfq)
    for result, mapped in zip(match_results, mapped_items):
        result.update(mapped)
    resp_payload = {
        "nanjil_requirement_id": new_req.requirement_code,
        "requirement_id": new_req.id,
        **collection_fields(new_rfq),
        "nanjil_rfq_id": new_rfq.rfq_number,
        "rfq_id": new_rfq.id,
        "revision": new_rfq.revision,
        "status": "rfq_created",
        "invited_vendors_count": len(invited_v_ids),
        "builder_reference": builder_ref,
        "external_request_id": builder_ref,
        "rfq_share_url": registered_rfq_share_url(new_rfq, new_req, _public_base_url()),
        "public_link": public_link,
        "quote_links": quote_links,
        "warnings": warnings,
        "items": match_results,
    }

    # Preserve the exact original inbound payload (external ids, brand, specifications,
    # quantities and material details) in the existing external inbound sync/archive log,
    # linked to the authenticated org and the created requirement. Append-only archive; it
    # never drives material/vendor matching or selection.
    db.add(AmalSyncLog(
        org_id=org_id,
        external_indent_id=builder_ref[:100],
        status="processed",
        requirement_id=new_req.id,
        request_payload=canonical_payload,
        response_payload=json.dumps(resp_payload),
    ))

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
    if (old_rfq.status or "").lower() in {"closed", "awarded", "cancelled"}:
        raise HTTPException(status_code=400, detail="Cannot revise a closed, awarded or cancelled RFQ.")

    req_obj = db.query(Requirement).filter(Requirement.id == old_rfq.requirement_id).first()
    rev_window = (
        int(req.comparison_window_minutes)
        if req.comparison_window_minutes is not None
        else getattr(old_rfq, "comparison_window_minutes", None)
    )
    if rev_window is not None and (rev_window < 0 or rev_window > 1440):
        raise HTTPException(status_code=422, detail="comparison_window_minutes must be between 0 and 1440.")
    if req.items:
        _validate_external_item_ids(req.items, any(ri.requirement_line_item and ri.requirement_line_item.external_item_id is not None for ri in old_rfq.line_items))
    old_rfq.status = "closed"
    db.query(ActiveRFQLineItemClaim).filter(ActiveRFQLineItemClaim.rfq_id == old_rfq.id).delete(synchronize_session=False)

    new_items: List[RequirementLineItem] = []
    if req.items:
        for idx, item in enumerate(req.items):
            if item.quantity <= 0 or not (item.unit or "").strip():
                raise HTTPException(status_code=422, detail=f"Item #{idx+1} requires positive quantity and unit.")
            mat_id, svc_id, r_name, r_sub, _match_info = _resolve_catalog_ref(db, item)
            rli = RequirementLineItem(
                requirement_id=req_obj.id,
                external_item_id=item.external_item_id,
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

    revision_submission = dict(
        submission_deadline=req.submission_deadline, submission_hours=req.submission_hours,
        submission_closes_at=req.submission_closes_at
    )
    if not any(v is not None for v in revision_submission.values()):
        if old_rfq.submission_deadline is not None:
            revision_submission["submission_deadline"] = old_rfq.submission_deadline
        else:
            revision_submission["submission_closes_at"] = rfq_submission_closes_at(old_rfq)
    new_rfq = RFQ(
        **issue_collection(db, req_obj, rev_window, **revision_submission),
        org_id=org_id,
        requirement_id=req_obj.id,
        rfq_number=generate_rfq_number(db),
        revision=(getattr(old_rfq, "revision", 1) or 1) + 1,
        parent_rfq_id=old_rfq.id,
        title=(req.title or old_rfq.title or "")[:255],
        status="open",
        submission_deadline=revision_submission["submission_deadline"],
        delivery_address=(req.delivery_location or old_rfq.delivery_address),
        instructions=(req.instructions or old_rfq.instructions),
        comparison_window_minutes=rev_window,
    )
    db.add(new_rfq)
    db.flush()

    for idx, rli in enumerate(new_items, start=1):
        db.add(RFQLineItem(rfq_id=new_rfq.id, requirement_line_item_id=rli.id, issue_order=idx))
        db.add(ActiveRFQLineItemClaim(requirement_line_item_id=rli.id, rfq_id=new_rfq.id))
    for old_inv in old_rfq.invitations:
        if old_inv.status != "declined":
            db.add(RFQVendorInvitation(rfq_id=new_rfq.id, vendor_id=old_inv.vendor_id, status="invited",
                token_expires_at=new_rfq_invitation_expires_at(new_rfq)))

    register_rfq_share_code(new_rfq, req_obj)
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
        "rfq_share_url": registered_rfq_share_url(new_rfq, req_obj, _public_base_url()),
        "status": "revised",
        "previous_rfq_id": old_rfq.id,
        "rfq_id": new_rfq.id,
        **collection_fields(new_rfq),
        "nanjil_rfq_id": new_rfq.rfq_number,
        "revision": new_rfq.revision,
        "items": _integration_rfq_items(new_rfq),
    }


def _digest_iso_dt(value):
    if value is None:
        return None
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except Exception:
            return value
    try:
        if value.tzinfo is None:
            value = value.replace(tzinfo=timezone.utc)
        return value.isoformat(timespec="microseconds")
    except Exception:
        return None


@router.get("/rfqs/{rfq_ref}/digest-status")
def get_rfq_digest_status(
    rfq_ref: str,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    """Builder-facing incremental digest / checkpoint status for an RFQ.

    Read-only and organization-scoped. Returns the current collection generation,
    deadline/extension metadata, the high-water cursor and delivery status of each
    15/30/45/final checkpoint, plus the scheduled comparison jobs. The digest cursor
    (``last_quote_created_at`` / ``cumulative_count``) only advances after successful
    outbox delivery; this endpoint never mutates that state.
    """
    _, _intg, org_id = auth
    rfq = (
        db.query(RFQ)
        .filter(RFQ.org_id == org_id, or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref))
        .first()
    )
    if rfq is None:
        raise HTTPException(status_code=404, detail="RFQ not found")

    generation = int(getattr(rfq, "collection_generation", 1) or 1)

    checkpoints = (
        db.query(RFQDigestCheckpoint)
        .filter(RFQDigestCheckpoint.rfq_id == rfq.id)
        .order_by(
            RFQDigestCheckpoint.generation.asc(),
            RFQDigestCheckpoint.sequence.asc(),
            RFQDigestCheckpoint.stage.asc(),
        )
        .all()
    )
    jobs = (
        db.query(WebhookScheduledJob)
        .filter(WebhookScheduledJob.rfq_id == rfq.id)
        .order_by(WebhookScheduledJob.scheduled_for.asc())
        .all()
    )

    delivered = [
        c for c in checkpoints
        if (c.status or "").lower() == "delivered" or c.delivered_at is not None
    ]
    with_ts = [c for c in delivered if c.delivered_at is not None]
    if with_ts:
        last_cp = max(with_ts, key=lambda c: c.delivered_at)
    elif delivered:
        last_cp = delivered[0]
    else:
        last_cp = None

    def _cp(c):
        return {
            "stage": c.stage,
            "generation": int(c.generation or 1),
            "sequence": int(c.sequence or 0),
            "status": c.status,
            "scheduled_for": _digest_iso_dt(c.scheduled_for),
            "delivered_at": _digest_iso_dt(c.delivered_at),
            "event_id": c.event_id,
            "job_id": c.job_id,
            "cumulative_count": int(c.cumulative_count or 0),
            "new_count": int(c.new_count or 0),
            "revised_count": c.revised_count,
            "last_quote_created_at": _digest_iso_dt(c.last_quote_created_at),
            "last_quote_id": c.last_quote_id,
            "last_error": c.last_error,
        }

    def _job(j):
        return {
            "id": j.id,
            "event_type": j.event_type,
            "status": j.status,
            "scheduled_for": _digest_iso_dt(j.scheduled_for),
            "dispatched_at": _digest_iso_dt(j.dispatched_at),
            "attempts": int(getattr(j, "attempts", 0) or 0),
            "last_error": getattr(j, "last_error", None),
            "delivery_ids_json": j.delivery_ids_json,
        }

    current = [c for c in checkpoints if int(c.generation or 1) == generation]

    return {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "generation": generation,
        "collection_deadline": _digest_iso_dt(getattr(rfq, "collection_deadline", None)),
        "collection_original_deadline": _digest_iso_dt(getattr(rfq, "collection_original_deadline", None)),
        "extension_count": int(getattr(rfq, "collection_extended_count", 0) or 0),
        "last_successful_digest": _digest_iso_dt(last_cp.delivered_at) if last_cp else None,
        "current_generation_checkpoints": len(current),
        "checkpoints": [_cp(c) for c in checkpoints],
        "scheduled_jobs": [_job(j) for j in jobs],
    }


def _collection_extended_event_id(org_id: str, rfq_id: str, generation: int, request_key: str) -> str:
    """Deterministic, bounded event id (leaves room for per-endpoint suffix <=64 chars)."""
    digest = hashlib.sha256(
        f"{org_id}|{rfq_id}|{generation}|{request_key}".encode("utf-8")
    ).hexdigest()[:24]
    return f"evt_rfq_ext_{digest}"


def _digest_deterministic_job_id(rfq_id: str, generation: int, stage: str) -> str:
    return f"whj_digest_{rfq_id}_g{generation}_{stage}"


def _stored_extension_minutes(db: Session, rfq_id: str, request_key: str, default: int) -> int:
    """Recover the originally committed extension_minutes for stable replay payloads."""
    try:
        rows = (
            db.query(AuditLog)
            .filter(
                AuditLog.action == "RFQ_COLLECTION_EXTENDED",
                AuditLog.entity_type == "rfq",
                AuditLog.entity_id == rfq_id,
            )
            .order_by(AuditLog.created_at.desc())
            .limit(50)
            .all()
        )
        for row in rows:
            try:
                details = json.loads(row.details or "{}")
            except Exception:
                continue
            if details.get("request_key") == request_key:
                minutes = details.get("extension_minutes")
                if isinstance(minutes, int) and minutes > 0:
                    return minutes
    except Exception:
        pass
    return default


def _cancel_superseded_digest_jobs(db: Session, rfq_id: str, current_generation: int) -> None:
    """Cancel unfinished old-generation digest jobs (including already claimed ones)."""
    try:
        jobs = (
            db.query(WebhookScheduledJob)
            .filter(WebhookScheduledJob.rfq_id == rfq_id)
            .all()
        )
        now = datetime.now(timezone.utc)
        changed = False
        for job in jobs:
            jid = str(job.id or "")
            if not jid.startswith(f"whj_digest_{rfq_id}_") and not jid.startswith("whj_digest_"):
                continue
            if job.status not in ("pending", "processing"):
                continue
            import re
            match = re.search(r"_g(\d+)_(?:15|30|45|final)$", jid)
            if match and int(match.group(1)) < current_generation:
                job.status = "cancelled"
                job.updated_at = now
                job.claim_id = None
                job.locked_by = None
                job.locked_at = None
                job.lease_expires_at = None
                changed = True
        if changed:
            db.commit()
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass


@router.post("/rfqs/{rfq_ref}/extend-collection")
def extend_rfq_collection(
    rfq_ref: str,
    req: ExtendCollectionRequest,
    request: Request,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    """
    Extend the RFQ quotation collection window.
    
    This endpoint uses the database function nanjil_extend_collection_v2 for atomic,
    idempotent extension with request-key deduplication. It:
    - Validates org ownership and RFQ lifecycle
    - Preserves original deadline on first extension
    - Increments generation counter (supersedes old checkpoints/jobs)
    - Returns persisted extension history
    - Is safe to retry with the same request_key
    """
    _, intg, org_id = auth

    ext_minutes = req.extension_minutes if req.extension_minutes is not None else req.minutes
    if ext_minutes is None or isinstance(ext_minutes, bool) or not isinstance(ext_minutes, int):
        raise HTTPException(status_code=422, detail="extension_minutes must be an integer between 1 and 1440")
    if ext_minutes < 1 or ext_minutes > 1440:
        raise HTTPException(status_code=422, detail="extension_minutes must be between 1 and 1440")

    request_key = (request.headers.get("Idempotency-Key") or "").strip() or (req.request_key or "").strip()
    if not request_key:
        raise HTTPException(status_code=422, detail="Idempotency-Key header (or request_key) is required")
    if len(request_key) > 128:
        raise HTTPException(status_code=422, detail="request_key must be at most 128 characters")

    # Call the PostgreSQL function via raw SQL (function is PG-only)
    # For SQLite (tests), we implement the logic in Python
    from sqlalchemy import text

    is_pg = db.bind.dialect.name == "postgresql"

    if is_pg:
        # psycopg2 does not adapt a python dict to jsonb automatically; bind JSON text
        # and cast explicitly so the transactional v2 function runs atomically on PG.
        result = db.execute(
            text("SELECT nanjil_extend_collection_v2(CAST(:p AS jsonb))"),
            {"p": json.dumps({
                "org_id": org_id,
                "rfq_id": rfq_ref,
                "extension_minutes": ext_minutes,
                "request_key": request_key,
                "actor_user_id": "",  # API key auth, no user context
            })}
        ).scalar()
        result = json.loads(result) if isinstance(result, str) else result
        # Commit the extension atomically before any best-effort side effects.
        db.commit()
    else:
        # SQLite fallback for tests - implement the logic in Python
        result = _extend_collection_sqlite(db, org_id, rfq_ref, ext_minutes, request_key)

    outcome = result.get("outcome")
    is_replay = bool(result.get("replay", False))

    if outcome == "not_found":
        raise HTTPException(status_code=404, detail="RFQ not found")
    elif outcome == "invalid_status":
        raise HTTPException(status_code=400, detail=f"Cannot extend RFQ with status: {result.get('status')}")
    elif outcome == "request_key_conflict":
        raise HTTPException(status_code=409, detail="Request key already used for a different RFQ or organization")
    elif outcome != "extended":
        raise HTTPException(status_code=500, detail=f"Unexpected outcome: {outcome}")

    for _deadline_key in ("previous_deadline", "collection_deadline", "collection_original_deadline"):
        if _deadline_key in result:
            result[_deadline_key] = _digest_iso_dt(result[_deadline_key])

    rfq = db.query(RFQ).filter(RFQ.org_id == org_id, or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref)).first()
    req_obj = db.query(Requirement).filter(Requirement.id == rfq.requirement_id).first() if rfq else None
    result_generation = int(result.get("generation") or (rfq.collection_generation if rfq else 1) or 1)
    current_generation = int(getattr(rfq, "collection_generation", 1) or 1) if rfq else 1

    # Replays must return the ORIGINAL outcome snapshot even if later extensions or
    # lifecycle transitions happened after the original key was committed.
    if rfq and is_replay:
        history_row = (
            db.query(RFQCollectionExtension)
            .filter(RFQCollectionExtension.request_key == request_key)
            .first()
        )
        if history_row:
            result["previous_deadline"] = _digest_iso_dt(history_row.previous_deadline)
            result["collection_deadline"] = _digest_iso_dt(history_row.new_deadline)
            original_count = (
                db.query(RFQCollectionExtension)
                .filter(
                    RFQCollectionExtension.rfq_id == rfq.id,
                    RFQCollectionExtension.generation <= history_row.generation,
                )
                .count()
            )
            result["collection_extended_count"] = original_count or result.get("collection_extended_count") or 0

    stored_minutes = _stored_extension_minutes(db, rfq.id, request_key, ext_minutes) if rfq else ext_minutes

    # Cancel any in-flight old-generation digest jobs that survived the DB function
    # (the PG transaction cancels pending rows; claimed/processing rows are cancelled
    # here and the dispatcher also rejects superseded checkpoints before emission).
    if rfq and not is_replay:
        _cancel_superseded_digest_jobs(db, rfq.id, result_generation)

    # Persist/reconcile the 4 digest checkpoints + scheduled jobs for the committed generation.
    scheduled = _ensure_collection_digest_schedule(
        db,
        org_id=org_id,
        integration_id=getattr(intg, "id", None),
        rfq=rfq,
        generation=result_generation,
        collection_deadline=result.get("collection_deadline"),
    )

    # Emit rfq.collection_extended with a deterministic bounded event id. Runs on
    # replay too so a crash between extension commit and outbox persistence is
    # repaired idempotently (existing matching delivery rows are reused).
    if rfq:
        emit_integration_event_best_effort(
            db,
            org_id=org_id,
            event_type="rfq.collection_extended",
            entity_type="rfq",
            entity_id=rfq.id,
            rfq=rfq,
            req_obj=req_obj,
            event_id=_collection_extended_event_id(org_id, rfq.id, result_generation, request_key),
            extra_data={
                "extension_minutes": stored_minutes,
                "request_key": request_key,
                "generation": result_generation,
                "collection_generation": result_generation,
                "previous_deadline": result.get("previous_deadline"),
                "collection_deadline": result.get("collection_deadline"),
                "new_deadline": result.get("collection_deadline"),
                "collection_original_deadline": result.get("collection_original_deadline"),
                "original_deadline": result.get("collection_original_deadline"),
                "collection_extended_count": result.get("collection_extended_count"),
                "extension_count": result.get("collection_extended_count"),
                "rfq_reference": result.get("rfq_number") or rfq.id,
                "replay": False,
            },
        )
        if not is_replay or result_generation == current_generation:
            schedule_comparison_window_if_configured(db, org_id=org_id, rfq=rfq)

    # Return the extension result
    response = {
        "outcome": "extended",
        "request_key": request_key,
        "rfq_id": result["rfq_id"],
        "rfq_number": result["rfq_number"],
        "status": result["status"],
        "status_value": result["status"],
        "previous_deadline": result.get("previous_deadline"),
        "collection_deadline": result["collection_deadline"],
        "collection_original_deadline": result["collection_original_deadline"],
        "collection_extended_count": result["collection_extended_count"],
        "extension_count": result["collection_extended_count"],
        "extension_minutes": stored_minutes,
        "generation": result_generation,
        "replay": is_replay,
        "scheduled_checkpoints": scheduled,
    }

    return response


def _ensure_tz(dt):
    if dt is None:
        return None
    if getattr(dt, "tzinfo", None) is None:
        return dt.replace(tzinfo=timezone.utc)
    return dt


def _digest_stage_plan(collection_deadline: Optional[datetime]) -> list[dict]:
    """Exactly 4 checkpoints for the committed generation: 15,30,45,final(deadline)."""
    now = datetime.now(timezone.utc)
    dl = _ensure_tz(collection_deadline)
    if dl is None:
        dl = now + timedelta(minutes=60)
    # Never schedule in the past; preserve stage identity even if window is short.
    final_at = max(dl, now)
    def at_or_before(target: datetime) -> datetime:
        t = target if target <= final_at else final_at
        return max(t, now)
    return [
        {"stage": "15", "sequence": 1, "scheduled_for": at_or_before(now + timedelta(minutes=15))},
        {"stage": "30", "sequence": 2, "scheduled_for": at_or_before(now + timedelta(minutes=30))},
        {"stage": "45", "sequence": 3, "scheduled_for": at_or_before(now + timedelta(minutes=45))},
        {"stage": "final", "sequence": 4, "scheduled_for": final_at},
    ]


def _ensure_collection_digest_schedule(
    db: Session,
    *,
    org_id: str,
    integration_id: Optional[str],
    rfq: Optional[RFQ],
    generation: int,
    collection_deadline: Optional[Any],
) -> list[dict]:
    """Create/reconcile missing digest checkpoints + scheduled jobs for a committed generation.

    Idempotent and concurrency-safe:
    - unique (rfq_id, stage, generation) prevents duplicate checkpoints.
    - deterministic job id per (rfq,generation,stage) prevents duplicate jobs.
    - never recreates superseded/cancelled old-generation work; only touches the given generation.
    - preserves delivered history (does not overwrite delivered checkpoints/jobs).
    """
    if rfq is None:
        return []
    # Lock and re-read the RFQ generation so a concurrent extension cannot commit a
    # newer generation while this worker is still scheduling stale old-generation work.
    try:
        db.refresh(rfq, with_for_update=True)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
        rfq = db.query(RFQ).filter(RFQ.id == rfq.id).first()
        if rfq is None:
            return []
    try:
        current_generation = int(getattr(rfq, "collection_generation", 1) or 1)
    except Exception:
        current_generation = 1
    generation = int(generation or current_generation)
    if generation != current_generation:
        # Reconcile only the current collection generation. Historical generations are
        # terminal (superseded) and must never be resurrected by a replay/repair call.
        rows = (
            db.query(RFQDigestCheckpoint)
            .filter(
                RFQDigestCheckpoint.rfq_id == rfq.id,
                RFQDigestCheckpoint.generation == generation,
            )
            .order_by(RFQDigestCheckpoint.sequence.asc())
            .all()
        )
        out = []
        for cp in rows:
            job = (
                db.query(WebhookScheduledJob)
                .filter(WebhookScheduledJob.id == cp.job_id)
                .first()
                if cp.job_id
                else None
            )
            out.append({
                "stage": cp.stage,
                "generation": generation,
                "checkpoint_id": cp.id,
                "event_id": cp.event_id,
                "job_id": cp.job_id,
                "scheduled_for": (
                    job.scheduled_for.isoformat() if job and job.scheduled_for
                    else (cp.scheduled_for.isoformat() if cp.scheduled_for else None)
                ),
                "status": job.status if job else cp.status,
                "deduped": True,
            })
        return out
    if isinstance(collection_deadline, str):
        try:
            collection_deadline = datetime.fromisoformat(collection_deadline.replace("Z", "+00:00"))
        except Exception:
            collection_deadline = None
    dl = _ensure_tz(collection_deadline) or _ensure_tz(getattr(rfq, "collection_deadline", None))
    plan = _digest_stage_plan(dl)
    scheduled: list[dict] = []

    for item in plan:
        stage = item["stage"]
        job_id = _digest_deterministic_job_id(rfq.id, generation, stage)
        event_id = f"evt_digest_{rfq.id}_g{generation}_{stage}"

        cp = (
            db.query(RFQDigestCheckpoint)
            .filter(
                RFQDigestCheckpoint.rfq_id == rfq.id,
                RFQDigestCheckpoint.stage == stage,
                RFQDigestCheckpoint.generation == generation,
            )
            .first()
        )
        if cp is None:
            cp = RFQDigestCheckpoint(
                id=f"rdc_{secrets.token_hex(12)}",
                org_id=org_id,
                integration_id=integration_id,
                rfq_id=rfq.id,
                stage=stage,
                generation=generation,
                status="scheduled",
                sequence=item["sequence"],
                scheduled_for=item["scheduled_for"],
                event_id=event_id,
                job_id=job_id,
            )
            db.add(cp)
            try:
                db.flush()
            except IntegrityError:
                db.rollback()
                cp = (
                    db.query(RFQDigestCheckpoint)
                    .filter(
                        RFQDigestCheckpoint.rfq_id == rfq.id,
                        RFQDigestCheckpoint.stage == stage,
                        RFQDigestCheckpoint.generation == generation,
                    )
                    .first()
                )
        else:
            # Reconcile missing linkage only; never clobber delivered/superseded history.
            if not cp.job_id:
                cp.job_id = job_id
            if not cp.event_id:
                cp.event_id = event_id
            if cp.scheduled_for is None and cp.status in ("scheduled", "failed"):
                cp.scheduled_for = item["scheduled_for"]
            if cp.integration_id is None and integration_id:
                cp.integration_id = integration_id

        # Ensure scheduled job exists (deterministic id). Never resurrect delivered/cancelled/superseded work.
        effective_job_id = cp.job_id if cp and cp.job_id else job_id
        job = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == effective_job_id).first()
        cp_status = str((cp.status if cp else None) or "scheduled").lower()
        terminal_cp = cp_status in ("delivered", "superseded", "cancelled")
        if job is None and not terminal_cp and cp_status in ("scheduled", "failed"):
            job = WebhookScheduledJob(
                id=effective_job_id,
                org_id=org_id,
                integration_id=integration_id or (cp.integration_id if cp else None) or "",
                rfq_id=rfq.id,
                event_type="rfq.comparison_ready",
                scheduled_for=(cp.scheduled_for if cp and cp.scheduled_for else item["scheduled_for"]),
                status="pending",
            )
            # integration_id is non-nullable in model; fall back to RFQ's org integration lookup not available here.
            # If missing, skip job creation rather than corrupting data.
            if job.integration_id:
                db.add(job)
                try:
                    db.flush()
                except IntegrityError:
                    db.rollback()
                    job = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == effective_job_id).first()
            else:
                job = None
        elif job is not None:
            # Do not touch dispatched/cancelled/failed-history jobs; only reconcile missing schedule on pending.
            if job.status == "pending" and job.scheduled_for is None:
                job.scheduled_for = (cp.scheduled_for if cp and cp.scheduled_for else item["scheduled_for"])

        scheduled.append({
            "stage": stage,
            "generation": generation,
            "checkpoint_id": getattr(cp, "id", None),
            "event_id": getattr(cp, "event_id", event_id),
            "job_id": effective_job_id,
            "scheduled_for": (
                job.scheduled_for.isoformat() if job and job.scheduled_for
                else ((cp.scheduled_for.isoformat() if cp and cp.scheduled_for else item["scheduled_for"].isoformat()))
            ),
            "status": (job.status if job else (cp.status if cp else "scheduled")),
        })

    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        # Best-effort idempotent reconcile under race: re-read existing rows.
        scheduled = []
        for item in plan:
            stage = item["stage"]
            cp = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == rfq.id,
                RFQDigestCheckpoint.stage == stage,
                RFQDigestCheckpoint.generation == generation,
            ).first()
            job = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == (cp.job_id if cp and cp.job_id else f"whj_digest_{rfq.id}_g{generation}_{stage}")).first()
            if cp:
                scheduled.append({
                    "stage": stage, "generation": generation, "checkpoint_id": cp.id,
                    "event_id": cp.event_id, "job_id": cp.job_id,
                    "scheduled_for": (job.scheduled_for.isoformat() if job and job.scheduled_for else (cp.scheduled_for.isoformat() if cp.scheduled_for else None)),
                    "status": (job.status if job else cp.status),
                })
    return scheduled


def _extend_collection_sqlite(db: Session, org_id: str, rfq_ref: str, ext_minutes: int, request_key: str) -> dict:
    """SQLite fallback implementation of collection extension logic (for tests)."""
    from datetime import datetime, timezone
    import json
    
    # Serialize same-key requests (advisory lock not available in SQLite)
    # The UNIQUE constraint on request_key provides the hard backstop
    
    rfq = (
        db.query(RFQ)
        .filter(RFQ.org_id == org_id, or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref))
        .with_for_update()
        .first()
    )
    
    if not rfq:
        return {"outcome": "not_found"}

    # Check idempotency replay BEFORE lifecycle status so a retry of an already
    # committed extension still returns its original outcome after the RFQ moves on.
    existing = (
        db.query(RFQCollectionExtension)
        .filter(RFQCollectionExtension.request_key == request_key)
        .with_for_update()
        .first()
    )

    if existing:
        if existing.org_id == org_id and existing.rfq_id == rfq.id:
            original_count = (
                db.query(RFQCollectionExtension)
                .filter(
                    RFQCollectionExtension.rfq_id == rfq.id,
                    RFQCollectionExtension.generation <= existing.generation,
                )
                .count()
            )
            return {
                "outcome": "extended",
                "replay": True,
                "request_key": request_key,
                "rfq_id": rfq.id,
                "rfq_number": rfq.rfq_number,
                "status": rfq.status,
                "previous_deadline": existing.previous_deadline.isoformat() if existing.previous_deadline else None,
                "collection_deadline": existing.new_deadline.isoformat() if existing.new_deadline else None,
                "collection_original_deadline": rfq.collection_original_deadline.isoformat() if rfq.collection_original_deadline else existing.previous_deadline.isoformat() if existing.previous_deadline else None,
                "collection_extended_count": original_count,
                "generation": existing.generation,
            }
        # Key was already used for a different RFQ/org
        return {"outcome": "request_key_conflict"}

    if (rfq.status or "").lower() in ("awarded", "cancelled", "closed"):
        return {"outcome": "invalid_status", "status": rfq.status, "rfq_id": rfq.id, "rfq_number": rfq.rfq_number}

    now = datetime.now(timezone.utc)
    
    def _ensure_tz(dt):
        """Ensure datetime is timezone-aware (UTC)."""
        if dt is None:
            return None
        if dt.tzinfo is None:
            return dt.replace(tzinfo=timezone.utc)
        return dt
    
    # Snapshot the previous deadline
    prev_deadline = _ensure_tz(rfq.collection_deadline)
    if prev_deadline is None:
        if rfq.submission_deadline:
            prev_deadline = datetime.combine(rfq.submission_deadline, datetime.min.time(), tzinfo=timezone.utc)
        else:
            prev_deadline = now
    
    # Snapshot the original deadline once
    orig_deadline = _ensure_tz(rfq.collection_original_deadline)
    if orig_deadline is None:
        orig_deadline = _ensure_tz(rfq.collection_deadline)
        if orig_deadline is None:
            if rfq.submission_deadline:
                orig_deadline = datetime.combine(rfq.submission_deadline, datetime.min.time(), tzinfo=timezone.utc)
            else:
                orig_deadline = now
    
    # Extend from current deadline; if elapsed, reopen relative to now
    base = _ensure_tz(rfq.collection_deadline)
    if base is None:
        if rfq.submission_deadline:
            base = datetime.combine(rfq.submission_deadline, datetime.min.time(), tzinfo=timezone.utc)
        else:
            base = now
    if base < now:
        base = now
    
    from datetime import timedelta
    new_deadline = base + timedelta(minutes=ext_minutes)
    
    # Update RFQ
    rfq.collection_original_deadline = orig_deadline
    rfq.collection_deadline = new_deadline
    rfq.collection_extended_count = (rfq.collection_extended_count or 0) + 1
    rfq.collection_generation = (rfq.collection_generation or 1) + 1
    rfq.updated_at = now
    
    new_gen = rfq.collection_generation
    new_count = rfq.collection_extended_count
    
    # Persist extension history
    import secrets
    history_id = "rfx_" + secrets.token_hex(12)
    ext_record = RFQCollectionExtension(
        id=history_id,
        rfq_id=rfq.id,
        org_id=org_id,
        request_key=request_key,
        generation=new_gen,
        previous_deadline=prev_deadline,
        new_deadline=new_deadline,
        created_at=now,
    )
    db.add(ext_record)
    
    # Supersede old-generation checkpoints (non-delivered only)
    from packages.db.models import RFQDigestCheckpoint
    db.query(RFQDigestCheckpoint).filter(
        RFQDigestCheckpoint.rfq_id == rfq.id,
        RFQDigestCheckpoint.generation < new_gen,
        RFQDigestCheckpoint.status.in_(["scheduled", "claimed", "processing", "failed"])
    ).update({"status": "superseded", "updated_at": now}, synchronize_session=False)
    
    # Cancel pending + claimed/processing old-generation digest jobs that have not
    # completed (delivered/dispatched history is preserved).
    old_jobs = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.rfq_id == rfq.id).all()
    import re
    for old_job in old_jobs:
        jid = str(old_job.id or "")
        if old_job.status == "pending" or (
            old_job.status == "processing" and jid.startswith("whj_digest_")
        ):
            match = re.search(r"_g(\d+)_(?:15|30|45|final)$", jid)
            if old_job.status == "pending" or (match and int(match.group(1)) < new_gen):
                old_job.status = "cancelled"
                old_job.updated_at = now
                old_job.claim_id = None
                old_job.locked_by = None
                old_job.locked_at = None
                old_job.lease_expires_at = None
    
    # Audit log
    audit_id = "aud_" + secrets.token_hex(12)
    from packages.db.models import AuditLog
    audit = AuditLog(
        id=audit_id,
        org_id=org_id,
        user_id=None,
        action="RFQ_COLLECTION_EXTENDED",
        entity_type="rfq",
        entity_id=rfq.id,
        details=json.dumps({
            "rfq_number": rfq.rfq_number,
            "extension_minutes": ext_minutes,
            "request_key": request_key,
            "previous_deadline": prev_deadline.isoformat() if prev_deadline else None,
            "collection_deadline": new_deadline.isoformat() if new_deadline else None,
            "collection_original_deadline": orig_deadline.isoformat() if orig_deadline else None,
            "generation": new_gen,
            "collection_extended_count": new_count,
        }),
        ip_address="server",
        created_at=now,
    )
    db.add(audit)
    
    from sqlalchemy.exc import IntegrityError as _IntegrityError
    try:
        db.commit()
    except _IntegrityError:
        # Concurrent duplicate request_key: another transaction won the extension.
        db.rollback()
        existing = (
            db.query(RFQCollectionExtension)
            .filter(RFQCollectionExtension.request_key == request_key)
            .first()
        )
        if existing and existing.org_id == org_id and existing.rfq_id == rfq.id:
            original_count = (
                db.query(RFQCollectionExtension)
                .filter(
                    RFQCollectionExtension.rfq_id == rfq.id,
                    RFQCollectionExtension.generation <= existing.generation,
                )
                .count()
            )
            fresh_rfq = db.query(RFQ).filter(RFQ.id == rfq.id).first() or rfq
            return {
                "outcome": "extended",
                "replay": True,
                "request_key": request_key,
                "rfq_id": fresh_rfq.id,
                "rfq_number": fresh_rfq.rfq_number,
                "status": fresh_rfq.status,
                "previous_deadline": existing.previous_deadline.isoformat() if existing.previous_deadline else None,
                "collection_deadline": existing.new_deadline.isoformat() if existing.new_deadline else None,
                "collection_original_deadline": fresh_rfq.collection_original_deadline.isoformat() if fresh_rfq.collection_original_deadline else None,
                "collection_extended_count": original_count,
                "generation": existing.generation,
            }
        if existing:
            return {"outcome": "request_key_conflict"}
        raise

    return {
        "outcome": "extended",
        "replay": False,
        "request_key": request_key,
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "status": rfq.status,
        "previous_deadline": prev_deadline.isoformat() if prev_deadline else None,
        "collection_deadline": new_deadline.isoformat() if new_deadline else None,
        "collection_original_deadline": orig_deadline.isoformat() if orig_deadline else None,
        "collection_extended_count": new_count,
        "generation": new_gen,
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
        "items": _integration_rfq_items(rfqs[0]) if rfqs else [],
        "rfqs": [
            {"id": r.id, "rfq_number": r.rfq_number, "revision": getattr(r, "revision", 1), "status": r.status, **collection_fields(r)}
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
    req_obj = db.query(Requirement).filter(Requirement.id == rfq.requirement_id, Requirement.org_id == org_id).first()
    items = _integration_rfq_items(rfq)
    invs = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq.id).all()
    return {
        "rfq_share_url": registered_rfq_share_url(rfq, req_obj, _public_base_url()),
        "id": rfq.id,
        "nanjil_rfq_id": rfq.rfq_number,
        "revision": getattr(rfq, "revision", 1),
        "status": rfq.status,
        "delivery_address": rfq.delivery_address,
        **collection_fields(rfq),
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
        "pdf_url": f"/api/v1/integrations/purchase-orders/{po.id}/pdf",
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


@router.get("/purchase-orders/{po_ref}/pdf")
def download_integration_purchase_order_pdf(
    po_ref: str,
    auth=Depends(require_integration_auth),
    db: Session = Depends(get_db),
):
    """Integration-key authorized PO PDF download (org-scoped)."""
    from fastapi.responses import Response
    from apps.api.src.modules.procurement import _build_po_pdf_bytes

    _, _, org_id = auth
    po = (
        db.query(PurchaseOrder)
        .filter(PurchaseOrder.org_id == org_id, or_(PurchaseOrder.id == po_ref, PurchaseOrder.po_number == po_ref))
        .first()
    )
    if not po:
        raise HTTPException(status_code=404, detail="Purchase order not found")
    vendor = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
    rfq = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
    items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
    lines = [
        f"Purchase Order: {po.po_number}",
        f"Status: {po.status}",
        f"Vendor: {(vendor.name if vendor else 'Supplier')}",
        f"RFQ: {(rfq.rfq_number if rfq else po.rfq_id)}",
        f"Total (paise): {int(po.total_paise)}",
        f"Delivery address: {po.delivery_address or '-'}",
        "",
        "Line items:",
    ]
    for it in items:
        lines.append(
            f"- {it.material_name} | qty={int(it.quantity)} {it.unit} | unit={int(it.unit_price_paise)} | total={int(it.total_paise)}"
        )
    pdf = _build_po_pdf_bytes(lines)
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{po.po_number}.pdf"'},
    )
