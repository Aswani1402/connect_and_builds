"""Official WhatsApp Cloud API foundation.

This module provides the provider abstraction, consent ledger, OTP lifecycle and
template registry used by Connect and Build notifications.

Safety contract (Task 12C Batch 8):
- The default provider is ``mock``. No network call is ever made unless
  ``WHATSAPP_PROVIDER=meta`` *and* both ``WHATSAPP_ACCESS_TOKEN`` and
  ``WHATSAPP_PHONE_NUMBER_ID`` are configured.
- Automated template messages require an explicit consent record (or the
  legacy ``vendors.whatsapp_opt_in`` flag for already-claimed profiles).
- OTP messages are user-initiated authentication traffic and are allowed
  without marketing consent, but are still logged and rate-limited upstream.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import secrets
import time
import urllib.error
import urllib.request
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional, Sequence

from sqlalchemy.orm import Session

from packages.db.models import (
    NotificationLog,
    Vendor,
    WhatsAppConsent,
    WhatsAppMessage,
    WhatsAppOTP,
    WhatsAppTemplate,
)

DEFAULT_LANGUAGE = "en"
DEFAULT_CONSENT_VERSION = "2026-12"
OTP_PURPOSE_PHONE_VERIFICATION = "phone_verification"
OTP_PURPOSE_REGISTRATION = "registration"
DEFAULT_META_OTP_TEMPLATE = "connect_and_build_phone_otp"
OTP_TTL_MINUTES = 10
OTP_MAX_ATTEMPTS = 5
OTP_RATE_WINDOW_SECONDS = 900
OTP_RATE_MAX_SENDS = 5
OTP_RESEND_COOLDOWN_SECONDS = 5


def _is_production_env() -> bool:
    raw = (
        os.getenv("ENVIRONMENT")
        or os.getenv("VERCEL_ENV")
        or os.getenv("VERCEL_TARGET_ENV")
        or ""
    ).strip().lower()
    return bool(os.getenv("VERCEL") or os.getenv("VERCEL_ENV") or os.getenv("VERCEL_TARGET_ENV")) or raw in {"production", "prod", "preview"}

# Templates are seeded lazily so the schema stays usable in tests that never
# touch notifications. ``meta_template_name`` is what must be approved in Meta
# Business Manager before live sending is enabled.
DEFAULT_TEMPLATES: List[Dict[str, Any]] = [
    {
        "name": "otp_verification",
        "display_name": "Phone Verification OTP",
        "category": "authentication",
        "body_template": "Your Connect and Build verification code is {{code}}. It expires in {{minutes}} minutes. Do not share this code.",
        "variables_json": '["code", "minutes"]',
        "meta_template_name": DEFAULT_META_OTP_TEMPLATE,
    },
    {
        "name": "vendor_rfq_invite",
        "display_name": "Vendor RFQ Invitation",
        "category": "utility",
        "body_template": "Namaste {{vendor_name}}, {{builder_name}} invited you to quote for {{rfq_title}}. Submit your quote here: {{quote_link}}",
        "variables_json": '["vendor_name", "builder_name", "rfq_title", "quote_link"]',
        "meta_template_name": "nanjil_vendor_rfq_invite",
    },
    {
        "name": "vendor_quote_received",
        "display_name": "Quote Received Confirmation",
        "category": "utility",
        "body_template": "Your quote {{quote_number}} for {{rfq_title}} has been received by {{builder_name}}. You will be notified when comparison is ready.",
        "variables_json": '["quote_number", "rfq_title", "builder_name"]',
        "meta_template_name": "nanjil_vendor_quote_received",
    },
    {
        "name": "rfq_comparison_ready",
        "display_name": "RFQ Comparison Ready",
        "category": "utility",
        "body_template": "Comparison for {{rfq_title}} is ready. {{quotes_count}} quotes were received. Review the comparison in your Connect and Build portal.",
        "variables_json": '["rfq_title", "quotes_count"]',
        "meta_template_name": "nanjil_rfq_comparison_ready",
    },
    {
        "name": "purchase_order_issued",
        "display_name": "Purchase Order Issued",
        "category": "utility",
        "body_template": "Purchase order {{po_number}} has been issued for {{rfq_title}}. Please acknowledge it in your Connect and Build portal.",
        "variables_json": '["po_number", "rfq_title"]',
        "meta_template_name": "nanjil_purchase_order_issued",
    },
    {
        "name": "purchase_order_status_updated",
        "display_name": "Purchase Order Status Updated",
        "category": "utility",
        "body_template": "Purchase order {{po_number}} is now {{status}}. Open your Connect and Build portal for details.",
        "variables_json": '["po_number", "status"]',
        "meta_template_name": "nanjil_purchase_order_status",
    },
]


class WhatsAppError(Exception):
    """Base error for WhatsApp foundation operations."""


class ConsentError(WhatsAppError):
    """Raised when an automated message would violate the consent contract."""


class OTPError(WhatsAppError):
    """Raised when an OTP cannot be issued or verified."""

    def __init__(self, message: str, remaining_attempts: Optional[int] = None):
        super().__init__(message)
        self.remaining_attempts = remaining_attempts


@dataclass
class ProviderResult:
    provider: str
    status: str
    message_id: Optional[str] = None
    raw: Dict[str, Any] = field(default_factory=dict)
    error: Optional[str] = None

    @property
    def ok(self) -> bool:
        return self.status in {"sent", "mock_sent", "accepted", "queued"}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def normalize_phone(raw: Optional[str]) -> str:
    """Normalize Indian mobile numbers to E.164 (+91XXXXXXXXXX).

    Non-Indian numbers are preserved with a leading ``+`` when they look like
    international E.164, otherwise digits are returned unchanged.
    """
    if raw is None:
        return ""
    digits = re.sub(r"\D", "", str(raw))
    if not digits:
        return ""
    if digits.startswith("00"):
        digits = digits[2:]
    if len(digits) == 10 and digits[0] in "6789":
        return f"+91{digits}"
    if len(digits) == 11 and digits.startswith("0") and digits[1] in "6789":
        return f"+91{digits[1:]}"
    if len(digits) == 12 and digits.startswith("91"):
        return f"+{digits}"
    if str(raw).strip().startswith("+"):
        return f"+{digits}"
    return digits


# ---------------------------------------------------------------------------
# Provider abstraction
# ---------------------------------------------------------------------------

class WhatsAppProvider:
    name = "base"
    configured = False

    def send_template(
        self,
        to: str,
        template: WhatsAppTemplate,
        parameters: Sequence[str],
        *,
        meta_template_name: Optional[str] = None,
    ) -> ProviderResult:
        raise NotImplementedError


class MockWhatsAppProvider(WhatsAppProvider):
    """Deterministic, network-free provider used for development and tests."""

    name = "mock"
    configured = True

    def send_template(
        self,
        to: str,
        template: WhatsAppTemplate,
        parameters: Sequence[str],
        *,
        meta_template_name: Optional[str] = None,
    ) -> ProviderResult:
        if _is_production_env():
            return ProviderResult(provider="mock", status="failed", error="WhatsApp provider is not configured.")
        return ProviderResult(
            provider="mock",
            status="mock_sent",
            message_id=f"wamid.mock.{secrets.token_hex(10)}",
            raw={
                "mock": True,
                "template": template.name,
            },
        )


class MetaWhatsAppProvider(WhatsAppProvider):
    """Official Meta WhatsApp Cloud API (Graph) provider."""

    name = "meta"
    configured = True

    def __init__(self, access_token: str, phone_number_id: str, api_version: str = "v21.0"):
        self.access_token = access_token
        self.phone_number_id = phone_number_id
        self.api_version = api_version

    def send_template(
        self,
        to: str,
        template: WhatsAppTemplate,
        parameters: Sequence[str],
        *,
        meta_template_name: Optional[str] = None,
    ) -> ProviderResult:
        authentication = template.name == "otp_verification"
        template_name = (os.getenv("WHATSAPP_OTP_TEMPLATE_NAME") or DEFAULT_META_OTP_TEMPLATE).strip() if authentication else (meta_template_name or template.meta_template_name or template.name)
        code = str(parameters[0]) if parameters else ""
        components: List[Dict[str, Any]] = []
        if authentication:
            if not re.fullmatch(r"\+91[6-9][0-9]{9}", to) or not re.fullmatch(r"[0-9]{6}", code) or not re.fullmatch(r"[a-z0-9_]+", template_name):
                return ProviderResult(provider="meta", status="failed", error="Invalid WhatsApp authentication template or verification request.")
            components = [
                {"type": "body", "parameters": [{"type": "text", "text": code}]},
                {"type": "button", "sub_type": "url", "index": "0", "parameters": [{"type": "text", "text": code}]},
            ]
        elif parameters:
            components.append(
                {
                    "type": "body",
                    "parameters": [
                        {"type": "text", "text": str(p)} for p in parameters
                    ],
                }
            )
        payload = {
            "messaging_product": "whatsapp",
            "to": to.lstrip("+"),
            "type": "template",
            "template": {
                "name": template_name,
                "language": {"code": template.language or DEFAULT_LANGUAGE},
            },
        }
        if components:
            payload["template"]["components"] = components

        url = (
            f"https://graph.facebook.com/{self.api_version}/"
            f"{self.phone_number_id}/messages"
        )
        body = json.dumps(payload).encode("utf-8")
        req = urllib.request.Request(
            url,
            data=body,
            method="POST",
            headers={
                "Authorization": f"Bearer {self.access_token}",
                "Content-Type": "application/json",
            },
        )
        timeout = float(os.getenv("WHATSAPP_TIMEOUT_SECONDS", "10"))
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                raw_body = resp.read().decode("utf-8", errors="replace")
                raw = json.loads(raw_body) if raw_body else {}
                message_id = None
                messages = raw.get("messages") if isinstance(raw, dict) else None
                if isinstance(messages, list) and messages:
                    message_id = messages[0].get("id")
                if not isinstance(message_id, str) or not message_id.strip() or message_id.startswith("wamid.mock."):
                    return ProviderResult(provider="meta", status="failed", error="Meta did not acknowledge the message.")
                return ProviderResult(provider="meta", status="sent", message_id=message_id)
        except urllib.error.HTTPError as exc:
            return ProviderResult(
                provider="meta",
                status="failed",
                raw={"http_status": exc.code},
                error=f"Meta Graph HTTP {exc.code}",
            )
        except Exception:  # network dependent
            return ProviderResult(
                provider="meta",
                status="failed",
                raw={},
                error="Could not reach WhatsApp provider.",
            )


def get_whatsapp_provider() -> WhatsAppProvider:
    provider = (os.getenv("WHATSAPP_PROVIDER") or "mock").strip().lower()
    if provider == "meta":
        token = (os.getenv("WHATSAPP_ACCESS_TOKEN") or "").strip()
        phone_id = (os.getenv("WHATSAPP_PHONE_NUMBER_ID") or "").strip()
        if token and phone_id:
            return MetaWhatsAppProvider(
                access_token=token,
                phone_number_id=phone_id,
                api_version=(os.getenv("WHATSAPP_API_VERSION") or "v21.0").strip(),
            )
    return MockWhatsAppProvider()


def is_mock_provider() -> bool:
    return get_whatsapp_provider().name == "mock"


# ---------------------------------------------------------------------------
# Template registry
# ---------------------------------------------------------------------------

def ensure_default_templates(db: Session) -> None:
    existing = {row.name for row in db.query(WhatsAppTemplate).all()}
    added = False
    for spec in DEFAULT_TEMPLATES:
        if spec["name"] in existing:
            continue
        db.add(WhatsAppTemplate(**spec))
        added = True
    if added:
        db.commit()


def get_template(db: Session, name: str) -> Optional[WhatsAppTemplate]:
    return db.query(WhatsAppTemplate).filter(WhatsAppTemplate.name == name).first()


def render_template(
    body_template: str,
    parameters: Any,
) -> str:
    """Render ``{{name}}`` and ``{{1}}`` placeholders from a dict or sequence."""
    rendered = body_template
    if parameters is None:
        return rendered
    if isinstance(parameters, dict):
        for key, value in parameters.items():
            rendered = rendered.replace("{{" + str(key) + "}}", str(value))
            rendered = rendered.replace("{{ " + str(key) + " }}", str(value))
        return rendered
    if isinstance(parameters, (list, tuple)):
        for idx, value in enumerate(parameters, start=1):
            rendered = rendered.replace("{{" + str(idx) + "}}", str(value))
        return rendered
    return rendered


# ---------------------------------------------------------------------------
# Consent ledger
# ---------------------------------------------------------------------------

def _revoke_active_consents(db: Session, phone: str, when: datetime) -> None:
    for row in (
        db.query(WhatsAppConsent)
        .filter(WhatsAppConsent.phone == phone, WhatsAppConsent.status == "granted")
        .all()
    ):
        row.status = "revoked"
        row.revoked_at = when


def record_consent(
    db: Session,
    phone: str,
    *,
    vendor_id: Optional[str] = None,
    user_id: Optional[str] = None,
    source: str = "vendor_portal",
    ip_address: Optional[str] = None,
    user_agent: Optional[str] = None,
    consent_text_version: str = DEFAULT_CONSENT_VERSION,
    notes: Optional[str] = None,
) -> WhatsAppConsent:
    normalized = normalize_phone(phone)
    if not normalized:
        raise ConsentError("A valid phone number is required to record consent.")
    now = _now()
    previous = (
        db.query(WhatsAppConsent)
        .filter(WhatsAppConsent.phone == normalized)
        .order_by(WhatsAppConsent.created_at.desc())
        .first()
    )
    if previous and previous.status == "granted" and (previous.vendor_id == vendor_id):
        previous.source = source
        previous.consent_text_version = consent_text_version
        previous.ip_address = ip_address
        previous.user_agent = user_agent
        previous.notes = notes
        previous.granted_at = previous.granted_at or now
        db.commit()
        return previous
    _revoke_active_consents(db, normalized, now)
    row = WhatsAppConsent(
        vendor_id=vendor_id,
        user_id=user_id,
        phone=normalized,
        status="granted",
        source=source,
        consent_text_version=consent_text_version,
        ip_address=ip_address,
        user_agent=user_agent,
        granted_at=now,
        notes=notes,
    )
    db.add(row)
    if vendor_id:
        vendor = db.query(Vendor).filter(Vendor.id == vendor_id).first()
        if vendor:
            vendor.whatsapp_opt_in = True
    db.commit()
    return row


def revoke_consent(
    db: Session,
    phone: str,
    *,
    vendor_id: Optional[str] = None,
    source: str = "vendor_portal",
    notes: Optional[str] = None,
) -> bool:
    normalized = normalize_phone(phone)
    if not normalized:
        return False
    now = _now()
    rows = (
        db.query(WhatsAppConsent)
        .filter(WhatsAppConsent.phone == normalized, WhatsAppConsent.status == "granted")
        .all()
    )
    for row in rows:
        row.status = "revoked"
        row.revoked_at = now
        row.notes = notes or row.notes
    if vendor_id:
        vendor = db.query(Vendor).filter(Vendor.id == vendor_id).first()
        if vendor:
            vendor.whatsapp_opt_in = False
    else:
        vendor = db.query(Vendor).filter(Vendor.phone.contains(normalized[-10:])).first()
        if vendor:
            vendor.whatsapp_opt_in = False
    if rows:
        # Keep a revoked tombstone row for the audit trail even if no granted
        # row existed for this source.
        db.add(
            WhatsAppConsent(
                vendor_id=vendor_id,
                phone=normalized,
                status="revoked",
                source=source,
                consent_text_version=DEFAULT_CONSENT_VERSION,
                revoked_at=now,
                notes=notes,
            )
        )
        db.commit()
        return True
    db.commit()
    return bool(vendor_id or rows)


def get_active_consent(
    db: Session,
    phone: str,
    *,
    vendor_id: Optional[str] = None,
) -> Optional[WhatsAppConsent]:
    normalized = normalize_phone(phone)
    if not normalized:
        return None
    query = db.query(WhatsAppConsent).filter(
        WhatsAppConsent.phone == normalized,
        WhatsAppConsent.status == "granted",
    )
    if vendor_id:
        query = query.filter(WhatsAppConsent.vendor_id == vendor_id)
    return query.order_by(WhatsAppConsent.created_at.desc()).first()


def has_consent(
    db: Session,
    phone: str,
    *,
    vendor_id: Optional[str] = None,
) -> bool:
    if get_active_consent(db, phone, vendor_id=vendor_id):
        return True
    if vendor_id:
        vendor = db.query(Vendor).filter(Vendor.id == vendor_id).first()
        if vendor and vendor.whatsapp_opt_in:
            return True
    return False


# ---------------------------------------------------------------------------
# OTP lifecycle
# ---------------------------------------------------------------------------

def _otp_pepper() -> str:
    raw = (os.getenv("WHATSAPP_OTP_PEPPER") or "").strip()
    if raw:
        return raw
    return (os.getenv("JWT_SECRET_KEY") or os.getenv("SECRET_KEY") or "nanjil-otp-dev-pepper")


def hash_otp(phone: str, code: str) -> str:
    payload = f"{normalize_phone(phone)}:{code}".encode("utf-8")
    return hmac.new(_otp_pepper().encode("utf-8"), payload, hashlib.sha256).hexdigest()


def issue_otp(
    db: Session,
    phone: str,
    *,
    purpose: str = OTP_PURPOSE_PHONE_VERIFICATION,
    requested_ip: Optional[str] = None,
    ttl_minutes: int = OTP_TTL_MINUTES,
    max_attempts: int = OTP_MAX_ATTEMPTS,
) -> Dict[str, Any]:
    normalized = normalize_phone(phone)
    if not re.fullmatch(r"\+91[6-9][0-9]{9}", normalized):
        raise OTPError("Enter a valid Indian mobile number.")
    if _is_production_env() and get_whatsapp_provider().name == "mock":
        raise OTPError("Verification service is not configured.")
    ensure_default_templates(db)
    now = _now()
    recent = (
        db.query(WhatsAppOTP)
        .filter(
            WhatsAppOTP.phone == normalized,
            WhatsAppOTP.purpose == purpose,
            WhatsAppOTP.created_at >= now - timedelta(seconds=OTP_RATE_WINDOW_SECONDS),
        )
        .all()
    )
    if len(recent) >= OTP_RATE_MAX_SENDS:
        raise OTPError("Too many verification code requests. Please try again later.")
    latest = (
        db.query(WhatsAppOTP)
        .filter(WhatsAppOTP.phone == normalized, WhatsAppOTP.purpose == purpose)
        .order_by(WhatsAppOTP.created_at.desc())
        .first()
    )
    if latest is not None:
        latest_created = latest.created_at
        if latest_created.tzinfo is None:
            latest_created = latest_created.replace(tzinfo=timezone.utc)
        if (now - latest_created).total_seconds() < OTP_RESEND_COOLDOWN_SECONDS:
            raise OTPError("Please wait before requesting another verification code.")
    for row in (
        db.query(WhatsAppOTP)
        .filter(
            WhatsAppOTP.phone == normalized,
            WhatsAppOTP.purpose == purpose,
            WhatsAppOTP.consumed_at.is_(None),
        )
        .all()
    ):
        row.consumed_at = now
    code = f"{secrets.randbelow(900000) + 100000:06d}"
    otp = WhatsAppOTP(
        phone=normalized,
        purpose=purpose,
        code_hash=hash_otp(normalized, code),
        max_attempts=max_attempts,
        expires_at=now + timedelta(minutes=max(1, ttl_minutes)),
        delivery_status="queued",
        requested_ip=requested_ip,
    )
    db.add(otp)
    db.flush()

    template = get_template(db, "otp_verification")
    if template is None:  # defensive: seeding should have created it
        raise OTPError("OTP template is not configured.")
    parameters = {"code": code, "minutes": max(1, ttl_minutes)}
    stored_parameters = {"code": "[redacted]", "minutes": max(1, ttl_minutes)}
    stored_rendered = render_template(template.body_template, stored_parameters)
    provider = get_whatsapp_provider()
    result = provider.send_template(
        normalized, template, [code, str(max(1, ttl_minutes))]
    )
    otp.provider_message_id = result.message_id
    otp.delivery_status = result.status
    if result.status == "failed":
        otp.consumed_at = now
    db.add(
        WhatsAppMessage(
            template_name=template.name,
            recipient=normalized,
            parameters_json=json.dumps(stored_parameters),
            rendered_body=stored_rendered,
            provider=result.provider,
            provider_message_id=result.message_id,
            status=result.status,
            error_message=result.error,
            sent_at=now if result.ok else None,
        )
    )
    db.add(
        NotificationLog(
            channel="whatsapp",
            recipient=normalized,
            template_name=template.name,
            status=result.status,
            payload=json.dumps({"purpose": purpose, "provider": result.provider}),
        )
    )
    db.commit()
    payload: Dict[str, Any] = {
        "otp_id": otp.id,
        "phone": normalized,
        "purpose": purpose,
        "expires_at": otp.expires_at.isoformat(),
        "provider": result.provider,
        "delivery_status": result.status,
        "message_id": result.message_id,
        "max_attempts": max_attempts,
    }
    # Debug codes are only exposed outside production. Production must use a
    # real configured provider (enforced above) so codes never ship in responses.
    if result.provider == "mock" and not _is_production_env():
        payload["debug_code"] = code
    if result.error:
        payload["provider_error"] = result.error
    return payload


def verify_otp(
    db: Session,
    phone: str,
    code: str,
    *,
    purpose: str = OTP_PURPOSE_PHONE_VERIFICATION,
) -> WhatsAppOTP:
    normalized = normalize_phone(phone)
    candidate = (code or "").strip()
    if not re.fullmatch(r"\+91[6-9][0-9]{9}", normalized) or not re.fullmatch(r"[0-9]{6}", candidate):
        raise OTPError("Enter the 6-digit verification code and a valid Indian mobile number.")
    row = (
        db.query(WhatsAppOTP)
        .filter(
            WhatsAppOTP.phone == normalized,
            WhatsAppOTP.purpose == purpose,
            WhatsAppOTP.consumed_at.is_(None),
        )
        .order_by(WhatsAppOTP.created_at.desc())
        .first()
    )
    if row is None:
        raise OTPError("No active verification code. Please request a new one.")
    if not row.provider_message_id or row.delivery_status not in {"sent", "delivered", "read", "mock_sent"} or (_is_production_env() and row.provider_message_id.startswith("wamid.mock.")):
        raise OTPError("Verification code was not delivered. Please request a new one.")
    now = _now()
    expires_at = row.expires_at
    if expires_at.tzinfo is None:
        expires_at = expires_at.replace(tzinfo=timezone.utc)
    if expires_at <= now:
        row.consumed_at = now
        db.commit()
        raise OTPError("Verification code expired. Please request a new one.")
    if row.attempts >= row.max_attempts:
        raise OTPError("Too many incorrect attempts. Please request a new code.", 0)
    if not hmac.compare_digest(row.code_hash, hash_otp(normalized, candidate)):
        row.attempts += 1
        db.commit()
        remaining = max(0, row.max_attempts - row.attempts)
        raise OTPError("Incorrect verification code.", remaining)
    row.consumed_at = now
    row.delivery_status = "verified"
    db.commit()
    return row


# ---------------------------------------------------------------------------
# Template sending with consent enforcement
# ---------------------------------------------------------------------------

def send_template_message(
    db: Session,
    *,
    template_name: str,
    recipient: str,
    parameters: Any = None,
    vendor_id: Optional[str] = None,
    require_consent: bool = True,
    purpose: Optional[str] = None,
) -> Dict[str, Any]:
    if template_name == "otp_verification":
        raise WhatsAppError("Use the protected verification code workflow.")
    normalized = normalize_phone(recipient)
    if not normalized:
        raise WhatsAppError("A valid recipient phone number is required.")
    ensure_default_templates(db)
    template = get_template(db, template_name)
    if template is None:
        raise WhatsAppError(f"Unknown WhatsApp template: {template_name}")
    if not template.is_active or template.status != "approved":
        raise WhatsAppError(f"WhatsApp template '{template_name}' is not approved for sending.")
    if require_consent and not has_consent(db, normalized, vendor_id=vendor_id):
        raise ConsentError(
            "Recipient has not granted explicit WhatsApp communication consent under the DPDP Act 2023."
        )
    consent = get_active_consent(db, normalized, vendor_id=vendor_id)
    values = parameters or {}
    if isinstance(values, dict):
        ordered_parameters = [
            str(values.get(key, ""))
            for key in json.loads(template.variables_json or "[]")
        ]
    elif isinstance(values, (list, tuple)):
        ordered_parameters = [str(v) for v in values]
    else:
        ordered_parameters = []
    rendered = render_template(template.body_template, values)
    provider = get_whatsapp_provider()
    result = provider.send_template(normalized, template, ordered_parameters)
    now = _now()
    message = WhatsAppMessage(
        vendor_id=vendor_id,
        consent_id=consent.id if consent else None,
        template_name=template.name,
        recipient=normalized,
        parameters_json=json.dumps(values),
        rendered_body=rendered,
        provider=result.provider,
        provider_message_id=result.message_id,
        status=result.status,
        error_message=result.error,
        sent_at=now if result.ok else None,
    )
    db.add(message)
    db.add(
        NotificationLog(
            channel="whatsapp",
            recipient=normalized,
            template_name=template.name,
            status=result.status,
            payload=json.dumps({"provider": result.provider, "purpose": purpose}),
        )
    )
    db.commit()
    return {
        "message_id": message.id,
        "provider_message_id": result.message_id,
        "provider": result.provider,
        "status": result.status,
        "rendered_body": rendered,
        "error": result.error,
    }


# ---------------------------------------------------------------------------
# Meta webhook helpers
# ---------------------------------------------------------------------------

def verify_meta_webhook_signature(
    raw_body: bytes,
    signature_header: Optional[str],
    *,
    app_secret: Optional[str] = None,
) -> bool:
    """Verify Meta's ``X-Hub-Signature-256`` over the raw request body.

    Fails closed when no app secret is configured or no signature is supplied.
    """
    secret = (app_secret or os.getenv("WHATSAPP_APP_SECRET") or "").strip()
    if not secret:
        return False
    if not signature_header or not raw_body:
        return False
    expected = "sha256=" + hmac.new(secret.encode("utf-8"), raw_body, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, str(signature_header).strip())


def verify_meta_challenge(
    mode: Optional[str],
    token: Optional[str],
    challenge: Optional[str],
) -> Optional[str]:
    expected = (os.getenv("WHATSAPP_VERIFY_TOKEN") or "").strip()
    if mode != "subscribe" or not expected or not token or not challenge:
        return None
    if hmac.compare_digest(str(token), expected):
        return challenge
    return None


_WEBHOOK_REPLAY_LOCK = __import__("threading").Lock()
_WEBHOOK_REPLAY_SEEN: Dict[str, float] = {}
WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300


def check_and_record_webhook_replay(replay_key: str, *, now_ts: Optional[float] = None) -> bool:
    """Return False when the same signed callback was already processed recently."""
    now_value = time.time() if now_ts is None else float(now_ts)
    key = (replay_key or "").strip()
    if not key:
        return False
    with _WEBHOOK_REPLAY_LOCK:
        cutoff = now_value - WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS
        for existing, seen_at in list(_WEBHOOK_REPLAY_SEEN.items()):
            if seen_at < cutoff:
                _WEBHOOK_REPLAY_SEEN.pop(existing, None)
        if key in _WEBHOOK_REPLAY_SEEN:
            return False
        _WEBHOOK_REPLAY_SEEN[key] = now_value
        return True


def validate_meta_webhook_timestamp(payload: Dict[str, Any], *, now_ts: Optional[float] = None) -> bool:
    """Validate entry timestamps when supplied by Meta (seconds since epoch)."""
    if not isinstance(payload, dict):
        return False
    now_value = time.time() if now_ts is None else float(now_ts)
    entries = payload.get("entry")
    if not isinstance(entries, list):
        return False
    for entry in entries:
        if not isinstance(entry, dict):
            return False
        raw_ts = entry.get("timestamp")
        if raw_ts is None:
            continue
        try:
            ts = float(raw_ts)
        except (TypeError, ValueError):
            return False
        if abs(now_value - ts) > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS:
            return False
    return True


def process_meta_webhook_payload(db: Session, payload: Dict[str, Any]) -> Dict[str, Any]:
    """Persist delivery receipts and honour STOP opt-outs from Meta callbacks."""
    handled = {"statuses": 0, "messages": 0, "opt_outs": 0}
    for entry in payload.get("entry", []) or []:
        for change in entry.get("changes", []) or []:
            value = (change or {}).get("value", {}) or {}
            for status in value.get("statuses", []) or []:
                provider_id = status.get("id")
                new_status = status.get("status")
                if not provider_id or not new_status:
                    continue
                row = (
                    db.query(WhatsAppMessage)
                    .filter(WhatsAppMessage.provider_message_id == provider_id)
                    .first()
                )
                if row is None:
                    continue
                row.status = new_status
                now = _now()
                if new_status == "sent":
                    row.sent_at = row.sent_at or now
                elif new_status == "delivered":
                    row.delivered_at = row.delivered_at or now
                elif new_status == "read":
                    row.read_at = row.read_at or now
                elif new_status == "failed":
                    errors = status.get("errors") or []
                    if errors:
                        row.error_message = json.dumps(errors)[:1000]
                handled["statuses"] += 1
            for message in value.get("messages", []) or []:
                handled["messages"] += 1
                sender = normalize_phone(message.get("from"))
                text = ""
                if message.get("type") == "text":
                    text = str((message.get("text") or {}).get("body") or "")
                elif message.get("type") == "button":
                    text = str((message.get("button") or {}).get("text") or "")
                if text.strip().upper() in {"STOP", "UNSUBSCRIBE", "OPT OUT", "OPTOUT"}:
                    if revoke_consent(db, sender, source="whatsapp_opt_out", notes=text.strip()):
                        handled["opt_outs"] += 1
    db.commit()
    return handled


# ---------------------------------------------------------------------------
# Lightweight rate limiting (per-process; replace with Redis when horizontally scaled)
# ---------------------------------------------------------------------------

_OTP_RATE: Dict[str, List[float]] = {}


def check_otp_rate_limit(identifier: str, *, max_requests: int = 5, window_seconds: int = 900) -> bool:
    now = time.time()
    bucket = [t for t in _OTP_RATE.get(identifier, []) if now - t < window_seconds]
    if len(bucket) >= max_requests:
        _OTP_RATE[identifier] = bucket
        return False
    bucket.append(now)
    _OTP_RATE[identifier] = bucket
    return True
