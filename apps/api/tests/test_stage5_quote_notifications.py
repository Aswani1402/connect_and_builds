"""Stage 5 (Section 1) — Immediate individual quote notifications.

Verifies that a successful public quotation emits exactly one signed
``quote.received`` integration webhook for BOTH external shadow suppliers and
registered platform vendors, that rejected/tampered submissions emit nothing,
and that an identical resubmission is detected as unchanged without a duplicate
event or quote. Uses the disposable isolated SQLite DB; outbound HTTP is stubbed.

Consolidated digest/cursor behaviour (Stage 5 sections 2-6) builds on the
incomplete Stage 1 checkpoint/extension machinery and is tracked separately;
this file intentionally covers only the completed immediate-notification path.
"""
import json
import uuid
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core import webhooks as wh_mod
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import Organization, Quote, User, Vendor, WebhookDelivery

client = TestClient(app)
API = "/api/v1"
BUYER_EMAIL = "buyer@kbuilders.in"
BUYER_PASSWORD = "Buyer@Kbuild2026"


@pytest.fixture(autouse=True)
def captured(monkeypatch):
    events = []

    def _fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        try:
            events.append({"url": url, "json": json.loads(body_bytes.decode("utf-8")), "headers": headers})
        except Exception:
            events.append({"url": url, "raw": body_bytes, "headers": headers})
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)
    yield events


def _suf() -> str:
    return uuid.uuid4().hex[:8]


def _login() -> dict:
    r = client.post(f"{API}/auth/login", data={"username": BUYER_EMAIL, "password": BUYER_PASSWORD})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _api_key(headers: dict) -> str:
    r = client.post(f"{API}/integrations/api-keys", json={"label": f"Stage5 {_suf()}"}, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["api_key"]


def _register_builder(suf: str) -> dict:
    """Register a dedicated builder org so webhook/endpoint state never collides
    with the shared seeded buyer org used by the existing lifecycle tests."""
    email = f"st5_{suf}@builder.test"
    payload = registration_payload({
        "email": email,
        "password": "BuilderPass@2026",
        "full_name": "Stage5 Builder Owner",
        "org_name": f"Stage5 Builder {suf}",
        "org_type": "builder",
        "role": "buyer",
    })
    r = client.post(f"{API}/auth/register", json=payload)
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _configure_webhook(headers: dict, suf: str):
    r = client.put(
        f"{API}/integrations/webhook",
        json={
            "url": f"https://example.com/hooks/st5-{suf}",
            "subscribed_events": ["rfq.created", "quote.received", "rfq.completed"],
            "is_enabled": True,
        },
        headers=headers,
    )
    assert r.status_code == 200, r.text


def _make_platform_vendor(suf: str):
    org_id, vnd_id, usr_id = f"org_s5_{suf}", f"vnd_s5_{suf}", f"usr_s5_{suf}"
    email, phone = f"s5_{suf}@example.com", f"98424{uuid.uuid4().int % 100000:05d}"
    db = SessionLocal()
    try:
        db.add(Organization(id=org_id, name=f"S5 Supplier {suf}", slug=f"s5-sup-{suf}", org_type="vendor"))
        db.add(User(id=usr_id, org_id=org_id, email=email, hashed_password="x",
                    full_name=f"S5 Contact {suf}", role="vendor_admin", is_active=True))
        db.add(Vendor(
            id=vnd_id, org_id=org_id, name=f"S5 Traders {suf}", phone=phone,
            contact_person=f"S5 Contact {suf}", town="Nagercoil", pincode="629001",
            district="Kanyakumari", state="Tamil Nadu", is_verified=True,
            verification_status="verified", whatsapp_opt_in=True, is_active=True,
            is_public_directory=True,
        ))
        db.commit()
    finally:
        db.close()
    return vnd_id


def _create_rfq(raw_key: str, suf: str, *, external: bool, platform_vendor_id=None):
    body = {
        "builder_reference": f"ST5-{suf}",
        "delivery_location": "Stage5 Notification Site, Nagercoil",
        "required_by": "2027-06-15",
        "title": f"Stage5 RFQ {suf}",
        "items": [{"material": "OPC 53 Grade Cement", "quantity": 50, "unit": "Bags", "specifications": "s5"}],
    }
    if external:
        body["external_vendors"] = [{"vendor_ref": f"EXT-{suf}", "name": f"Ext Shop {suf}"}]
    if platform_vendor_id:
        body["nanjil_vendor_ids"] = [platform_vendor_id]
    r = client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={"Authorization": f"Bearer {raw_key}", "Idempotency-Key": f"idem-st5-{suf}"},
    )
    assert r.status_code == 200, r.text
    return r.json()


def _token_for(data: dict, *, source: str, vendor_id=None) -> tuple[str, str]:
    link = next(
        l for l in data["quote_links"]
        if l["vendor_source"] == source and (vendor_id is None or l["vendor_id"] == vendor_id)
    )
    token = parse_qs(urlparse(link["signed_path"]).query)["t"][0]
    return link["vendor_id"], token


def _form_line(rfq_id: str, token: str) -> dict:
    form = client.get(f"{API}/procurement/public-form/{rfq_id}?t={token}").json()
    assert form["can_submit"] is True, form
    return form["line_items"][0]


def _quote_body(rfq_id: str, token: str, rli: dict) -> dict:
    return {
        "rfq_id": rfq_id,
        "invite_token": token,
        "payment_terms": "20 days net",
        "delivery_timeline": "Within 2 days",
        "delivery_paise": 25000,
        "business_name": "Stage5 External Shop",
        "contact_person": "Stage5 Shop Owner",
        "phone": "9876543210",
        "items": [{
            "requirement_line_item_id": rli["requirement_line_item_id"],
            "material_name": rli["material_name"],
            "quantity": int(rli["quantity"]),
            "unit": rli["unit"],
            "unit_price_paise": 39000,
            "tax_rate_bps": 2800,
            "brand": "TestBrand",
        }],
    }


def _quote_events(captured, rfq_id: str):
    return [
        p for p in captured
        if isinstance(p.get("json"), dict)
        and p["json"].get("event") == "quote.received"
        and p["json"].get("rfq_id") == rfq_id
    ]


def test_stage5_01_external_quote_event_failure_then_success_and_no_duplicate(captured):
    suf = _suf()
    buyer_h = _register_builder(suf)
    raw = _api_key(buyer_h)
    _configure_webhook(buyer_h, suf)

    data = _create_rfq(raw, suf, external=True)
    rfq_id = data["rfq_id"]
    vendor_id, token = _token_for(data, source="external")
    rli = _form_line(rfq_id, token)

    # Tampered quantity is rejected (400) and must NOT emit a quote.received event.
    bad = _quote_body(rfq_id, token, rli)
    bad["items"][0]["quantity"] = 999
    tampered = client.post(f"{API}/procurement/quotes", json=bad)
    assert tampered.status_code == 400, tampered.text
    assert _quote_events(captured, rfq_id) == []

    # Valid external (unregistered shadow supplier) quote -> 200 + one webhook event.
    ok = client.post(f"{API}/procurement/quotes", json=_quote_body(rfq_id, token, rli))
    assert ok.status_code == 200, ok.text
    quote_id = ok.json()["quote_id"]

    events = _quote_events(captured, rfq_id)
    assert len(events) == 1
    payload = events[0]["json"]
    assert payload["rfq_id"] == rfq_id
    assert payload["nanjil_rfq_id"]
    assert payload["revision"] >= 1
    q = payload["quote"]
    assert q["id"] == quote_id
    assert q["quote_id"] and q["quote_number"]
    assert q["status"] == "submitted"
    assert q["submitted_at"]
    assert q["vendor"]["vendor_source"] == "external"
    assert q["vendor"]["vendor_id"] == vendor_id
    assert q["vendor"]["vendor_ref"] == f"EXT-{suf}"
    assert q["items"][0]["brand"] == "TestBrand"

    # Idempotent outbox: exactly one delivered quote.received row, stable event id.
    db = SessionLocal()
    try:
        deliveries = db.query(WebhookDelivery).filter_by(
            event_type="quote.received", entity_id=quote_id
        ).all()
        assert len(deliveries) == 1
        assert deliveries[0].status == "delivered"
        assert deliveries[0].event_id.startswith(f"evt_quote_{quote_id}")
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=vendor_id).count() == 1
    finally:
        db.close()

    # Identical resubmission is detected as unchanged and emits no second event / quote.
    dup = client.post(f"{API}/procurement/quotes", json=_quote_body(rfq_id, token, rli))
    assert dup.status_code == 200, dup.text
    assert dup.json()["submission_outcome"] == "unchanged"
    assert dup.json()["quote_id"] == quote_id
    assert len(_quote_events(captured, rfq_id)) == 1
    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=vendor_id).count() == 1
        assert db.query(WebhookDelivery).filter_by(
            event_type="quote.received", entity_id=quote_id
        ).count() == 1
    finally:
        db.close()


def test_stage5_02_platform_vendor_quote_emits_notification(captured):
    suf = _suf()
    buyer_h = _register_builder(suf)
    raw = _api_key(buyer_h)
    _configure_webhook(buyer_h, suf)

    vid = _make_platform_vendor(suf)
    data = _create_rfq(raw, suf, external=False, platform_vendor_id=vid)
    rfq_id = data["rfq_id"]
    vendor_id, token = _token_for(data, source="nanjilbuilds", vendor_id=vid)
    rli = _form_line(rfq_id, token)

    resp = client.post(f"{API}/procurement/quotes", json=_quote_body(rfq_id, token, rli))
    assert resp.status_code == 200, resp.text
    quote_id = resp.json()["quote_id"]

    events = _quote_events(captured, rfq_id)
    assert len(events) == 1
    q = events[0]["json"]["quote"]
    assert q["id"] == quote_id
    assert q["status"] == "submitted"
    assert q["vendor"]["vendor_source"] == "nanjilbuilds"
    assert q["vendor"]["vendor_id"] == vid

    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=vid).count() == 1
        assert db.query(WebhookDelivery).filter_by(
            event_type="quote.received", entity_id=quote_id
        ).count() == 1
    finally:
        db.close()
