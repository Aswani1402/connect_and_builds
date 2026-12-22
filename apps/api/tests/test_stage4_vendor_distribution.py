"""Stage 4 — RFQ Vendor Distribution tests.

Covers builder RFQ distribution to BOTH registered platform vendors and the
builder's own external (no-account) suppliers, against the disposable
alembic-migrated SQLite DB:

  * platform vendor distribution + WhatsApp invite notification (mock provider)
  * external vendor distribution -> shadow supplier + signed link, no registration
  * vendor-specific signed links and cross-vendor isolation
  * duplicate invitation prevention (idempotent distribution, no re-notify)
  * notification failure -> safe retry/recovery without duplicate invitations
  * explicit resend idempotency, force resend, link reissue, revoked block
  * expired / revoked links block public quotation (Stage 3 integration)
  * builder-visible distribution + vendor response status
  * public quotation submission after an invitation link (Stage 3 workflow)

Outbound builder webhook HTTP is stubbed. WhatsApp uses the network-free mock
provider (WHATSAPP_PROVIDER is not meta in tests).
"""
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core import webhooks as wh_mod
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import (
    ExternalVendorReference,
    Organization,
    Quote,
    RFQVendorInvitation,
    User,
    Vendor,
    WhatsAppMessage,
)

client = TestClient(app)
API = "/api/v1"
BUYER_EMAIL = "buyer@kbuilders.in"
BUYER_PASSWORD = "Buyer@Kbuild2026"


@pytest.fixture(autouse=True)
def _stub_outbound_webhooks(monkeypatch):
    def _fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)
    yield


def _suf() -> str:
    return uuid.uuid4().hex[:8]


def _login() -> dict:
    r = client.post(f"{API}/auth/login", data={"username": BUYER_EMAIL, "password": BUYER_PASSWORD})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _create_api_key(headers: dict) -> str:
    r = client.post(
        f"{API}/integrations/api-keys",
        json={"label": f"Stage4 {_suf()}"},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    return r.json()["api_key"]


def _create_empty_rfq(buyer_h: dict, raw_key: str, suf: str) -> str:
    """Create an RFQ via the inbound API with NO pre-attached vendors."""
    body = {
        "builder_reference": f"ST4-{suf}",
        "delivery_location": "Stage4 Distribution Site, Nagercoil",
        "required_by": "2027-05-15",
        "title": f"Stage4 RFQ {suf}",
        "items": [
            {"material": "OPC 53 Grade Cement", "quantity": 50, "unit": "Bags", "specifications": "Stage4"}
        ],
    }
    r = client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={"Authorization": f"Bearer {raw_key}", "Idempotency-Key": f"idem-st4-{suf}"},
    )
    assert r.status_code == 200, r.text
    return r.json()["rfq_id"]


def _make_registered_vendor(suf: str, *, opt_in: bool = True, verified: bool = True):
    org_id = f"org_s4_{suf}"
    vnd_id = f"vnd_s4_{suf}"
    usr_id = f"usr_s4_{suf}"
    email = f"s4_{suf}@example.com"
    phone = f"98423{uuid.uuid4().int % 100000:05d}"
    db = SessionLocal()
    try:
        db.add(Organization(id=org_id, name=f"S4 Supplier {suf}", slug=f"s4-sup-{suf}", org_type="vendor"))
        db.add(User(
            id=usr_id, org_id=org_id, email=email, hashed_password="x",
            full_name=f"S4 Contact {suf}", role="vendor_admin", is_active=True,
        ))
        db.add(Vendor(
            id=vnd_id, org_id=org_id, name=f"S4 Traders {suf}", phone=phone,
            contact_person=f"S4 Contact {suf}", town="Nagercoil", pincode="629001",
            district="Kanyakumari", state="Tamil Nadu",
            is_verified=verified, verification_status="verified" if verified else "pending",
            whatsapp_opt_in=opt_in, is_active=True, is_public_directory=True,
        ))
        db.commit()
    finally:
        db.close()
    return vnd_id, phone


def _distribute(buyer_h: dict, rfq_id: str, payload: dict):
    return client.post(f"{API}/procurement/rfqs/{rfq_id}/invite-links", json=payload, headers=buyer_h)


def _invitation_entry(data: dict, vendor_id: str) -> dict:
    return next(v for v in data["invited_vendors"] if v["vendor_id"] == vendor_id)


def _token_from_entry(entry: dict) -> str:
    return parse_qs(urlparse(entry["signed_path"]).query)["t"][0]


def _inv_db(rfq_id: str, vendor_id: str):
    db = SessionLocal()
    try:
        inv = db.query(RFQVendorInvitation).filter_by(rfq_id=rfq_id, vendor_id=vendor_id).first()
        assert inv is not None
        db.expunge(inv)
        return inv
    finally:
        db.close()


def _quote_body(rfq_id: str, token: str, **over) -> dict:
    p = {
        "rfq_id": rfq_id,
        "invite_token": token,
        "payment_terms": "20 days net",
        "delivery_timeline": "Within 3 days",
        "delivery_paise": 25000,
        "vendor_name": "Quoted Shop",
        "contact_person": "Owner",
        "contact_phone": "9876543210",
        "gstin": "33AAAAA0000A1Z5",
        "items": [{
            "requirement_line_item_id": None,
            "material_name": "OPC 53 Grade Cement",
            "quantity": 50,
            "unit": "Bags",
            "unit_price_paise": 39000,
            "tax_rate_bps": 2800,
        }],
    }
    p.update(over)
    return p


def test_stage4_01_platform_vendor_distribution_whatsapp_success():
    suf = _suf()
    buyer_h = _login()
    raw = _create_api_key(buyer_h)
    rfq_id = _create_empty_rfq(buyer_h, raw, suf)
    vid, _phone = _make_registered_vendor(suf, opt_in=True)

    resp = _distribute(buyer_h, rfq_id, {"vendor_ids": [vid], "auto_match": False, "send_notifications": True})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["new_invitations"] == 1
    assert len(data["notifications"]) == 1
    n = data["notifications"][0]
    assert n["vendor_id"] == vid
    assert n["channel"] == "whatsapp"
    assert n["status"] == "sent"
    # Provider acceptance is NOT handset delivery.
    assert n["status"] != "delivered"

    entry = _invitation_entry(data, vid)
    assert entry["notify_status"] == "sent"
    assert int(entry["notify_attempts"]) >= 1
    assert entry["notify_message_id"]
    assert entry["status"] in {"invited", "viewed"}

    db = SessionLocal()
    try:
        msg = db.query(WhatsAppMessage).filter_by(vendor_id=vid, template_name="vendor_rfq_invite").first()
        assert msg is not None
        assert msg.status in {"mock_sent", "sent"}
        assert msg.delivered_at is None  # no provider receipt in mock mode
    finally:
        db.close()

    detail = client.get(f"{API}/procurement/rfqs/{rfq_id}", headers=buyer_h).json()
    d_entry = next(v for v in detail["invited_vendors"] if v["vendor_id"] == vid)
    assert d_entry["notify_status"] == "sent"
    assert d_entry["signed_path"]


def test_stage4_02_external_vendor_distribution_and_public_quote():
    suf = _suf()
    buyer_h = _login()
    raw = _create_api_key(buyer_h)
    rfq_id = _create_empty_rfq(buyer_h, raw, suf)
    ref = f"EXT-{suf}"

    resp = _distribute(buyer_h, rfq_id, {
        "external_vendors": [{"vendor_ref": ref, "name": f"Ext Shop {suf}"}],
        "auto_match": False,
        "send_notifications": True,
    })
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["new_invitations"] == 1
    n = data["notifications"][0]
    assert n["status"] == "skipped"  # no direct phone/consent; builder integration is the channel
    entry = data["invited_vendors"][0]
    shadow_id = entry["vendor_id"]
    token = _token_from_entry(entry)

    db = SessionLocal()
    try:
        shadow = db.query(Vendor).filter_by(id=shadow_id).first()
        assert shadow is not None
        assert shadow.org_id is None
        assert shadow.is_public_directory is False
        assert shadow.lead_origin == "BUILDER_EXTERNAL"
        ext = db.query(ExternalVendorReference).filter_by(external_vendor_ref=ref).first()
        assert ext is not None and ext.shadow_vendor_id == shadow_id
    finally:
        db.close()

    # Public form + quote without registration (Stage 3 workflow).
    form = client.get(f"{API}/procurement/public-form/{rfq_id}?t={token}").json()
    assert form["can_submit"] is True
    rli = form["line_items"][0]
    quote = client.post(f"{API}/procurement/quotes", json=_quote_body(
        rfq_id, token,
        items=[{
            "requirement_line_item_id": rli["requirement_line_item_id"],
            "material_name": rli["material_name"],
            "quantity": int(rli["quantity"]),
            "unit": rli["unit"],
            "unit_price_paise": 39000,
            "tax_rate_bps": 2800,
        }],
    ))
    assert quote.status_code == 200, quote.text
    assert quote.json()["quote_id"]

    detail = client.get(f"{API}/procurement/rfqs/{rfq_id}", headers=buyer_h).json()
    d_entry = next(v for v in detail["invited_vendors"] if v["vendor_id"] == shadow_id)
    assert d_entry["status"] == "quoted"
    assert d_entry["first_responded_at"] is not None

    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=shadow_id).count() == 1
    finally:
        db.close()


def test_stage4_03_vendor_specific_links_and_cross_vendor_isolation():
    suf = _suf()
    buyer_h = _login()
    raw = _create_api_key(buyer_h)
    rfq_id = _create_empty_rfq(buyer_h, raw, suf)
    va, _ = _make_registered_vendor(f"a{suf}", opt_in=True)
    vb, _ = _make_registered_vendor(f"b{suf}", opt_in=True)

    resp = _distribute(buyer_h, rfq_id, {"vendor_ids": [va, vb], "auto_match": False})
    assert resp.status_code == 200, resp.text
    data = resp.json()
    ea = _invitation_entry(data, va)
    eb = _invitation_entry(data, vb)
    ta, tb = _token_from_entry(ea), _token_from_entry(eb)
    assert ta != tb
    assert ea["vendor_id"] != eb["vendor_id"]

    # Token A cannot be paired with vendor B.
    mismatch = client.post(f"{API}/procurement/quotes", json=_quote_body(rfq_id, ta, vendor_id=vb))
    assert mismatch.status_code == 403

    # Each signed form is scoped to its own invited vendor.
    fa = client.get(f"{API}/procurement/public-form/{rfq_id}?t={ta}").json()
    fb = client.get(f"{API}/procurement/public-form/{rfq_id}?t={tb}").json()
    assert fa["can_submit"] is True and fb["can_submit"] is True
    assert fa["invited_vendor"]["id"] == va
    assert fb["invited_vendor"]["id"] == vb


def test_stage4_04_duplicate_invitation_prevention_and_no_renotify():
    suf = _suf()
    buyer_h = _login()
    raw = _create_api_key(buyer_h)
    rfq_id = _create_empty_rfq(buyer_h, raw, suf)
    vid, _ = _make_registered_vendor(suf, opt_in=True)

    first = _distribute(buyer_h, rfq_id, {"vendor_ids": [vid], "auto_match": False})
    assert first.status_code == 200
    assert first.json()["new_invitations"] == 1
    inv_id = _invitation_entry(first.json(), vid)["invitation_id"]

    second = _distribute(buyer_h, rfq_id, {"vendor_ids": [vid], "auto_match": False})
    assert second.status_code == 200, second.text
    sdata = second.json()
    assert sdata["new_invitations"] == 0
    assert sdata["notifications"] == []
    assert any(v["vendor_id"] == vid for v in sdata["invited_vendors"])

    db = SessionLocal()
    try:
        assert db.query(RFQVendorInvitation).filter_by(rfq_id=rfq_id, vendor_id=vid).count() == 1
        inv = db.query(RFQVendorInvitation).filter_by(id=inv_id).first()
        assert int(inv.notify_attempts) == 1  # no duplicate notification on idempotent re-distribute
    finally:
        db.close()


def test_stage4_05_notification_failure_then_retry_without_duplicate_invitation():
    suf = _suf()
    buyer_h = _login()
    raw = _create_api_key(buyer_h)
    rfq_id = _create_empty_rfq(buyer_h, raw, suf)
    # Registered vendor but NO WhatsApp consent/opt-in -> provider raises ConsentError.
    vid, _ = _make_registered_vendor(suf, opt_in=False)

    dist = _distribute(buyer_h, rfq_id, {"vendor_ids": [vid], "auto_match": False})
    assert dist.status_code == 200, dist.text
    d = dist.json()
    assert d["new_invitations"] == 1
    n = d["notifications"][0]
    assert n["status"] == "failed"
    assert n["error"]
    inv_id = d["invited_vendors"][0]["invitation_id"]

    db = SessionLocal()
    try:
        inv = db.query(RFQVendorInvitation).filter_by(id=inv_id).first()
        assert inv.notify_status == "failed"
        assert int(inv.notify_attempts) == 1
        # Supplier later grants opt-in.
        db.query(Vendor).filter_by(id=vid).update({"whatsapp_opt_in": True})
        db.commit()
    finally:
        db.close()

    retry = client.post(
        f"{API}/procurement/rfqs/{rfq_id}/invitations/{inv_id}/resend",
        json={}, headers=buyer_h,
    )
    assert retry.status_code == 200, retry.text
    rd = retry.json()
    assert rd["resent"] is True
    assert rd["notify_status"] == "sent"
    assert int(rd["notify_attempts"]) == 2

    db = SessionLocal()
    try:
        # Still exactly one invitation / vendor association; retry did not duplicate it.
        assert db.query(RFQVendorInvitation).filter_by(rfq_id=rfq_id, vendor_id=vid).count() == 1
        assert db.query(WhatsAppMessage).filter_by(vendor_id=vid, template_name="vendor_rfq_invite").count() >= 1
    finally:
        db.close()


def test_stage4_06_resend_idempotency_force_reissue_and_revoked_block():
    suf = _suf()
    buyer_h = _login()
    raw = _create_api_key(buyer_h)
    rfq_id = _create_empty_rfq(buyer_h, raw, suf)
    vid, _ = _make_registered_vendor(suf, opt_in=True)

    dist = _distribute(buyer_h, rfq_id, {"vendor_ids": [vid], "auto_match": False})
    assert dist.status_code == 200, dist.text
    entry = _invitation_entry(dist.json(), vid)
    inv_id, token = entry["invitation_id"], _token_from_entry(entry)

    # Accidental retry of an already-sent notification is idempotent (no duplicate send).
    dup = client.post(f"{API}/procurement/rfqs/{rfq_id}/invitations/{inv_id}/resend", json={}, headers=buyer_h)
    assert dup.status_code == 200, dup.text
    dd = dup.json()
    assert dd["resent"] is False and dd["duplicate"] is True
    assert int(dd["notify_attempts"]) == 1

    # Explicit force resend sends again.
    forced = client.post(
        f"{API}/procurement/rfqs/{rfq_id}/invitations/{inv_id}/resend",
        json={"force": True}, headers=buyer_h,
    )
    assert forced.status_code == 200, forced.text
    assert forced.json()["resent"] is True
    assert int(forced.json()["notify_attempts"]) == 2

    # Reissue refreshes expiry and returns a fresh link.
    before = _inv_db(rfq_id, vid).token_expires_at
    reissue = client.post(
        f"{API}/procurement/rfqs/{rfq_id}/invitations/{inv_id}/resend",
        json={"reissue": True}, headers=buyer_h,
    )
    assert reissue.status_code == 200, reissue.text
    rd = reissue.json()
    assert rd["reissue"] is True and rd["signed_path"]
    after = _inv_db(rfq_id, vid).token_expires_at
    if before and after:
        assert after > before

    # Expired link blocks public quotation (valid JWT, past DB expiry).
    db = SessionLocal()
    try:
        inv = db.query(RFQVendorInvitation).filter_by(id=inv_id).first()
        inv.revoked_at = None
        inv.token_expires_at = datetime.now(timezone.utc) - timedelta(days=1)
        db.commit()
    finally:
        db.close()
    expired_quote = client.post(f"{API}/procurement/quotes", json=_quote_body(rfq_id, token))
    assert expired_quote.status_code == 403
    assert "expired" in expired_quote.json()["detail"].lower()

    # Revoked link blocks public quotation and cannot be resent.
    db = SessionLocal()
    try:
        inv = db.query(RFQVendorInvitation).filter_by(id=inv_id).first()
        inv.revoked_at = datetime.now(timezone.utc)
        db.commit()
    finally:
        db.close()
    revoked_quote = client.post(f"{API}/procurement/quotes", json=_quote_body(rfq_id, token))
    assert revoked_quote.status_code == 403
    assert "revoked" in revoked_quote.json()["detail"].lower()

    resend_revoked = client.post(
        f"{API}/procurement/rfqs/{rfq_id}/invitations/{inv_id}/resend",
        json={"force": True}, headers=buyer_h,
    )
    assert resend_revoked.status_code == 409


def test_stage4_07_cannot_invite_another_orgs_private_external_vendor():
    suf = _suf()
    # Builder A (its own org) distributes to an external supplier -> private shadow vendor.
    reg_a = client.post(
        f"{API}/auth/register",
        json=registration_payload({
            "email": f"st4_a_{suf}@builder.test",
            "password": "BuilderPass@2026",
            "full_name": "Stage4 Builder A",
            "org_name": f"Stage4 Builder A {suf}",
            "org_type": "builder",
            "role": "buyer",
        }),
    )
    assert reg_a.status_code == 200, reg_a.text
    buyer_a_h = {"Authorization": f"Bearer {reg_a.json()['access_token']}"}
    raw_a = _create_api_key(buyer_a_h)
    rfq_a = _create_empty_rfq(buyer_a_h, raw_a, f"a{suf}")
    dist_a = _distribute(buyer_a_h, rfq_a, {
        "external_vendors": [{"vendor_ref": f"PRIV-{suf}", "name": f"Private Supplier {suf}"}],
        "auto_match": False,
    })
    assert dist_a.status_code == 200, dist_a.text
    shadow_id = dist_a.json()["invited_vendors"][0]["vendor_id"]

    # Builder B cannot invite (or discover) builder A's private shadow vendor by id.
    reg_b = client.post(
        f"{API}/auth/register",
        json=registration_payload({
            "email": f"st4_b_{suf}@builder.test",
            "password": "BuilderPass@2026",
            "full_name": "Stage4 Builder B",
            "org_name": f"Stage4 Builder B {suf}",
            "org_type": "builder",
            "role": "buyer",
        }),
    )
    assert reg_b.status_code == 200, reg_b.text
    buyer_b_h = {"Authorization": f"Bearer {reg_b.json()['access_token']}"}
    raw_b = _create_api_key(buyer_b_h)
    rfq_b = _create_empty_rfq(buyer_b_h, raw_b, f"b{suf}")

    cross = _distribute(buyer_b_h, rfq_b, {
        "vendor_ids": [shadow_id, "vnd_does_not_exist"],
        "auto_match": False,
    })
    assert cross.status_code == 200, cross.text
    cdata = cross.json()
    assert cdata["new_invitations"] == 0
    assert cdata["invited_vendors"] == []
    assert shadow_id not in cross.text

    db = SessionLocal()
    try:
        assert db.query(RFQVendorInvitation).filter_by(rfq_id=rfq_b, vendor_id=shadow_id).count() == 0
    finally:
        db.close()
