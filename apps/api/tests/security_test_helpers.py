"""Shared helpers for isolated FastAPI tests (never touches production DB)."""
from datetime import datetime, timedelta, timezone
import hashlib
import hmac
import os
import uuid


def _fresh_registration_otp_proof(phone: str) -> str:
    """Create a verified single-use OTP row + proof for setup-only test registrations."""
    from apps.api.src.core import security as sec
    from apps.api.src.core import whatsapp as wa
    from packages.db.models import WhatsAppOTP
    try:
        from apps.api.tests.conftest import TEST_SESSION as SessionLocal
    except Exception:
        from packages.db.session import SessionLocal

    normalized = wa.normalize_phone(phone)
    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc)
        otp = WhatsAppOTP(
            phone=normalized,
            purpose="registration",
            code_hash=wa.hash_otp(normalized, "000000"),
            delivery_status="verified",
            consumed_at=now,
            expires_at=now + timedelta(minutes=10),
        )
        db.add(otp)
        db.commit()
        return sec.create_otp_proof(otp.id, normalized, "registration")
    finally:
        db.close()


def registration_payload(payload: dict) -> dict:
    """Return a copy of a registration payload with a verified phone OTP proof."""
    data = dict(payload)
    if data.get("role") == "admin" or data.get("org_type") == "admin":
        return data
    phone = str(data.get("phone") or "").strip()
    if not phone:
        phone = f"98427{uuid.uuid4().int % 100000:05d}"
        data["phone"] = phone
    data["otp_proof"] = _fresh_registration_otp_proof(phone)
    return data


def whatsapp_webhook_headers(raw_body: bytes, app_secret: str | None = None) -> dict:
    """Build a valid Meta signature header for test webhook deliveries."""
    secret = app_secret or os.environ["WHATSAPP_APP_SECRET"]
    signature = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return {"X-Hub-Signature-256": signature, "Content-Type": "application/json"}
