"""Stage 3 — Public Vendor Quotation tests.

Covers the supplier-facing quotation link flow against the disposable
alembic-migrated SQLite DB (no production/Neon):

  * valid external (unregistered) vendor submission + quote persistence
  * vendor business/shop/contact/phone/GSTIN capture (no mandatory registration)
  * invalid, expired and revoked quotation links
  * duplicate submission detection as unchanged (single quote, persisted outcome)
  * vendor isolation and RFQ-scoped signed links

Outbound webhook HTTP is stubbed so no real network call is made.
"""
import uuid
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core import webhooks as wh_mod
from apps.api.src.core import security as sec
from packages.db.session import SessionLocal
from packages.db.models import AuditLog, Quote, QuoteLineItem, RFQVendorInvitation, Vendor
from apps.api.tests.security_test_helpers import registration_payload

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


def _create_api_key(headers: dict):
    r = client.post(
        f"{API}/integrations/api-keys",
        json={"label": f"Stage3 {_suf()}"},
        headers=headers,
    )
    assert r.status_code == 200, r.text
    d = r.json()
    return d["api_key"], d["id"]


def _post_requirement(raw_key: str, body: dict, idem_key: str):
    return client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={"Authorization": f"Bearer {raw_key}", "Idempotency-Key": idem_key},
    )


def _setup_external_rfq():
    suf = _suf()
    headers = _login()
    raw_key, _ = _create_api_key(headers)
    ref = f"ST3-{suf}"
    body = {
        "builder_reference": ref,
        "delivery_location": "Stage3 Quote Site, Nagercoil",
        "required_by": "2027-04-15",
        "title": f"Stage3 RFQ {suf}",
        "items": [
            {"material": "OPC 53 Grade Cement", "quantity": 50, "unit": "Bags", "specifications": "Stage3 cement"}
        ],
        "external_vendors": [
            {"vendor_ref": f"EXT-{suf}", "name": f"Stage3 External Supplier {suf}"}
        ],
    }
    resp = _post_requirement(raw_key, body, f"idem-st3-{suf}")
    assert resp.status_code == 200, resp.text
    data = resp.json()
    rfq_id = data["rfq_id"]
    assert data.get("quote_links"), data
    link = data["quote_links"][0]
    token = parse_qs(urlparse(link["signed_path"]).query)["t"][0]
    vendor_id = link["vendor_id"]

    form = client.get(f"{API}/procurement/public-form/{rfq_id}?t={token}")
    assert form.status_code == 200, form.text
    form_data = form.json()
    assert form_data["can_submit"] is True, form_data
    rli = form_data["line_items"][0]

    return {
        "suf": suf,
        "rfq_id": rfq_id,
        "token": token,
        "vendor_id": vendor_id,
        "rli": rli,
        "ref": ref,
    }


def _quote_payload(ctx: dict, **over) -> dict:
    rli = ctx["rli"]
    payload = {
        "rfq_id": ctx["rfq_id"],
        "invite_token": ctx["token"],
        "payment_terms": "20 days net",
        "delivery_timeline": "Within 3 days",
        "delivery_paise": 25000,
        "notes": "Stage3 public quote",
        "vendor_name": f"Real Shop {ctx['suf']}",
        "contact_person": "Stage3 Owner",
        "contact_phone": "9876543210",
        "gstin": "33AAAAA0000A1Z5",
        "items": [
            {
                "requirement_line_item_id": rli["requirement_line_item_id"],
                "material_name": rli["material_name"],
                "quantity": int(rli["quantity"]),
                "unit": rli["unit"],
                "unit_price_paise": 39000,
                "tax_rate_bps": 2800,
            }
        ],
    }
    payload.update(over)
    return payload


def _submit(ctx: dict, **over):
    return client.post(f"{API}/procurement/quotes", json=_quote_payload(ctx, **over))


def _invitation(ctx, db):
    return (
        db.query(RFQVendorInvitation)
        .filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["vendor_id"])
        .first()
    )


def test_stage3_01_valid_external_submission_and_persistence():
    ctx = _setup_external_rfq()
    resp = _submit(ctx)
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["status"] == "success"
    quote_id = data["quote_id"]
    assert data["quote_number"]
    assert int(data["total_paise"]) == 2521000

    db = SessionLocal()
    try:
        quote = db.query(Quote).filter_by(id=quote_id).first()
        assert quote is not None
        assert quote.rfq_id == ctx["rfq_id"]
        assert quote.vendor_id == ctx["vendor_id"]
        assert quote.status == "submitted"
        assert quote.quote_number
        assert quote.created_at is not None
        assert int(quote.subtotal_paise) == 1950000
        assert int(quote.tax_paise) == 546000
        assert int(quote.delivery_paise) == 25000
        assert int(quote.total_paise) == 2521000

        line = db.query(QuoteLineItem).filter_by(quote_id=quote_id).first()
        assert line is not None
        assert line.material_name == "OPC 53 Grade Cement"
        assert int(line.quantity) == 50
        assert line.unit == "Bags"
        assert int(line.unit_price_paise) == 39000
        assert int(line.tax_rate_bps) == 2800
    finally:
        db.close()


def test_stage3_02_external_vendor_identity_captured_without_registration():
    ctx = _setup_external_rfq()
    resp = _submit(ctx)
    assert resp.status_code == 200, resp.text

    db = SessionLocal()
    try:
        vendor = db.query(Vendor).filter_by(id=ctx["vendor_id"]).first()
        assert vendor is not None
        assert vendor.name == f"Real Shop {ctx['suf']}"
        assert vendor.contact_person == "Stage3 Owner"
        assert vendor.phone == "9876543210"
        assert (vendor.gstin or "").upper() == "33AAAAA0000A1Z5"
        # Builder's external shadow supplier: hidden from public directory, no login org.
        assert vendor.is_public_directory is False
        assert vendor.lead_origin == "BUILDER_EXTERNAL"
        assert vendor.org_id is None
    finally:
        db.close()


def test_stage3_03_invalid_link_rejected():
    ctx = _setup_external_rfq()
    bad = _submit(ctx, invite_token="invalid-token-value")
    assert bad.status_code == 403, bad.text

    form = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t=invalid-token-value").json()
    assert form["can_submit"] is False


def test_stage3_04_expired_link_rejected():
    ctx = _setup_external_rfq()

    expired_jwt = sec.create_vendor_invite_token(ctx["rfq_id"], ctx["vendor_id"], ttl_seconds=-30)
    r = _submit(ctx, invite_token=expired_jwt)
    assert r.status_code == 403, r.text

    # Per-invitation link expiry in the DB with an otherwise valid (unexpired) JWT.
    db = SessionLocal()
    try:
        inv = _invitation(ctx, db)
        assert inv is not None
        inv.token_expires_at = datetime.now(timezone.utc) - timedelta(days=1)
        db.commit()
    finally:
        db.close()

    r2 = _submit(ctx)
    assert r2.status_code == 403, r2.text
    assert "expired" in r2.json()["detail"].lower()

    form = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t={ctx['token']}").json()
    assert form["can_submit"] is False
    assert "expired" in (form.get("token_warning") or "").lower()


def test_stage3_05_revoked_link_rejected():
    ctx = _setup_external_rfq()

    db = SessionLocal()
    try:
        inv = _invitation(ctx, db)
        assert inv is not None
        inv.revoked_at = datetime.now(timezone.utc)
        db.commit()
    finally:
        db.close()

    r = _submit(ctx)
    assert r.status_code == 403, r.text
    assert "revoked" in r.json()["detail"].lower()

    form = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t={ctx['token']}").json()
    assert form["can_submit"] is False
    assert "revoked" in (form.get("token_warning") or "").lower()


def test_stage3_06_duplicate_submission_detected_as_unchanged_single_quote():
    ctx = _setup_external_rfq()
    first = _submit(ctx)
    assert first.status_code == 200, first.text
    first_data = first.json()
    assert first_data["submission_outcome"] == "created"

    second = _submit(ctx)
    assert second.status_code == 200, second.text
    second_data = second.json()
    assert second_data["submission_outcome"] == "unchanged"
    assert second_data["unchanged"] is True
    assert second_data["quote_id"] == first_data["quote_id"]
    assert second_data["quote_number"] == first_data["quote_number"]

    db = SessionLocal()
    try:
        rows = db.query(Quote).filter_by(
            rfq_id=ctx["rfq_id"], vendor_id=ctx["vendor_id"]
        ).all()
        assert len(rows) == 1
        assert rows[0].submission_outcome == "unchanged"
        assert db.query(QuoteLineItem).filter_by(quote_id=rows[0].id).count() == 1
    finally:
        db.close()


def test_stage3_07_vendor_isolation_and_rfq_scoped_links():
    ctx1 = _setup_external_rfq()

    # A valid token for vendor A cannot be paired with a different vendor id.
    mismatch = _submit(ctx1, vendor_id="vnd_other_org_999")
    assert mismatch.status_code == 403, mismatch.text

    # The signed link is scoped to its own RFQ: token for rfq1 rejected against rfq2.
    ctx2 = _setup_external_rfq()
    cross_rfq = _submit(ctx1, rfq_id=ctx2["rfq_id"], invite_token=ctx1["token"])
    assert cross_rfq.status_code == 403, cross_rfq.text

    # The public form for token A exposes only vendor A's invited identity.
    form = client.get(f"{API}/procurement/public-form/{ctx1['rfq_id']}?t={ctx1['token']}").json()
    assert form["can_submit"] is True
    assert form["invited_vendor"]["id"] == ctx1["vendor_id"]
    assert form["invited_vendor"]["id"] != ctx2["vendor_id"]


def _item(ctx, **over):
    rli = ctx["rli"]
    item = {
        "requirement_line_item_id": rli["requirement_line_item_id"],
        "material_name": rli["material_name"],
        "quantity": int(rli["quantity"]),
        "unit": rli["unit"],
        "unit_price_paise": 39000,
        "tax_rate_bps": 2800,
    }
    item.update(over)
    return item


def test_stage3_08_revision_creates_new_quote_and_preserves_history():
    ctx = _setup_external_rfq()
    first = _submit(ctx)
    assert first.status_code == 200, first.text
    first_data = first.json()
    assert first_data["submission_outcome"] == "created"
    first_id = first_data["quote_id"]
    assert int(first_data["total_paise"]) == 2521000

    second = _submit(ctx, items=[_item(ctx, unit_price_paise=36500)])
    assert second.status_code == 200, second.text
    second_data = second.json()
    assert second_data["submission_outcome"] == "revised"
    assert second_data["quote_id"] != first_id
    assert second_data["quote_number"] != first_data["quote_number"]
    # 50 * 36500 = 1825000; 28% GST = 511000; delivery 25000 -> 2361000
    assert int(second_data["total_paise"]) == 2361000

    db = SessionLocal()
    try:
        rows = (
            db.query(Quote)
            .filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["vendor_id"])
            .order_by(Quote.created_at.asc())
            .all()
        )
        assert len(rows) == 2
        by_id = {q.id: q for q in rows}
        orig = by_id[first_id]
        rev = by_id[second_data["quote_id"]]
        # Prior quotation row is preserved untouched (history, not overwritten).
        assert orig.status == "submitted"
        assert orig.submission_outcome == "created"
        assert int(orig.total_paise) == 2521000
        assert rev.status == "submitted"
        assert rev.submission_outcome == "revised"
        assert int(rev.total_paise) == 2361000
        rev_line = db.query(QuoteLineItem).filter_by(quote_id=rev.id).first()
        assert int(rev_line.unit_price_paise) == 36500
        orig_line = db.query(QuoteLineItem).filter_by(quote_id=orig.id).first()
        assert int(orig_line.unit_price_paise) == 39000

        audits = (
            db.query(AuditLog)
            .filter(AuditLog.action == "QUOTE_SUBMITTED", AuditLog.entity_id.in_([first_id, rev.id]))
            .all()
        )
        assert len(audits) == 2
        inv = _invitation(ctx, db)
        assert inv.status == "quoted"
    finally:
        db.close()

    # Replaying the latest revision unchanged is detected as unchanged and creates no third row.
    replay = _submit(ctx, items=[_item(ctx, unit_price_paise=36500)])
    assert replay.status_code == 200, replay.text
    assert replay.json()["submission_outcome"] == "unchanged"
    assert replay.json()["quote_id"] == second_data["quote_id"]
    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["vendor_id"]).count() == 2
    finally:
        db.close()

    # Builder-side comparison sees the full vendor history, lowest total first.
    buyer_h = _login()
    comp = client.get(f"{API}/procurement/quotes/compare/{ctx['rfq_id']}", headers=buyer_h)
    assert comp.status_code == 200, comp.text
    matrix = comp.json()["comparison_matrix"]
    vendor_rows = [m for m in matrix if m["vendor_id"] == ctx["vendor_id"]]
    assert len(vendor_rows) == 2
    assert {m["quote_id"] for m in vendor_rows} == {first_id, second_data["quote_id"]}
    assert int(vendor_rows[0]["total_paise"]) <= int(vendor_rows[1]["total_paise"])


def test_stage3_09_invalid_submissions_rejected_without_persisting():
    ctx = _setup_external_rfq()
    cases = [
        ({"items": [_item(ctx, unit_price_paise=-1)]}, 400),
        ({"items": [_item(ctx, quantity=0)]}, 400),
        ({"items": [_item(ctx, quantity=45)]}, 400),
        ({"items": [_item(ctx, material_name="Unrelated Material", requirement_line_item_id=None)]}, 400),
        ({"items": []}, 400),
        ({"delivery_paise": -100}, 400),
        ({"contact_phone": "12345"}, 422),
        ({"gstin": "BADGST"}, 422),
    ]
    for overrides, expected in cases:
        r = _submit(ctx, **overrides)
        assert r.status_code == expected, (overrides, r.status_code, r.text)

    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["vendor_id"]).count() == 0
        inv = _invitation(ctx, db)
        assert inv.status == "invited" or inv.status == "viewed" or inv.status != "quoted"
    finally:
        db.close()


def test_stage3_10_public_form_privacy_and_token_scope():
    ctx = _setup_external_rfq()
    other_ctx = _setup_external_rfq()
    assert _submit(ctx).status_code == 200

    form = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t={ctx['token']}")
    assert form.status_code == 200, form.text
    data = form.json()
    # Only the invited supplier identity is exposed; no competitor vendors, quotes or counts.
    assert data["invited_vendor"]["id"] == ctx["vendor_id"]
    assert data["vendors"] == []
    assert data["existing_quotes_count"] == 0
    body = form.text
    assert other_ctx["vendor_id"] not in body
    assert "invited_vendors" not in data
    assert "quote_id" not in data and "total_paise" not in data

    # Another RFQ's signed token cannot unlock this RFQ's form.
    cross = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t={other_ctx['token']}").json()
    assert cross["can_submit"] is False
    assert cross["invited_vendor"] is None

    # Builder detail endpoint for the RFQ is not publicly readable.
    unauth = client.get(f"{API}/procurement/rfqs/{ctx['rfq_id']}")
    assert unauth.status_code in (401, 403)
    unauth_compare = client.get(f"{API}/procurement/quotes/compare/{ctx['rfq_id']}")
    assert unauth_compare.status_code in (401, 403)

    # A different builder organization cannot read this RFQ or its comparison.
    suf = _suf()
    reg = client.post(
        f"{API}/auth/register",
        json=registration_payload(
            {
                "email": f"stage3_rival_{suf}@builder.test",
                "password": "BuilderPass@2026",
                "full_name": "Stage3 Rival",
                "org_name": f"Stage3 Rival Org {suf}",
                "org_type": "builder",
                "role": "buyer",
            }
        ),
    )
    assert reg.status_code == 200, reg.text
    rival_h = {"Authorization": f"Bearer {reg.json()['access_token']}"}
    assert client.get(f"{API}/procurement/rfqs/{ctx['rfq_id']}", headers=rival_h).status_code == 404
    assert client.get(f"{API}/procurement/quotes/compare/{ctx['rfq_id']}", headers=rival_h).status_code == 404


def test_public_vendor_submission_remains_open_after_first_hour_but_stops_at_exact_cutoff():
    from packages.db.models import RFQ
    ctx = _setup_external_rfq()
    now = datetime.now(timezone.utc)
    with SessionLocal() as db:
        rfq = db.get(RFQ, ctx["rfq_id"])
        rfq.created_at = (now - timedelta(hours=12)).replace(tzinfo=None)
        rfq.collection_deadline = now - timedelta(hours=11)
        rfq.collection_original_deadline = now - timedelta(hours=11)
        rfq.submission_closes_at = now + timedelta(hours=12)
        db.commit()
    form = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t={ctx['token']}")
    assert form.status_code == 200 and form.json()["can_submit"] is True
    good = _submit(ctx)
    assert good.status_code == 200, good.text
    with SessionLocal() as db:
        rfq = db.get(RFQ, ctx["rfq_id"])
        rfq.submission_closes_at = now - timedelta(seconds=1)
        db.commit()
    closed = client.get(f"{API}/procurement/public-form/{ctx['rfq_id']}?t={ctx['token']}")
    assert closed.status_code == 200 and closed.json()["can_submit"] is False
    denied = _submit(ctx, notes="Late new revision")
    assert denied.status_code == 400, denied.text
    with SessionLocal() as db:
        assert db.query(Quote).filter(Quote.rfq_id == ctx["rfq_id"]).count() == 1
