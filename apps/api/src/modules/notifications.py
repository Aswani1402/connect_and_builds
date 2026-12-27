import json
from typing import Any, Dict, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel, Field
from sqlalchemy.orm import Session

from packages.db.session import get_db
from packages.db.models import (
    NotificationLog,
    Vendor,
    WhatsAppConsent,
    WhatsAppMessage,
    WhatsAppOTP,
    WhatsAppTemplate,
)
from apps.api.src.core.security import create_otp_proof, get_current_user, require_roles, log_audit_event
from apps.api.src.core.whatsapp import (
    ConsentError,
    OTPError,
    OTP_PURPOSE_PHONE_VERIFICATION,
    OTP_PURPOSE_REGISTRATION,
    WhatsAppError,
    check_and_record_webhook_replay,
    check_otp_rate_limit,
    ensure_default_templates,
    get_active_consent,
    get_template,
    issue_otp,
    normalize_phone,
    process_meta_webhook_payload,
    record_consent,
    revoke_consent,
    send_template_message,
    validate_meta_webhook_timestamp,
    verify_meta_challenge,
    verify_meta_webhook_signature,
    verify_otp,
)

router = APIRouter(prefix="/notifications", tags=["Notifications & WhatsApp Assistant"])


class DispatchNotificationRequest(BaseModel):
    recipient_phone: str
    template_name: str
    vendor_id: Optional[str] = None
    parameters: dict = Field(default_factory=dict)


class WhatsAppWebhookEvent(BaseModel):
    event_type: str  # message_delivered, message_read, opt_out, quote_response
    from_phone: str
    text: Optional[str] = None


class ConsentRequest(BaseModel):
    phone: Optional[str] = None
    vendor_id: Optional[str] = None
    consent_text_version: Optional[str] = "2026-12"
    source: Optional[str] = "vendor_portal"


class OTPRequest(BaseModel):
    phone: str
    purpose: Optional[str] = OTP_PURPOSE_PHONE_VERIFICATION


class OTPVerifyRequest(BaseModel):
    phone: str
    code: str
    purpose: Optional[str] = OTP_PURPOSE_PHONE_VERIFICATION


def _client_ip(request: Optional[Request]) -> Optional[str]:
    if request is None:
        return None
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()[:64]
    if request.client:
        return request.client.host[:64]
    return None


def _resolve_vendor_for_user(db: Session, user) -> Optional[Vendor]:
    if user is None:
        return None
    if getattr(user, "role", None) == "vendor_admin":
        vendor = (
            db.query(Vendor)
            .filter(Vendor.claimed_by_user_id == user.id)
            .first()
        )
        if vendor:
            return vendor
        if getattr(user, "org_id", None):
            return db.query(Vendor).filter(Vendor.org_id == user.org_id).first()
    return None


def _serialize_consent(row: Optional[WhatsAppConsent]) -> Optional[Dict[str, Any]]:
    if row is None:
        return None
    return {
        "id": row.id,
        "vendor_id": row.vendor_id,
        "user_id": row.user_id,
        "phone": row.phone,
        "status": row.status,
        "source": row.source,
        "consent_text_version": row.consent_text_version,
        "granted_at": row.granted_at.isoformat() if row.granted_at else None,
        "revoked_at": row.revoked_at.isoformat() if row.revoked_at else None,
    }


@router.post("/dispatch")
def dispatch_notification(
    req: DispatchNotificationRequest,
    user=Depends(require_roles("buyer", "admin")),
    db: Session = Depends(get_db),
):
    """Send a template WhatsApp message through the configured provider.

    Consent is enforced for every automated message. In the default mock mode
    nothing leaves the machine; the response reports ``provider: mock``.
    """
    if req.vendor_id:
        vendor = db.query(Vendor).filter(Vendor.id == req.vendor_id).first()
        if vendor and not vendor.whatsapp_opt_in:
            raise HTTPException(
                status_code=400,
                detail=(
                    f"Vendor {vendor.name} has not opted in for automated WhatsApp "
                    "communications under DPDP Act 2023."
                ),
            )
    try:
        result = send_template_message(
            db,
            template_name=req.template_name,
            recipient=req.recipient_phone,
            parameters=req.parameters,
            vendor_id=req.vendor_id,
            require_consent=True,
            purpose="builder_dispatch",
        )
    except ConsentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except WhatsAppError as exc:
        raise HTTPException(status_code=400, detail=str(exc))

    status = "success" if result["status"] != "failed" else "failed"
    return {
        "status": status,
        "message": f"Notification processed via template: {req.template_name}",
        "notification_id": result["message_id"],
        "provider": result["provider"],
        "provider_message_id": result.get("provider_message_id"),
        "delivery_status": result["status"],
        "rendered_body": result["rendered_body"],
    }


@router.get("/whatsapp/templates")
def list_whatsapp_templates(
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    ensure_default_templates(db)
    rows = (
        db.query(WhatsAppTemplate)
        .filter(WhatsAppTemplate.is_active == True)  # noqa: E712
        .order_by(WhatsAppTemplate.category.asc(), WhatsAppTemplate.name.asc())
        .all()
    )
    return [
        {
            "id": row.id,
            "name": row.name,
            "display_name": row.display_name,
            "language": row.language,
            "category": row.category,
            "body_template": row.body_template,
            "variables": json.loads(row.variables_json or "[]"),
            "meta_template_name": row.meta_template_name,
            "status": row.status,
        }
        for row in rows
    ]


@router.get("/whatsapp/consent")
def get_whatsapp_consent(
    phone: Optional[str] = None,
    vendor_id: Optional[str] = None,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    vendor = _resolve_vendor_for_user(db, user)
    target_vendor_id = vendor_id or (vendor.id if vendor else None)
    target_phone = phone or (vendor.phone if vendor else None)
    if not target_phone:
        raise HTTPException(status_code=400, detail="A phone number or vendor_id is required.")
    if user.role not in {"admin", "platform_admin"}:
        if target_vendor_id and vendor and target_vendor_id != vendor.id:
            raise HTTPException(status_code=403, detail="Access denied")
        if phone and vendor and normalize_phone(phone) != normalize_phone(vendor.phone):
            raise HTTPException(status_code=403, detail="Access denied")
    active = get_active_consent(db, target_phone, vendor_id=target_vendor_id)
    latest = (
        db.query(WhatsAppConsent)
        .filter(WhatsAppConsent.phone == normalize_phone(target_phone))
        .order_by(WhatsAppConsent.created_at.desc())
        .first()
    )
    return {
        "phone": normalize_phone(target_phone),
        "vendor_id": target_vendor_id,
        "granted": bool(active),
        "active_consent": _serialize_consent(active),
        "latest_record": _serialize_consent(latest),
    }


@router.post("/whatsapp/consent")
def grant_whatsapp_consent(
    req: ConsentRequest,
    request: Request,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    vendor = _resolve_vendor_for_user(db, user)
    target_vendor_id = req.vendor_id or (vendor.id if vendor else None)
    target_phone = req.phone or (vendor.phone if vendor else None)
    if not target_phone:
        raise HTTPException(status_code=400, detail="A phone number is required.")
    if user.role not in {"admin", "platform_admin"}:
        if not vendor:
            raise HTTPException(status_code=403, detail="Only claimed vendor profiles can grant consent.")
        if target_vendor_id and target_vendor_id != vendor.id:
            raise HTTPException(status_code=403, detail="Access denied")
        if normalize_phone(target_phone) != normalize_phone(vendor.phone):
            raise HTTPException(status_code=403, detail="Consent can only be granted for your own registered number.")
    try:
        row = record_consent(
            db,
            target_phone,
            vendor_id=target_vendor_id,
            user_id=user.id,
            source=req.source or "vendor_portal",
            ip_address=_client_ip(request),
            user_agent=(request.headers.get("user-agent") or "")[:255] or None,
            consent_text_version=req.consent_text_version or "2026-12",
        )
    except ConsentError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    log_audit_event(
        db,
        "WHATSAPP_CONSENT_GRANTED",
        "vendor" if target_vendor_id else "phone",
        target_vendor_id or normalize_phone(target_phone),
        user=user,
        details={"source": row.source, "consent_text_version": row.consent_text_version},
    )
    return {"status": "success", "consent": _serialize_consent(row)}


@router.post("/whatsapp/consent/revoke")
def revoke_whatsapp_consent(
    req: ConsentRequest,
    user=Depends(get_current_user),
    db: Session = Depends(get_db),
):
    vendor = _resolve_vendor_for_user(db, user)
    target_vendor_id = req.vendor_id or (vendor.id if vendor else None)
    target_phone = req.phone or (vendor.phone if vendor else None)
    if not target_phone:
        raise HTTPException(status_code=400, detail="A phone number is required.")
    if user.role not in {"admin", "platform_admin"}:
        if not vendor:
            raise HTTPException(status_code=403, detail="Only claimed vendor profiles can revoke consent.")
        if target_vendor_id and target_vendor_id != vendor.id:
            raise HTTPException(status_code=403, detail="Access denied")
        if normalize_phone(target_phone) != normalize_phone(vendor.phone):
            raise HTTPException(status_code=403, detail="Access denied")
    revoke_consent(
        db,
        target_phone,
        vendor_id=target_vendor_id,
        source=req.source or "vendor_portal",
        notes="Revoked via portal",
    )
    log_audit_event(
        db,
        "WHATSAPP_CONSENT_REVOKED",
        "vendor" if target_vendor_id else "phone",
        target_vendor_id or normalize_phone(target_phone),
        user=user,
        details={"source": req.source or "vendor_portal"},
    )
    return {"status": "success", "phone": normalize_phone(target_phone), "granted": False}


@router.post("/whatsapp/otp/send")
def send_whatsapp_otp(
    req: OTPRequest,
    request: Request,
    db: Session = Depends(get_db),
):
    """Issue a hashed, expiring OTP and deliver it through the provider.

    In mock mode the code is returned as ``debug_code`` outside production so
    local development and tests can complete the flow without any paid service
    or real message.
    """
    if (req.purpose or "").startswith("vendor_verify:"):
        raise HTTPException(status_code=403, detail="Use the authenticated supplier verification route.")
    purpose = req.purpose or OTP_PURPOSE_PHONE_VERIFICATION
    if purpose not in {OTP_PURPOSE_PHONE_VERIFICATION, OTP_PURPOSE_REGISTRATION}:
        raise HTTPException(status_code=400, detail="Unsupported verification purpose.")
    phone = normalize_phone(req.phone)
    if not phone:
        raise HTTPException(status_code=400, detail="Enter a valid mobile number.")
    if not check_otp_rate_limit(phone):
        raise HTTPException(status_code=429, detail="Too many verification code requests. Try again later.")
    try:
        payload = issue_otp(
            db,
            phone,
            purpose=purpose,
            requested_ip=_client_ip(request),
        )
    except OTPError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    except WhatsAppError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if payload.get("delivery_status") == "failed":
        raise HTTPException(status_code=503, detail="Could not deliver the verification code. Try again later.")
    return {"status": "success", **payload}


@router.post("/whatsapp/otp/verify")
def verify_whatsapp_otp(
    req: OTPVerifyRequest,
    db: Session = Depends(get_db),
):
    if (req.purpose or "").startswith("vendor_verify:"):
        raise HTTPException(status_code=403, detail="Use the authenticated supplier verification route.")
    purpose = req.purpose or OTP_PURPOSE_PHONE_VERIFICATION
    if purpose not in {OTP_PURPOSE_PHONE_VERIFICATION, OTP_PURPOSE_REGISTRATION}:
        raise HTTPException(status_code=400, detail="Unsupported verification purpose.")
    try:
        row = verify_otp(
            db,
            req.phone,
            req.code,
            purpose=purpose,
        )
    except OTPError as exc:
        detail: Dict[str, Any] = {"message": str(exc)}
        if exc.remaining_attempts is not None:
            detail["remaining_attempts"] = exc.remaining_attempts
        raise HTTPException(status_code=400, detail=detail)
    proof = create_otp_proof(row.id, row.phone, row.purpose)
    return {
        "status": "success",
        "verified": True,
        "phone": row.phone,
        "purpose": row.purpose,
        "otp_proof": proof,
        "registration_token": proof,
    }


@router.get("/whatsapp/messages")
def list_whatsapp_messages(
    limit: int = Query(50, ge=1, le=200),
    status: Optional[str] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    query = db.query(WhatsAppMessage)
    if status:
        query = query.filter(WhatsAppMessage.status == status)
    rows = query.order_by(WhatsAppMessage.created_at.desc()).limit(limit).all()
    return [
        {
            "id": row.id,
            "vendor_id": row.vendor_id,
            "template_name": row.template_name,
            "recipient": row.recipient,
            "provider": row.provider,
            "provider_message_id": row.provider_message_id,
            "status": row.status,
            "error_message": row.error_message,
            "sent_at": row.sent_at.isoformat() if row.sent_at else None,
            "delivered_at": row.delivered_at.isoformat() if row.delivered_at else None,
            "read_at": row.read_at.isoformat() if row.read_at else None,
            "created_at": row.created_at.isoformat(),
        }
        for row in rows
    ]


@router.get("/whatsapp/webhook")
def verify_whatsapp_webhook(
    hub_mode: Optional[str] = Query(None, alias="hub.mode"),
    hub_verify_token: Optional[str] = Query(None, alias="hub.verify_token"),
    hub_challenge: Optional[str] = Query(None, alias="hub.challenge"),
):
    challenge = verify_meta_challenge(hub_mode, hub_verify_token, hub_challenge)
    if challenge is None:
        raise HTTPException(status_code=403, detail="Webhook verification failed")
    from fastapi.responses import PlainTextResponse

    return PlainTextResponse(challenge)


@router.post("/whatsapp/webhook")
async def handle_whatsapp_webhook(request: Request, db: Session = Depends(get_db)):
    """Handle Meta Cloud API callbacks and the legacy internal event shape.

    Meta delivery receipts update ``whatsapp_messages``; inbound STOP messages
    revoke consent. When ``WHATSAPP_APP_SECRET`` is configured the
    ``X-Hub-Signature-256`` header is mandatory.
    """
    raw_body = await request.body()
    signature = request.headers.get("x-hub-signature-256")
    if not verify_meta_webhook_signature(raw_body, signature):
        raise HTTPException(status_code=401, detail="Invalid WhatsApp webhook signature")
    import hashlib
    replay_key = f"{signature}:{hashlib.sha256(raw_body).hexdigest()}"
    if not check_and_record_webhook_replay(replay_key):
        raise HTTPException(status_code=409, detail="Replayed WhatsApp webhook delivery")

    try:
        payload = json.loads(raw_body.decode("utf-8")) if raw_body else {}
    except (ValueError, UnicodeDecodeError):
        raise HTTPException(status_code=400, detail="Invalid JSON payload")

    # Legacy internal event shape used by local tooling and earlier Batch 8 tests.
    if isinstance(payload, dict) and "event_type" in payload:
        event_type = str(payload.get("event_type") or "")
        from_phone = normalize_phone(payload.get("from_phone"))
        text = payload.get("text")
        if event_type == "opt_out" or (text and str(text).strip().upper() == "STOP"):
            vendor = db.query(Vendor).filter(Vendor.phone.contains(from_phone[-10:])).first()
            if vendor:
                vendor.whatsapp_opt_in = False
            revoke_consent(db, from_phone, source="whatsapp_opt_out", notes="STOP")
            if vendor:
                log_audit_event(
                    db,
                    "VENDOR_WHATSAPP_OPT_OUT",
                    "vendor",
                    vendor.id,
                    details={"phone": from_phone},
                )
                return {"status": "success", "message": f"Vendor {vendor.id} opted out successfully"}
            return {"status": "success", "message": "Opt-out recorded"}
        if event_type in {"message_delivered", "message_read"}:
            provider_id = payload.get("provider_message_id") or payload.get("message_id")
            if provider_id:
                row = (
                    db.query(WhatsAppMessage)
                    .filter(WhatsAppMessage.provider_message_id == provider_id)
                    .first()
                )
                if row:
                    row.status = "delivered" if event_type == "message_delivered" else "read"
                    db.commit()
        return {"status": "received", "event": event_type}

    if not isinstance(payload, dict) or "entry" not in payload:
        raise HTTPException(status_code=400, detail="Unsupported WhatsApp webhook payload")
    if not validate_meta_webhook_timestamp(payload):
        raise HTTPException(status_code=400, detail="Stale or invalid WhatsApp webhook timestamp")
    handled = process_meta_webhook_payload(db, payload)
    return {"status": "success", "handled": handled}


@router.get("/logs")
def list_notification_logs(
    limit: int = Query(50, ge=1, le=100),
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    logs = db.query(NotificationLog).order_by(NotificationLog.created_at.desc()).limit(limit).all()
    return [
        {
            "id": l.id,
            "channel": l.channel,
            "recipient": l.recipient,
            "template_name": l.template_name,
            "status": l.status,
            "created_at": l.created_at.isoformat(),
        }
        for l in logs
    ]
