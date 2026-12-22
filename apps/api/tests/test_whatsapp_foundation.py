"""Batch 8 — WhatsApp Cloud API foundation tests.

These tests never perform a network call: the provider factory defaults to the
deterministic mock provider, and every case asserts the DPDP consent contract.
"""

import json
import uuid

from fastapi.testclient import TestClient

from apps.api.src.core import security as sec
from apps.api.src.core import whatsapp as wa
from apps.api.tests.security_test_helpers import whatsapp_webhook_headers
from apps.api.src.main import app
from packages.db.models import Organization, User, Vendor, WhatsAppMessage, WhatsAppOTP
from packages.db.session import SessionLocal

client = TestClient(app)


def _login(email: str, password: str) -> dict:
    resp = client.post("/api/v1/auth/login", data={"username": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _create_claimed_vendor(suffix: str) -> dict:
    db = SessionLocal()
    try:
        phone = f"98423{uuid.uuid4().int % 100000:05d}"
        org = Organization(
            id=f"org_wa_{suffix}",
            name=f"WhatsApp Vendor {suffix}",
            slug=f"whatsapp-vendor-{suffix}",
            org_type="vendor",
            is_active=True,
        )
        db.add(org)
        db.flush()
        user = User(
            id=f"usr_wa_{suffix}",
            org_id=org.id,
            email=f"wa_{suffix}@example.com",
            hashed_password=sec.hash_password("VendorPass!2026"),
            full_name=f"WhatsApp Vendor Admin {suffix}",
            role="vendor_admin",
            is_active=True,
        )
        db.add(user)
        db.flush()
        vendor = Vendor(
            id=f"vnd_wa_{suffix}",
            org_id=org.id,
            name=f"WhatsApp Vendor {suffix}",
            phone=phone,
            contact_person=f"Contact {suffix}",
            town="Nagercoil",
            pincode="629001",
            is_verified=True,
            verification_status="verified",
            claimed_by_user_id=user.id,
            whatsapp_opt_in=False,
        )
        db.add(vendor)
        db.commit()
        return {
            "org_id": org.id,
            "user_id": user.id,
            "vendor_id": vendor.id,
            "phone": phone,
            "email": user.email,
            "password": "VendorPass!2026",
        }
    finally:
        db.close()


def _cleanup(vendor_ids: list[str], org_ids: list[str]) -> None:
    db = SessionLocal()
    try:
        if vendor_ids:
            db.query(WhatsAppMessage).filter(WhatsAppMessage.vendor_id.in_(vendor_ids)).delete(synchronize_session=False)
        db.query(Vendor).filter(Vendor.id.in_(vendor_ids)).delete(synchronize_session=False)
        db.query(User).filter(User.org_id.in_(org_ids)).delete(synchronize_session=False)
        db.query(Organization).filter(Organization.id.in_(org_ids)).delete(synchronize_session=False)
        db.commit()
    finally:
        db.close()


def test_phone_normalization_and_template_rendering():
    assert wa.normalize_phone("9842212345") == "+919842212345"
    assert wa.normalize_phone("09842212345") == "+919842212345"
    assert wa.normalize_phone("+91 98422 12345") == "+919842212345"
    assert wa.normalize_phone("") == ""
    assert (
        wa.render_template(
            "Hi {{vendor_name}}, code {{1}} expires in {{minutes}} min",
            {"vendor_name": "Ramco", "1": "123456", "minutes": 10},
        )
        == "Hi Ramco, code 123456 expires in 10 min"
    )


def test_provider_factory_defaults_to_mock_and_requires_meta_credentials(monkeypatch):
    monkeypatch.delenv("WHATSAPP_PROVIDER", raising=False)
    assert wa.get_whatsapp_provider().name == "mock"

    monkeypatch.setenv("WHATSAPP_PROVIDER", "meta")
    monkeypatch.delenv("WHATSAPP_ACCESS_TOKEN", raising=False)
    monkeypatch.delenv("WHATSAPP_PHONE_NUMBER_ID", raising=False)
    assert wa.get_whatsapp_provider().name == "mock"

    monkeypatch.setenv("WHATSAPP_ACCESS_TOKEN", "test-token")
    monkeypatch.setenv("WHATSAPP_PHONE_NUMBER_ID", "1234567890")
    assert wa.get_whatsapp_provider().name == "meta"


def test_otp_issue_and_verify_mock_flow_never_stores_plaintext():
    phone = f"98424{uuid.uuid4().int % 100000:05d}"
    send = client.post("/api/v1/notifications/whatsapp/otp/send", json={"phone": phone})
    assert send.status_code == 200, send.text
    payload = send.json()
    assert payload["provider"] == "mock"
    assert payload["delivery_status"] == "mock_sent"
    code = payload["debug_code"]
    assert len(code) == 6 and code.isdigit()

    db = SessionLocal()
    try:
        row = (
            db.query(WhatsAppOTP)
            .filter(WhatsAppOTP.phone == wa.normalize_phone(phone))
            .order_by(WhatsAppOTP.created_at.desc())
            .first()
        )
        assert row is not None
        assert row.code_hash and row.code_hash != code
        assert code not in row.code_hash
    finally:
        db.close()

    wrong = client.post(
        "/api/v1/notifications/whatsapp/otp/verify",
        json={"phone": phone, "code": "000000"},
    )
    assert wrong.status_code == 400
    assert wrong.json()["detail"]["remaining_attempts"] == 4

    verified = client.post(
        "/api/v1/notifications/whatsapp/otp/verify",
        json={"phone": phone, "code": code},
    )
    assert verified.status_code == 200, verified.text
    assert verified.json()["verified"] is True

    replay = client.post(
        "/api/v1/notifications/whatsapp/otp/verify",
        json={"phone": phone, "code": code},
    )
    assert replay.status_code == 400


def test_vendor_consent_moves_opt_in_flag_and_dispatch_enforces_consent():
    suffix = uuid.uuid4().hex[:6]
    vendor = _create_claimed_vendor(suffix)
    vendor_h = _login(vendor["email"], vendor["password"])
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    try:
        status_before = client.get("/api/v1/notifications/whatsapp/consent", headers=vendor_h)
        assert status_before.status_code == 200, status_before.text
        assert status_before.json()["granted"] is False

        # Dispatch before consent must be rejected (DPDP Act 2023).
        blocked = client.post(
            "/api/v1/notifications/dispatch",
            json={
                "recipient_phone": vendor["phone"],
                "template_name": "vendor_rfq_invite",
                "vendor_id": vendor["vendor_id"],
                "parameters": {
                    "vendor_name": "Vendor",
                    "builder_name": "K Builders",
                    "rfq_title": "Cement supply",
                    "quote_link": "https://example.test/q",
                },
            },
            headers=buyer_h,
        )
        assert blocked.status_code == 400
        assert "opted in" in blocked.json()["detail"].lower() or "consent" in blocked.json()["detail"].lower()

        granted = client.post(
            "/api/v1/notifications/whatsapp/consent",
            json={"vendor_id": vendor["vendor_id"], "phone": vendor["phone"]},
            headers=vendor_h,
        )
        assert granted.status_code == 200, granted.text
        assert granted.json()["consent"]["status"] == "granted"

        db = SessionLocal()
        try:
            row = db.query(Vendor).filter(Vendor.id == vendor["vendor_id"]).first()
            assert row.whatsapp_opt_in is True
        finally:
            db.close()

        sent = client.post(
            "/api/v1/notifications/dispatch",
            json={
                "recipient_phone": vendor["phone"],
                "template_name": "vendor_rfq_invite",
                "vendor_id": vendor["vendor_id"],
                "parameters": {
                    "vendor_name": "Vendor",
                    "builder_name": "K Builders",
                    "rfq_title": "Cement supply",
                    "quote_link": "https://example.test/q",
                },
            },
            headers=buyer_h,
        )
        assert sent.status_code == 200, sent.text
        body = sent.json()
        assert body["provider"] == "mock"
        assert body["delivery_status"] == "mock_sent"
        assert "K Builders" in body["rendered_body"]

        revoked = client.post(
            "/api/v1/notifications/whatsapp/consent/revoke",
            json={"vendor_id": vendor["vendor_id"], "phone": vendor["phone"]},
            headers=vendor_h,
        )
        assert revoked.status_code == 200, revoked.text
        assert revoked.json()["granted"] is False

        db = SessionLocal()
        try:
            row = db.query(Vendor).filter(Vendor.id == vendor["vendor_id"]).first()
            assert row.whatsapp_opt_in is False
        finally:
            db.close()

        # A vendor cannot grant consent for another vendor's number.
        other = _create_claimed_vendor(f"{suffix}b")
        try:
            forbidden = client.post(
                "/api/v1/notifications/whatsapp/consent",
                json={"vendor_id": other["vendor_id"], "phone": other["phone"]},
                headers=vendor_h,
            )
            assert forbidden.status_code == 403
        finally:
            _cleanup([other["vendor_id"]], [other["org_id"]])
    finally:
        _cleanup([vendor["vendor_id"]], [vendor["org_id"]])


def test_meta_webhook_challenge_and_stop_opt_out(monkeypatch):
    monkeypatch.setenv("WHATSAPP_VERIFY_TOKEN", "verify-me-123")
    challenge = client.get(
        "/api/v1/notifications/whatsapp/webhook",
        params={
            "hub.mode": "subscribe",
            "hub.verify_token": "verify-me-123",
            "hub.challenge": "challenge-ok",
        },
    )
    assert challenge.status_code == 200
    assert challenge.text == "challenge-ok"

    bad = client.get(
        "/api/v1/notifications/whatsapp/webhook",
        params={"hub.mode": "subscribe", "hub.verify_token": "wrong", "hub.challenge": "x"},
    )
    assert bad.status_code == 403

    suffix = uuid.uuid4().hex[:6]
    vendor = _create_claimed_vendor(suffix)
    vendor_h = _login(vendor["email"], vendor["password"])
    try:
        granted = client.post(
            "/api/v1/notifications/whatsapp/consent",
            json={"vendor_id": vendor["vendor_id"], "phone": vendor["phone"]},
            headers=vendor_h,
        )
        assert granted.status_code == 200, granted.text

        stop_payload = {
            "object": "whatsapp_business_account",
            "entry": [
                {
                    "id": "waba-1",
                    "changes": [
                        {
                            "field": "messages",
                            "value": {
                                "messages": [
                                    {
                                        "from": wa.normalize_phone(vendor["phone"]).lstrip("+"),
                                        "type": "text",
                                        "text": {"body": "STOP"},
                                    }
                                ]
                            },
                        }
                    ],
                }
            ],
        }
        raw_stop = json.dumps(stop_payload).encode("utf-8")
        resp = client.post("/api/v1/notifications/whatsapp/webhook", content=raw_stop, headers=whatsapp_webhook_headers(raw_stop))
        assert resp.status_code == 200, resp.text
        assert resp.json()["handled"]["opt_outs"] == 1

        db = SessionLocal()
        try:
            row = db.query(Vendor).filter(Vendor.id == vendor["vendor_id"]).first()
            assert row.whatsapp_opt_in is False
        finally:
            db.close()
    finally:
        _cleanup([vendor["vendor_id"]], [vendor["org_id"]])


def test_admin_can_read_whatsapp_message_log():
    phone = f"98425{uuid.uuid4().int % 100000:05d}"
    res = client.post("/api/v1/notifications/whatsapp/otp/send", json={"phone": phone})
    assert res.status_code == 200, res.text

    admin_h = _login("admin@nanjilbuilds.in", "Admin@Nanjil2026")
    logs = client.get("/api/v1/notifications/whatsapp/messages?limit=20", headers=admin_h)
    assert logs.status_code == 200, logs.text
    assert any(row["recipient"] == wa.normalize_phone(phone) for row in logs.json())

    vendor_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    denied = client.get("/api/v1/notifications/whatsapp/messages", headers=vendor_h)
    assert denied.status_code == 403


def test_webhook_signature_helper_rejects_tampered_payload():
    raw = json.dumps({"event_type": "opt_out", "from_phone": "9842212345"}).encode("utf-8")
    secret = "test-app-secret"
    import hashlib
    import hmac

    good = "sha256=" + hmac.new(secret.encode("utf-8"), raw, hashlib.sha256).hexdigest()
    assert wa.verify_meta_webhook_signature(raw, good, app_secret=secret) is True
    assert wa.verify_meta_webhook_signature(raw + b"x", good, app_secret=secret) is False
    assert wa.verify_meta_webhook_signature(raw, None, app_secret=secret) is False
