"""TASK 28E — Authentication, Authorization & Integration Security regressions.

All tests run against the disposable SQLite database created by conftest.py.
No production database, network call, real OTP/SMS, WhatsApp message or
external webhook is ever used.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import io
import json
import os
import sys
import time
import uuid
import zipfile
import zlib
from datetime import datetime, timedelta, timezone

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

import jwt
import pytest
from fastapi.testclient import TestClient

from apps.api.src.core import catalog_import as ci
from apps.api.src.core import security as sec
from apps.api.src.core import whatsapp as wa
from apps.api.src.core.ssrf import OutboundUrlError, validate_outbound_webhook_url
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import (
    _fresh_registration_otp_proof,
    registration_payload,
    whatsapp_webhook_headers,
)
from packages.db.models import (
    Integration,
    IntegrationCredential,
    Organization,
    User,
    WhatsAppMessage,
    WhatsAppOTP,
)
from packages.db.session import SessionLocal

client = TestClient(app)


def _unique_phone() -> str:
    return f"98425{uuid.uuid4().int % 100000:05d}"


def _register_builder(label: str = "Builder") -> dict:
    suffix = uuid.uuid4().hex[:8]
    phone = _unique_phone()
    resp = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"t28e_{suffix}@example.com",
            "password": "SecurePass@2026",
            "full_name": f"{label} Owner",
            "phone": phone,
            "org_name": f"{label} Org {suffix}",
            "org_type": "builder",
        }),
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


# ---------------------------------------------------------------------------
# 2. OTP & registration
# ---------------------------------------------------------------------------

def test_otp_required_before_registration_and_proof_single_use():
    phone = _unique_phone()
    base = {
        "email": f"otp_gate_{uuid.uuid4().hex[:8]}@example.com",
        "password": "SecurePass@2026",
        "full_name": "OTP Gate User",
        "phone": phone,
        "org_name": f"OTP Gate Org {uuid.uuid4().hex[:6]}",
        "org_type": "builder",
    }
    no_proof = client.post("/api/v1/auth/register", json=base)
    assert no_proof.status_code == 400
    assert "phone verification" in no_proof.json()["detail"].lower()

    malformed = client.post("/api/v1/auth/register", json={**base, "otp_proof": "not.a.valid.proof"})
    assert malformed.status_code == 400

    proof = _fresh_registration_otp_proof(phone)
    ok = client.post("/api/v1/auth/register", json={**base, "otp_proof": proof})
    assert ok.status_code == 200, ok.text

    # Same proof cannot be replayed for another account/email
    replay = client.post(
        "/api/v1/auth/register",
        json={**base, "email": f"otp_replay_{uuid.uuid4().hex[:8]}@example.com", "otp_proof": proof},
    )
    assert replay.status_code == 400
    assert "phone verification" in replay.json()["detail"].lower()


def test_otp_send_hashes_code_and_redacts_stored_message(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "test")
    monkeypatch.delenv("WHATSAPP_PROVIDER", raising=False)
    phone = _unique_phone()
    resp = client.post("/api/v1/notifications/whatsapp/otp/send", json={"phone": phone})
    assert resp.status_code == 200, resp.text
    payload = resp.json()
    code = payload["debug_code"]
    normalized = wa.normalize_phone(phone)

    db = SessionLocal()
    try:
        otp = (
            db.query(WhatsAppOTP)
            .filter(WhatsAppOTP.phone == normalized)
            .order_by(WhatsAppOTP.created_at.desc())
            .first()
        )
        assert otp is not None
        assert otp.code_hash != code
        assert code not in otp.code_hash
        msg = (
            db.query(WhatsAppMessage)
            .filter(WhatsAppMessage.recipient == normalized)
            .order_by(WhatsAppMessage.created_at.desc())
            .first()
        )
        assert msg is not None
        assert code not in (msg.parameters_json or "")
        assert code not in (msg.rendered_body or "")
        assert "[redacted]" in (msg.parameters_json or "")
        assert "[redacted]" in (msg.rendered_body or "")
    finally:
        db.close()


def test_otp_resend_cooldown_rate_limit_expiry_and_attempt_limit(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "test")
    db = SessionLocal()
    try:
        phone = _unique_phone()
        normalized = wa.normalize_phone(phone)
        now = datetime.now(timezone.utc)

        # Persistent resend cooldown
        first = wa.issue_otp(db, phone, purpose="registration")
        assert first.get("debug_code")
        with pytest.raises(wa.OTPError, match="wait"):
            wa.issue_otp(db, phone, purpose="registration")

        # Persistent 5-per-window rate limit (backdate rows inside the window)
        phone2 = _unique_phone()
        norm2 = wa.normalize_phone(phone2)
        for idx in range(otp_rate_limit := wa.OTP_RATE_MAX_SENDS):
            db.add(WhatsAppOTP(
                phone=norm2,
                purpose="registration",
                code_hash=wa.hash_otp(norm2, f"12345{idx}"),
                expires_at=now + timedelta(minutes=10),
                created_at=now - timedelta(seconds=30 + idx),
            ))
        db.commit()
        with pytest.raises(wa.OTPError, match="Too many"):
            wa.issue_otp(db, phone2, purpose="registration")

        # Expired code rejected and marked consumed
        phone3 = _unique_phone()
        norm3 = wa.normalize_phone(phone3)
        expired = WhatsAppOTP(
            phone=norm3,
            purpose="registration",
            code_hash=wa.hash_otp(norm3, "654321"),
            expires_at=now - timedelta(seconds=5),
            max_attempts=5,
            delivery_status="mock_sent",
        )
        db.add(expired)
        db.commit()
        with pytest.raises(wa.OTPError, match="expired"):
            wa.verify_otp(db, phone3, "654321", purpose="registration")

        # Max attempts enforced
        phone4 = _unique_phone()
        norm4 = wa.normalize_phone(phone4)
        active = WhatsAppOTP(
            phone=norm4,
            purpose="registration",
            code_hash=wa.hash_otp(norm4, "111222"),
            expires_at=now + timedelta(minutes=10),
            max_attempts=2,
            delivery_status="mock_sent",
        )
        db.add(active)
        db.commit()
        with pytest.raises(wa.OTPError) as exc1:
            wa.verify_otp(db, phone4, "000000", purpose="registration")
        assert exc1.value.remaining_attempts == 1
        with pytest.raises(wa.OTPError) as exc2:
            wa.verify_otp(db, phone4, "000000", purpose="registration")
        assert exc2.value.remaining_attempts == 0
        with pytest.raises(wa.OTPError, match="Too many"):
            wa.verify_otp(db, phone4, "111222", purpose="registration")

        # Consumed code cannot be reused
        phone5 = _unique_phone()
        db.commit()
        issued = wa.issue_otp(db, phone5, purpose="registration")
        verified = wa.verify_otp(db, phone5, issued["debug_code"], purpose="registration")
        assert verified.delivery_status == "verified"
        with pytest.raises(wa.OTPError):
            wa.verify_otp(db, phone5, issued["debug_code"], purpose="registration")
    finally:
        db.close()


def test_otp_production_fails_closed_without_real_provider(monkeypatch):
    monkeypatch.setenv("ENVIRONMENT", "production")
    monkeypatch.setenv("WHATSAPP_PROVIDER", "mock")
    monkeypatch.delenv("WHATSAPP_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("WHATSAPP_PHONE_NUMBER_ID", raising=False)
    phone = _unique_phone()
    resp = client.post("/api/v1/notifications/whatsapp/otp/send", json={"phone": phone})
    assert resp.status_code == 400
    body = resp.json()
    assert "debug_code" not in body
    assert "not configured" in body["detail"].lower()

    db = SessionLocal()
    try:
        with pytest.raises(wa.OTPError, match="not configured"):
            wa.issue_otp(db, _unique_phone(), purpose="registration")
    finally:
        db.close()


def test_registration_duplicate_error_is_generic():
    suffix = uuid.uuid4().hex[:8]
    payload = {
        "email": f"dup_{suffix}@example.com",
        "password": "SecurePass@2026",
        "full_name": "Dup User",
        "org_name": f"Dup Org {suffix}",
        "org_type": "builder",
    }
    first = client.post("/api/v1/auth/register", json=registration_payload(payload))
    assert first.status_code == 200
    duplicate = client.post("/api/v1/auth/register", json=registration_payload(payload))
    assert duplicate.status_code == 400
    detail = duplicate.json()["detail"].lower()
    assert "unable to complete registration" in detail
    assert "already registered" not in detail


# ---------------------------------------------------------------------------
# 3. WhatsApp webhook security
# ---------------------------------------------------------------------------

def test_whatsapp_webhook_signature_required_and_fail_closed(monkeypatch):
    # Missing/invalid signature rejected
    raw = json.dumps({"event_type": "message_delivered", "from_phone": "9842100000"}).encode()
    unsigned = client.post("/api/v1/notifications/whatsapp/webhook", content=raw)
    assert unsigned.status_code == 401

    tampered_headers = whatsapp_webhook_headers(raw)
    tampered_headers["X-Hub-Signature-256"] = "sha256=" + "0" * 64
    assert client.post("/api/v1/notifications/whatsapp/webhook", content=raw, headers=tampered_headers).status_code == 401

    # Missing secret configuration must fail closed, not accept unsigned requests
    monkeypatch.delenv("WHATSAPP_APP_SECRET", raising=False)
    signed = whatsapp_webhook_headers(raw, app_secret="pytest_isolated_whatsapp_app_secret")
    assert client.post("/api/v1/notifications/whatsapp/webhook", content=raw, headers=signed).status_code == 401
    monkeypatch.setenv("WHATSAPP_APP_SECRET", "pytest_isolated_whatsapp_app_secret")

    # Challenge verification fails closed without a configured token
    monkeypatch.delenv("WHATSAPP_VERIFY_TOKEN", raising=False)
    challenge = client.get(
        "/api/v1/notifications/whatsapp/webhook",
        params={"hub.mode": "subscribe", "hub.verify_token": "anything", "hub.challenge": "abc"},
    )
    assert challenge.status_code == 403

    # Valid signed legacy payload is accepted, replay is rejected
    valid_body = json.dumps({
        "event_type": "message_delivered",
        "from_phone": _unique_phone(),
        "provider_message_id": "wamid.none",
    }).encode()
    headers = whatsapp_webhook_headers(valid_body)
    first = client.post("/api/v1/notifications/whatsapp/webhook", content=valid_body, headers=headers)
    assert first.status_code == 200, first.text
    replay = client.post("/api/v1/notifications/whatsapp/webhook", content=valid_body, headers=headers)
    assert replay.status_code == 409


def test_whatsapp_meta_webhook_timestamp_and_payload_validation():
    # Valid timestamp accepted
    valid_payload = json.dumps({"entry": [{"timestamp": int(time.time()), "changes": []}]}).encode()
    valid_headers = whatsapp_webhook_headers(valid_payload)
    ok = client.post("/api/v1/notifications/whatsapp/webhook", content=valid_payload, headers=valid_headers)
    assert ok.status_code == 200, ok.text

    # Stale timestamp rejected
    stale_payload = json.dumps({"entry": [{"timestamp": int(time.time()) - 1000, "changes": []}]}).encode()
    stale_headers = whatsapp_webhook_headers(stale_payload)
    stale = client.post("/api/v1/notifications/whatsapp/webhook", content=stale_payload, headers=stale_headers)
    assert stale.status_code == 400

    # Non-entry payload rejected
    bad_payload = json.dumps({"hello": "world"}).encode()
    bad = client.post(
        "/api/v1/notifications/whatsapp/webhook",
        content=bad_payload,
        headers=whatsapp_webhook_headers(bad_payload),
    )
    assert bad.status_code == 400


# ---------------------------------------------------------------------------
# 4. SSRF protection
# ---------------------------------------------------------------------------

@pytest.mark.parametrize("url", [
    "https://localhost/hook",
    "https://127.0.0.1/hook",
    "https://0.0.0.0/hook",
    "https://10.0.0.5/hook",
    "https://172.16.4.5/hook",
    "https://192.168.1.10/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook",
    "https://224.0.0.1/hook",
    "https://[::1]/hook",
    "https://[fe80::1]/hook",
    "https://[fc00::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://metadata.google.internal/hook",
    "https://user:pass@93.184.216.34/hook",
    "ftp://93.184.216.34/hook",
    "http://example.com/hook\r\nX-Injected: 1",
    "https://" + ("a" * 2100) + ".com/hook",
])
def test_ssrf_rejects_unsafe_destinations(url):
    with pytest.raises(OutboundUrlError):
        validate_outbound_webhook_url(url, resolve_dns=False)


def test_ssrf_dns_resolution_blocks_private_and_requires_https_in_production(monkeypatch):
    private_resolver = lambda host, port, type=None: [
        (2, 1, 6, "", ("10.0.0.9", 0)),
    ]
    with pytest.raises(OutboundUrlError, match="non-public"):
        validate_outbound_webhook_url(
            "https://hooks.builder.test/events",
            resolver=private_resolver,
        )

    public_resolver = lambda host, port, type=None: [
        (2, 1, 6, "", ("93.184.216.34", 0)),
    ]
    clean, addrs = validate_outbound_webhook_url(
        "https://hooks.builder.test/events",
        resolver=public_resolver,
    )
    assert clean.startswith("https://")
    assert addrs == ["93.184.216.34"]

    failing_resolver = lambda host, port, type=None: (_ for _ in ()).throw(OSError("dns down"))
    with pytest.raises(OutboundUrlError):
        validate_outbound_webhook_url("https://unresolved.builder.test/x", resolver=failing_resolver)

    monkeypatch.setenv("ENVIRONMENT", "production")
    with pytest.raises(OutboundUrlError, match="HTTPS"):
        validate_outbound_webhook_url("http://93.184.216.34/hook")
    validate_outbound_webhook_url("https://93.184.216.34/hook")


def test_webhook_configuration_rejects_malicious_urls_and_never_contacts_network(monkeypatch):
    reg = _register_builder("SSRF Config")
    headers = {"Authorization": f"Bearer {reg['access_token']}"}
    for bad in (
        "https://127.0.0.1/hook",
        "https://169.254.169.254/latest/meta-data",
        "https://localhost/hook",
        "https://10.0.0.2/hook",
        "https://[::1]/hook",
        "https://user:pass@93.184.216.34/hook",
        "ftp://93.184.216.34/hook",
    ):
        resp = client.put(
            "/api/v1/integrations/webhook",
            json={"url": bad, "subscribed_events": ["rfq.created"], "is_enabled": True},
            headers=headers,
        )
        assert resp.status_code == 422, (bad, resp.text)
        assert "public https" in resp.json()["detail"].lower()

    monkeypatch.setenv("ENVIRONMENT", "production")
    http_resp = client.put(
        "/api/v1/integrations/webhook",
        json={"url": "http://example.com/hook", "subscribed_events": ["rfq.created"], "is_enabled": True},
        headers=headers,
    )
    assert http_resp.status_code == 422


def test_ssrf_delivery_error_is_sanitized_and_preserves_retry(monkeypatch):
    from apps.api.src.core import webhooks as wh

    calls = []

    def failing_post(url, body_bytes, headers, timeout=5.0):
        calls.append(url)
        return 500, "server error"

    monkeypatch.setattr(wh, "http_post_transport", failing_post)

    reg = _register_builder("SSRF Deliver")
    db = SessionLocal()
    try:
        org = db.query(Organization).filter(Organization.id == reg["org_id"]).first()
        intg = Integration(
            org_id=org.id,
            provider="generic",
            display_name="SSRF Deliver Integration",
            is_enabled=True,
        )
        db.add(intg)
        db.flush()
        endpoint = wh.WebhookEndpoint(
            integration_id=intg.id,
            org_id=org.id,
            url="https://127.0.0.1/internal",
            signing_secret_encrypted=wh.encrypt_webhook_secret("whsec_" + "a" * 32),
            secret_prefix="whsec_aaaa",
            subscribed_events=json.dumps(["rfq.created"]),
            is_enabled=True,
        )
        db.add(endpoint)
        db.commit()

        body = b'{"event":"rfq.created"}'
        delivery = wh.WebhookDelivery(
            webhook_endpoint_id=endpoint.id,
            integration_id=intg.id,
            org_id=org.id,
            event_id=f"evt_{uuid.uuid4().hex[:12]}",
            event_type="rfq.created",
            entity_type="rfq",
            entity_id="entity_1",
            payload_json=body.decode("utf-8"),
        )
        db.add(delivery)
        db.commit()
        wh._attempt_delivery(db, delivery, endpoint)
        assert calls == []  # unsafe URL must be rejected before transport
        db.refresh(delivery)
        assert delivery.status == "retrying"
        assert "not permitted" in (delivery.last_error or "").lower()
        assert "127.0.0.1" not in (delivery.last_error or "")
        assert delivery.attempt_count == 1
        assert delivery.next_retry_at is not None
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 5. JWT & role authorization
# ---------------------------------------------------------------------------

def _make_manual_token(header: dict, payload: dict, secret: str | None = None, alg: str | None = None) -> str:
    h = base64.urlsafe_b64encode(json.dumps(header).encode()).rstrip(b"=").decode()
    p = base64.urlsafe_b64encode(json.dumps(payload).encode()).rstrip(b"=").decode()
    segment = f"{h}.{p}"
    if alg == "none":
        return f"{segment}."
    key = secret or sec.get_jwt_signing_secret()
    sig = hmac.new(key.encode(), segment.encode(), hashlib.sha256).digest()
    return f"{segment}.{base64.urlsafe_b64encode(sig).rstrip(b'=').decode()}"


def test_jwt_rejects_alg_none_wrong_alg_missing_claims_and_bad_signatures():
    login = client.post("/api/v1/auth/login", data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"})
    assert login.status_code == 200
    info = login.json()
    now = int(time.time())
    valid_claims = {
        "sub": info["user_id"],
        "role": info["role"],
        "org_id": info["org_id"],
        "tv": 0,
        "iat": now,
        "exp": now + 3600,
    }
    secret = sec.get_jwt_signing_secret()

    bad_tokens = [
        _make_manual_token({"alg": "none", "typ": "JWT"}, valid_claims, alg="none"),
        jwt.encode(valid_claims, secret, algorithm="HS512"),
        jwt.encode(valid_claims, "wrong-secret-but-long-enough-000000", algorithm="HS256"),
        jwt.encode({k: v for k, v in valid_claims.items() if k != "exp"}, secret, algorithm="HS256"),
        jwt.encode({k: v for k, v in valid_claims.items() if k != "iat"}, secret, algorithm="HS256"),
        jwt.encode({**valid_claims, "exp": now - 5}, secret, algorithm="HS256"),
        jwt.encode({**valid_claims, "iat": now + 3600}, secret, algorithm="HS256"),
        "not.a.jwt",
        "x" * (sec.MAX_TOKEN_LENGTH + 10),
        ".".join([
            base64.urlsafe_b64encode(json.dumps({"alg": "HS256", "typ": "JWT"}).encode()).rstrip(b"=").decode(),
            base64.urlsafe_b64encode(json.dumps({**valid_claims, "sub": "forged_user"}).encode()).rstrip(b"=").decode(),
            "invalid_signature_value",
        ]),
    ]
    for token in bad_tokens:
        resp = client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"})
        assert resp.status_code == 401, token[:80]

    good = jwt.encode(valid_claims, secret, algorithm="HS256")
    assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {good}"}).status_code == 200


def test_jwt_org_active_token_version_and_claim_mismatch():
    login = client.post("/api/v1/auth/login", data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"}).json()
    secret = sec.get_jwt_signing_secret()
    now = int(time.time())
    base = {
        "sub": login["user_id"],
        "role": login["role"],
        "org_id": login["org_id"],
        "tv": 0,
        "iat": now,
        "exp": now + 3600,
    }

    # Claim org/role mismatch rejected
    for mutated in (
        {**base, "org_id": "org_something_else"},
        {**base, "role": "admin"},
        {**base, "tv": 99},
    ):
        token = jwt.encode(mutated, secret, algorithm="HS256")
        assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401

    # Inactive organization rejects otherwise valid token
    db = SessionLocal()
    try:
        org = db.query(Organization).filter(Organization.id == login["org_id"]).first()
        user = db.query(User).filter(User.id == login["user_id"]).first()
        old_org_active = org.is_active
        old_tv = user.token_version
        try:
            org.is_active = False
            db.commit()
            token = jwt.encode(base, secret, algorithm="HS256")
            assert client.get("/api/v1/auth/me", headers={"Authorization": f"Bearer {token}"}).status_code == 401
        finally:
            org.is_active = old_org_active
            user.token_version = old_tv
            db.commit()
    finally:
        db.close()


def test_role_boundaries_and_role_org_compatibility():
    buyer = client.post("/api/v1/auth/login", data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"}).json()
    vendor_reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"role_vendor_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": "Role Vendor",
            "business_name": f"Role Vendor Org {uuid.uuid4().hex[:6]}",
            "org_type": "vendor",
        }),
    )
    assert vendor_reg.status_code == 200, vendor_reg.text
    vendor = vendor_reg.json()

    # Admin role cannot be minted inside a builder org
    assert sec.role_allowed_for_org("admin", "admin") is True
    assert sec.role_allowed_for_org("admin", "builder") is False
    assert sec.role_allowed_for_org("vendor_admin", "builder") is False
    assert sec.role_allowed_for_org("buyer", "vendor") is False
    assert sec.role_allowed_for_org("buyer", "builder") is True
    assert sec.role_allowed_for_org("vendor_admin", "vendor") is True

    # Buyer cannot call admin-only endpoint; vendor cannot call builder integration config
    assert client.get(
        "/api/v1/notifications/logs",
        headers={"Authorization": f"Bearer {buyer['access_token']}"},
    ).status_code == 403
    assert client.get(
        "/api/v1/integrations/config",
        headers={"Authorization": f"Bearer {vendor['access_token']}"},
    ).status_code == 403
    # Vendor cannot call buyer dispatch
    assert client.post(
        "/api/v1/notifications/dispatch",
        json={"recipient_phone": "9842100000", "template_name": "otp_verification", "parameters": {}},
        headers={"Authorization": f"Bearer {vendor['access_token']}"},
    ).status_code == 403

    # Forged token with role=admin but actual user is buyer is rejected
    forged = jwt.encode(
        {
            "sub": buyer["user_id"],
            "role": "admin",
            "org_id": buyer["org_id"],
            "tv": 0,
            "iat": int(time.time()),
            "exp": int(time.time()) + 3600,
        },
        sec.get_jwt_signing_secret(),
        algorithm="HS256",
    )
    assert client.get("/api/v1/notifications/logs", headers={"Authorization": f"Bearer {forged}"}).status_code == 401


# ---------------------------------------------------------------------------
# 6. Integration API key authorization
# ---------------------------------------------------------------------------

def test_integration_api_key_storage_scope_revocation_and_org_states():
    org_a = _register_builder("Key A")
    org_b = _register_builder("Key B")
    headers_a = {"Authorization": f"Bearer {org_a['access_token']}"}
    headers_b = {"Authorization": f"Bearer {org_b['access_token']}"}

    created = client.post("/api/v1/integrations/api-keys", json={"label": "Task28E Key"}, headers=headers_a)
    assert created.status_code == 200, created.text
    raw_key = created.json()["api_key"]
    key_id = created.json()["id"]
    key_headers = {"Authorization": f"Bearer {raw_key}"}

    db = SessionLocal()
    try:
        cred = db.query(IntegrationCredential).filter(IntegrationCredential.id == key_id).first()
        assert cred is not None
        assert cred.api_key_hash == hashlib.sha256(raw_key.encode()).hexdigest()
        assert cred.secret_key == "[bearer_hashed_only]"
        assert raw_key not in (cred.secret_key or "")
        assert raw_key not in (cred.api_key_hash or "")
    finally:
        db.close()

    config = client.get("/api/v1/integrations/config", headers=headers_a)
    assert config.status_code == 200
    cfg_text = json.dumps(config.json())
    assert raw_key not in cfg_text
    assert (cred.api_key_hash or "") not in cfg_text
    assert "secret_key" not in cfg_text

    req_payload = {
        "builder_reference": f"T28E-{uuid.uuid4().hex[:8]}",
        "project": {"code": "PRJ-T28E-001"},
        "title": "Task 28E Key Scope Check",
        "delivery_location": "Nagercoil",
        "required_by": "2026-12-30",
        "items": [{"material": "OPC 53 Grade Cement", "quantity": 10, "unit": "Bags"}],
    }
    ok = client.post(
        "/api/v1/integrations/requirements",
        json=req_payload,
        headers={**key_headers, "Idempotency-Key": f"idem-{uuid.uuid4().hex[:8]}"},
    )
    assert ok.status_code == 200, ok.text
    req_id = ok.json()["requirement_id"]
    req_code = ok.json()["nanjil_requirement_id"]

    # Second organisation's key cannot read first organisation's requirement
    created_b = client.post("/api/v1/integrations/api-keys", json={"label": "Key B"}, headers=headers_b)
    assert created_b.status_code == 200
    key_b_headers = {"Authorization": f"Bearer {created_b.json()['api_key']}"}
    cross = client.get(f"/api/v1/integrations/requirements/{req_id}", headers=key_b_headers)
    assert cross.status_code == 404
    cross_code = client.get(f"/api/v1/integrations/requirements/{req_code}", headers=key_b_headers)
    assert cross_code.status_code == 404

    # Disabled integration cannot ingest requirements
    db = SessionLocal()
    try:
        org = db.query(Organization).filter(Organization.id == org_a["org_id"]).first()
        intg = db.query(Integration).filter(Integration.org_id == org.id).first()
        intg.is_enabled = False
        db.commit()
        disabled = client.post(
            "/api/v1/integrations/requirements",
            json=req_payload,
            headers={**key_headers, "Idempotency-Key": f"idem-{uuid.uuid4().hex[:8]}"},
        )
        assert disabled.status_code == 403
        intg.is_enabled = True
        db.commit()

        # Inactive organisation cannot use credentials
        org.is_active = False
        db.commit()
        inactive = client.post(
            "/api/v1/integrations/requirements",
            json=req_payload,
            headers={**key_headers, "Idempotency-Key": f"idem-{uuid.uuid4().hex[:8]}"},
        )
        assert inactive.status_code == 403
        org.is_active = True
        db.commit()

        # Vendor org cannot use integration credentials
        old_type = org.org_type
        org.org_type = "vendor"
        db.commit()
        vendor_org = client.post(
            "/api/v1/integrations/requirements",
            json=req_payload,
            headers={**key_headers, "Idempotency-Key": f"idem-{uuid.uuid4().hex[:8]}"},
        )
        assert vendor_org.status_code == 403
        org.org_type = old_type
        db.commit()
    finally:
        db.close()

    # Revocation takes effect immediately
    revoked = client.post(f"/api/v1/integrations/api-keys/{key_id}/revoke", headers=headers_a)
    assert revoked.status_code == 200
    after_revoke = client.post(
        "/api/v1/integrations/requirements",
        json={**req_payload, "builder_reference": f"T28E-{uuid.uuid4().hex[:8]}"},
        headers={**key_headers, "Idempotency-Key": f"idem-{uuid.uuid4().hex[:8]}"},
    )
    assert after_revoke.status_code == 401
    db = SessionLocal()
    try:
        cred = db.query(IntegrationCredential).filter(IntegrationCredential.id == key_id).first()
        assert cred.is_active is False
        assert cred.revoked_at is not None
    finally:
        db.close()


# ---------------------------------------------------------------------------
# 7. Spreadsheet upload safety
# ---------------------------------------------------------------------------

def _xlsx_with_files(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        for name, content in files.items():
            zf.writestr(name, content)
    return buf.getvalue()


def _sheet_xml(rows_xml: str, extra: str = "") -> bytes:
    return (
        '<?xml version="1.0" encoding="UTF-8"?>'
        f'{extra}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
        f'<sheetData>{rows_xml}</sheetData></worksheet>'
    ).encode("utf-8")


def test_import_limits_for_csv_rows_columns_cell_length_and_malformed():
    with pytest.raises(ci.CatalogImportError) as exc:
        ci.parse_uploaded_catalog_file("rows.csv", b"product_name\n" + b"A\n" * 1002)
    assert exc.value.status_code == 422

    wide = "product_name," + ",".join(f"c{i}" for i in range(201)) + "\nX\n"
    with pytest.raises(ci.CatalogImportError) as exc:
        ci.parse_uploaded_catalog_file("wide.csv", wide.encode())
    assert exc.value.status_code == 422

    long_cell = ("product_name\n" + ("A" * 10001) + "\n").encode()
    with pytest.raises(ci.CatalogImportError) as exc:
        ci.parse_uploaded_catalog_file("long.csv", long_cell)
    assert exc.value.status_code == 422

    with pytest.raises(ci.CatalogImportError):
        ci.parse_uploaded_catalog_file("nul.csv", b"product_name\x00\nA\n")

    valid = ci.parse_uploaded_catalog_file(
        "ok.csv",
        b"product_name,brand,unit,price\nOPC 53 Cement,UltraTech,Bags,395\n",
    )
    assert valid[0] == "csv"
    assert valid[1][0]["product_name"] == "OPC 53 Cement"


def test_import_rejects_zip_bombs_encrypted_dtd_and_bad_xlsx_shapes():
    # Too many zip entries
    many = {f"xl/worksheets/sheet{i}.xml": b"<x/>" for i in range(ci.MAX_ZIP_ENTRIES + 1)}
    with pytest.raises(ci.CatalogImportError, match="too many entries"):
        ci.parse_uploaded_catalog_file("many.xlsx", _xlsx_with_files(many))

    # Compression ratio / declared size bomb
    bomb_sheet = _sheet_xml(
        '<row r="1"><c r="A1" t="inlineStr"><is><t>' + ("0" * 200_000) + "</t></is></c></row>"
    )
    with pytest.raises(ci.CatalogImportError):
        ci.parse_uploaded_catalog_file("bomb.xlsx", _xlsx_with_files({"xl/worksheets/sheet1.xml": bomb_sheet}))

    # Encrypted flag
    encrypted = bytearray(_xlsx_with_files({"xl/worksheets/sheet1.xml": _sheet_xml("")}))
    # Locate local file header and set general purpose bit 0
    local_idx = encrypted.find(b"PK\x03\x04")
    encrypted[local_idx + 6] |= 1
    cd_idx = encrypted.find(b"PK\x01\x02")
    encrypted[cd_idx + 8] |= 1
    with pytest.raises(ci.CatalogImportError, match="Encrypted"):
        ci.parse_uploaded_catalog_file("enc.xlsx", bytes(encrypted))

    # XML DTD / entity rejection in sheet and shared strings
    dtd_sheet = _sheet_xml('<row r="1"/>', extra='<!DOCTYPE x [<!ENTITY a "b">]>')
    with pytest.raises(ci.CatalogImportError, match="DTD|entity"):
        ci.parse_uploaded_catalog_file("dtd.xlsx", _xlsx_with_files({"xl/worksheets/sheet1.xml": dtd_sheet}))

    dtd_sst = b'<?xml version="1.0"?><!DOCTYPE sst [<!ENTITY x "y">]><sst/>'
    with pytest.raises(ci.CatalogImportError, match="DTD|entity"):
        ci.parse_uploaded_catalog_file(
            "dtd2.xlsx",
            _xlsx_with_files({
                "xl/sharedStrings.xml": dtd_sst,
                "xl/worksheets/sheet1.xml": _sheet_xml(""),
            }),
        )

    # Worksheet bounds: row count, column count, cell count
    too_many_rows = "".join(f'<row r="{i}"><c r="A{i}" t="inlineStr"><is><t>A</t></is></c></row>' for i in range(ci.MAX_SHEET_ROWS + 1))
    with pytest.raises(ci.CatalogImportError):
        ci.parse_uploaded_catalog_file(
            "rows.xlsx",
            _xlsx_with_files({"xl/worksheets/sheet1.xml": _sheet_xml(too_many_rows)}),
        )

    too_wide = '<row r="1">' + "".join(
        f'<c r="{chr(65 + (i // 26))}{chr(65 + (i % 26))}1" t="inlineStr"><is><t>x</t></is></c>'
        for i in range(ci.MAX_SHEET_COLS + 1)
    ) + "</row>"
    with pytest.raises(ci.CatalogImportError):
        ci.parse_uploaded_catalog_file(
            "wide.xlsx",
            _xlsx_with_files({"xl/worksheets/sheet1.xml": _sheet_xml(too_wide)}),
        )

    # Malformed XLSX yields safe CatalogImportError (never raw exception)
    with pytest.raises(ci.CatalogImportError) as exc:
        ci.parse_uploaded_catalog_file("corrupt.xlsx", b"PK\x03\x04" + b"\x00" * 100)
    assert exc.value.status_code in {400, 422}


def test_import_xml_xls_dtd_and_ole2_malformed_handling():
    dtd_xls = b'<?xml version="1.0"?><!DOCTYPE Workbook [<!ENTITY x "y">]><Workbook/>'
    with pytest.raises(ci.CatalogImportError, match="DTD|entity"):
        ci.parse_uploaded_catalog_file("dtd.xls", dtd_xls)

    # XML XLS row limit
    rows = "".join("<Row><Cell><Data>A</Data></Cell></Row>" for _ in range(ci.MAX_SHEET_ROWS + 1))
    xml_rows = f"<?xml version=\"1.0\"?><Workbook><Worksheet><Table>{rows}</Table></Worksheet></Workbook>".encode()
    with pytest.raises(ci.CatalogImportError) as exc:
        ci.parse_uploaded_catalog_file("big.xls", xml_rows)
    assert exc.value.status_code == 422

    # Malformed OLE2 header / sector references never crash
    bad_ole = bytearray(512)
    bad_ole[:8] = bytes([0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1])
    bad_ole[30:32] = (9).to_bytes(2, "little")  # unsupported sector shift -> 512? 1<<9=512 actually valid
    bad_ole[30:32] = (7).to_bytes(2, "little")  # invalid sector size
    with pytest.raises(ci.CatalogImportError):
        ci.parse_uploaded_catalog_file("bad.xls", bytes(bad_ole))

    valid_xml = (
        '<?xml version="1.0"?><Workbook><Worksheet><Table>'
        '<Row><Cell><Data>product_name</Data></Cell><Cell><Data>price</Data></Cell></Row>'
        '<Row><Cell><Data>M-Sand</Data></Cell><Cell><Data>55</Data></Cell></Row>'
        '</Table></Worksheet></Workbook>'
    ).encode()
    parsed = ci.parse_uploaded_catalog_file("valid.xls", valid_xml)
    assert parsed[1][0]["product_name"] == "M-Sand"


def test_import_pdf_stream_limit_and_decompression_bomb(monkeypatch):
    many_streams = b"%PDF-1.4\n" + (b"stream\nBT\n(x) Tj\nET\nendstream\n" * (ci.MAX_PDF_STREAMS + 1)) + b"%%EOF"
    with pytest.raises(ci.CatalogImportError, match="too many content streams"):
        ci.parse_uploaded_catalog_file("streams.pdf", many_streams)

    monkeypatch.setattr(ci, "MAX_DECOMPRESSED_XML_BYTES", 1024)
    bomb = zlib.compress(b"BT\n(" + b"A" * 5000 + b") Tj\nET")
    pdf_bomb = b"%PDF-1.4\nstream\n" + bomb + b"\nendstream\n%%EOF"
    with pytest.raises(ci.CatalogImportError, match="decompressed|size limit"):
        ci.parse_uploaded_catalog_file("bomb.pdf", pdf_bomb)

    monkeypatch.setattr(ci, "MAX_DECOMPRESSED_XML_BYTES", 20 * 1024 * 1024)
    valid_pdf = b"%PDF-1.4\nstream\nBT\n(product_name | brand | unit | price) Tj\n(PPC Cement | Dalmia | Bags | 375) Tj\nET\nendstream\n%%EOF"
    parsed = ci.parse_uploaded_catalog_file("valid.pdf", valid_pdf)
    assert parsed[1][0]["brand"] == "Dalmia"


def test_upload_api_enforces_base64_size_before_decode():
    reg = _register_builder("Upload Vendor")
    # Convert builder to vendor-capable? Upload requires vendor caller; create real vendor
    vendor_resp = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"upload_v_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": "Upload Vendor",
            "business_name": f"Upload Vendor {uuid.uuid4().hex[:6]}",
            "org_type": "vendor",
        }),
    )
    assert vendor_resp.status_code == 200, vendor_resp.text
    v_headers = {"Authorization": f"Bearer {vendor_resp.json()['access_token']}"}
    oversized_b64 = "A" * (((ci.MAX_IMPORT_BYTES + 2) // 3) * 4 + 64)
    resp = client.post(
        "/api/v1/vendors/me/imports/upload",
        json={"filename": "huge.csv", "content_base64": oversized_b64},
        headers=v_headers,
    )
    assert resp.status_code == 413
