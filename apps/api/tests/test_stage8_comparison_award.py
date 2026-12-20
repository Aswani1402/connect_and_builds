"""Stage 8 — Quotation Comparison and Award tests.

Covers the builder-facing comparison matrix and award workflow against the
disposable alembic-migrated DB (no production/Neon):

  * completeness detection (missing lines) and recommendation restricted to
    complete, like-for-like, latest revisions; sorting/filtering is view-only
  * revision history: superseded quotations preserved, never recommended or
    awardable; award of latest revision records actor + audit trail
  * award permissions (buyer vs approver), cross-org isolation, invalid and
    duplicate award transitions
  * awarded-vendor WhatsApp notification status (never claims delivery from
    provider acceptance)
"""
import uuid
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.core import webhooks as wh_mod
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.models import AuditLog, PurchaseOrder, Quote, RFQ
from packages.db.session import SessionLocal

client = TestClient(app)
API = "/api/v1"
BUYER_EMAIL = "buyer@kbuilders.in"
BUYER_PASSWORD = "Buyer@Kbuild2026"
APPROVER_EMAIL = "approver@kbuilders.in"
APPROVER_PASSWORD = "Approve@Kbuild2026"

CEMENT = "OPC 53 Grade Cement"
STEEL = "TMT Steel 12mm"


@pytest.fixture(autouse=True)
def _stub_outbound_webhooks(monkeypatch):
    def _fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", _fake_post)
    yield


def _suf() -> str:
    return uuid.uuid4().hex[:8]


def _login(email: str = BUYER_EMAIL, password: str = BUYER_PASSWORD) -> dict:
    r = client.post(f"{API}/auth/login", data={"username": email, "password": password})
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _create_api_key(headers: dict):
    r = client.post(f"{API}/integrations/api-keys", json={"label": f"Stage8 {_suf()}"}, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()["api_key"]


def _setup_rfq(*, two_items: bool = True, vendor_count: int = 1):
    suf = _suf()
    builder_h = _login()
    raw_key = _create_api_key(builder_h)
    items = [{"material": CEMENT, "quantity": 50, "unit": "Bags", "specifications": "Stage8 cement"}]
    if two_items:
        items.append({"material": STEEL, "quantity": 100, "unit": "Kg", "specifications": "Stage8 steel"})
    body = {
        "builder_reference": f"ST8-{suf}",
        "delivery_location": "Stage8 Comparison Site, Nagercoil",
        "required_by": "2027-05-20",
        "title": f"Stage8 RFQ {suf}",
        "items": items,
        "external_vendors": [
            {"vendor_ref": f"EXT8-{suf}-{i}", "name": f"Stage8 Supplier {suf}-{i}"}
            for i in range(vendor_count)
        ],
    }
    resp = client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={"Authorization": f"Bearer {raw_key}", "Idempotency-Key": f"idem-st8-{suf}"},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()
    rfq_id = data["rfq_id"]
    links = []
    for link in data["quote_links"]:
        token = parse_qs(urlparse(link["signed_path"]).query)["t"][0]
        form = client.get(f"{API}/procurement/public-form/{rfq_id}?t={token}")
        assert form.status_code == 200, form.text
        links.append({
            "token": token,
            "vendor_id": link["vendor_id"],
            "vendor_ref": link.get("vendor_ref"),
            "form": form.json(),
        })
    assert len(links) == vendor_count
    return {"suf": suf, "rfq_id": rfq_id, "links": links, "builder_h": builder_h}


def _submit(link: dict, prices: dict, *, include_lines=None, **over):
    form = link["form"]
    items = []
    for li in form["line_items"]:
        name = li["material_name"]
        if include_lines is not None and name not in include_lines:
            continue
        items.append({
            "requirement_line_item_id": li["requirement_line_item_id"],
            "material_name": name,
            "quantity": int(li["quantity"]),
            "unit": li["unit"],
            "unit_price_paise": int(prices[name]),
            "tax_rate_bps": 2800,
        })
    payload = {
        "rfq_id": form["rfq_id"],
        "invite_token": link["token"],
        "payment_terms": "20 days net",
        "delivery_timeline": "Within 5 days",
        "delivery_paise": 1000,
        "notes": "Stage8 quotation",
        "vendor_name": f"Stage8 Shop {link['vendor_id']}",
        "contact_person": "Stage8 Owner",
        "contact_phone": "9876543210",
        "gstin": "33AAAAA0000A1Z5",
        "items": items,
    }
    payload.update(over)
    return client.post(f"{API}/procurement/quotes", json=payload)


def _compare(rfq_id: str, headers: dict, *, params: str = ""):
    return client.get(f"{API}/procurement/quotes/compare/{rfq_id}{params}", headers=headers)


def test_stage8_01_comparison_completeness_recommendation_and_view_only_sorting():
    ctx = _setup_rfq(two_items=True, vendor_count=3)
    v0, v1, v2 = ctx["links"]
    # v0: complete, higher price
    r0 = _submit(v0, {CEMENT: 40000, STEEL: 9000})
    assert r0.status_code == 200, r0.text
    # v1: complete, lowest total among complete quotes
    r1 = _submit(v1, {CEMENT: 38000, STEEL: 8500})
    assert r1.status_code == 200, r1.text
    # v2: incomplete (missing steel line) with an artificially low cement rate so
    # its total is lowest overall but it must never be recommended.
    r2 = _submit(v2, {CEMENT: 100}, include_lines={CEMENT})
    assert r2.status_code == 200, r2.text
    q0, q1, q2 = r0.json(), r1.json(), r2.json()

    db = SessionLocal()
    try:
        before = {
            q.id: (q.status, int(q.total_paise), int(q.subtotal_paise), int(q.tax_paise))
            for q in db.query(Quote).filter(Quote.rfq_id == ctx["rfq_id"]).all()
        }
    finally:
        db.close()

    resp = _compare(ctx["rfq_id"], ctx["builder_h"])
    assert resp.status_code == 200, resp.text
    data = resp.json()

    assert data["rfq_id"] == ctx["rfq_id"]
    assert [it["material_name"] for it in data["requirement_items"]] == [CEMENT, STEEL]
    assert data["summary"]["invited_vendors"] == 3
    assert data["summary"]["quotes_received"] == 3
    assert data["summary"]["pending_responses"] == 0

    matrix = data["comparison_matrix"]
    assert len(matrix) == 3
    totals = [int(row["total_paise"]) for row in matrix]
    assert totals == sorted(totals)
    by_id = {row["quote_id"]: row for row in matrix}

    for complete_id in (q0["quote_id"], q1["quote_id"]):
        row = by_id[complete_id]
        assert row["is_comparable"] is True
        assert row["missing_items"] == []
        assert row["unit_or_qty_mismatches"] == []
        assert row["is_latest_revision"] is True
        assert row["is_superseded"] is False
        assert row["can_award"] is True

    incomplete = by_id[q2["quote_id"]]
    assert int(incomplete["total_paise"]) < int(by_id[q1["quote_id"]]["total_paise"])
    assert incomplete["is_comparable"] is False
    assert STEEL in incomplete["missing_items"]

    rec = data["recommendation"]
    assert rec is not None
    assert rec["recommended_quote_id"] == q1["quote_id"]
    assert rec["recommended_quote_id"] != q2["quote_id"]

    # View-only sorting/filtering parameters do not change stored quotations.
    resp_view = _compare(ctx["rfq_id"], ctx["builder_h"], params="?sort=subtotal&filter=comparable")
    assert resp_view.status_code == 200, resp_view.text
    db = SessionLocal()
    try:
        after = {
            q.id: (q.status, int(q.total_paise), int(q.subtotal_paise), int(q.tax_paise))
            for q in db.query(Quote).filter(Quote.rfq_id == ctx["rfq_id"]).all()
        }
    finally:
        db.close()
    assert after == before


def test_stage8_02_superseded_revision_history_and_award_notification():
    ctx = _setup_rfq(two_items=True, vendor_count=1)
    link = ctx["links"][0]
    # Small totals (<= Rs 50,000) so the award issues the PO immediately.
    first = _submit(link, {CEMENT: 1000, STEEL: 500})
    assert first.status_code == 200, first.text
    first_data = first.json()
    revision = _submit(link, {CEMENT: 1200, STEEL: 600})
    assert revision.status_code == 200, revision.text
    rev_data = revision.json()
    assert rev_data["submission_outcome"] == "revised"
    assert rev_data["quote_id"] != first_data["quote_id"]
    # First revision is deliberately cheaper, yet superseded and must not win.
    assert int(first_data["total_paise"]) < int(rev_data["total_paise"])

    comp = _compare(ctx["rfq_id"], ctx["builder_h"])
    assert comp.status_code == 200, comp.text
    data = comp.json()
    rows = data["comparison_matrix"]
    assert len(rows) == 2
    by_id = {row["quote_id"]: row for row in rows}

    old = by_id[first_data["quote_id"]]
    new = by_id[rev_data["quote_id"]]
    assert old["is_superseded"] is True
    assert old["is_latest_revision"] is False
    assert old["can_award"] is False
    assert old["superseded_by_quote_id"] == rev_data["quote_id"]
    assert old["superseded_by_quote_number"] == rev_data["quote_number"]
    assert new["is_superseded"] is False
    assert new["is_latest_revision"] is True
    assert new["can_award"] is True
    assert new["is_comparable"] is True
    assert data["recommendation"]["recommended_quote_id"] == rev_data["quote_id"]

    approver_h = _login(APPROVER_EMAIL, APPROVER_PASSWORD)

    # Superseded quotation cannot be awarded.
    old_award = client.post(
        f"{API}/procurement/quotes/{first_data['quote_id']}/award",
        json={"notes": "Attempt old revision"},
        headers=approver_h,
    )
    assert old_award.status_code == 400, old_award.text
    assert "superseded" in old_award.json()["detail"].lower()

    db = SessionLocal()
    try:
        assert db.query(PurchaseOrder).filter(PurchaseOrder.rfq_id == ctx["rfq_id"]).count() == 0
        rfq_row = db.query(RFQ).filter(RFQ.id == ctx["rfq_id"]).first()
        assert (rfq_row.status or "").lower() != "awarded"
        old_row = db.query(Quote).filter(Quote.id == first_data["quote_id"]).first()
        assert old_row.status == "submitted"
        assert int(old_row.total_paise) == int(first_data["total_paise"])
    finally:
        db.close()

    award = client.post(
        f"{API}/procurement/quotes/{rev_data['quote_id']}/award",
        json={"notes": "Award latest revision"},
        headers=approver_h,
    )
    assert award.status_code == 200, award.text
    award_data = award.json()
    assert award_data["status"] == "success"
    assert award_data["vendor_id"] == link["vendor_id"]
    po_id = award_data["po_id"]

    # Vendor notification is best-effort and never claims delivery from provider acceptance.
    note = award_data.get("vendor_notification")
    assert isinstance(note, dict), award_data
    assert note.get("channel") == "whatsapp"
    assert note.get("status") in {"sent", "queued", "failed", "skipped"}
    assert note.get("status") != "delivered"

    db = SessionLocal()
    try:
        po = db.query(PurchaseOrder).filter(PurchaseOrder.id == po_id).first()
        assert po is not None
        assert po.quote_id == rev_data["quote_id"]
        assert po.org_id
        assert po.po_number
        rfq_row = db.query(RFQ).filter(RFQ.id == ctx["rfq_id"]).first()
        assert (rfq_row.status or "").lower() == "awarded"
        new_row = db.query(Quote).filter(Quote.id == rev_data["quote_id"]).first()
        assert (new_row.status or "").lower() == "awarded"
        old_row = db.query(Quote).filter(Quote.id == first_data["quote_id"]).first()
        assert old_row.status == "submitted"
        assert int(old_row.total_paise) == int(first_data["total_paise"])

        award_audits = (
            db.query(AuditLog)
            .filter(
                AuditLog.entity_id == po_id,
                AuditLog.action.in_(["QUOTE_AWARDED_PO_ISSUED", "QUOTE_AWARDED_PO_PENDING_APPROVAL"]),
            )
            .all()
        )
        assert len(award_audits) == 1
        assert award_audits[0].user_id is not None
        assert award_audits[0].created_at is not None
        quote_audits = (
            db.query(AuditLog)
            .filter(
                AuditLog.action == "QUOTE_SUBMITTED",
                AuditLog.entity_id.in_([first_data["quote_id"], rev_data["quote_id"]]),
            )
            .all()
        )
        assert len(quote_audits) == 2
    finally:
        db.close()

    # Duplicate award of the same quotation is rejected.
    dup = client.post(
        f"{API}/procurement/quotes/{rev_data['quote_id']}/award",
        json={"notes": "Duplicate award"},
        headers=approver_h,
    )
    assert dup.status_code == 400, dup.text


def test_stage8_03_award_permissions_isolation_and_invalid_transitions():
    ctx = _setup_rfq(two_items=True, vendor_count=1)
    link = ctx["links"][0]
    # High total (> Rs 5,00,000) -> requires builder approver role.
    submitted = _submit(link, {CEMENT: 90000, STEEL: 40000})
    assert submitted.status_code == 200, submitted.text
    quote_id = submitted.json()["quote_id"]
    assert int(submitted.json()["total_paise"]) > 5000000

    # Unauthenticated award and comparison are rejected.
    assert client.post(f"{API}/procurement/quotes/{quote_id}/award", json={}).status_code in (401, 403)
    assert _compare(ctx["rfq_id"], {}).status_code in (401, 403)

    # Buyer role cannot award quotations requiring approver authorisation.
    buyer_award = client.post(
        f"{API}/procurement/quotes/{quote_id}/award",
        json={"notes": "Buyer attempt"},
        headers=ctx["builder_h"],
    )
    assert buyer_award.status_code == 403, buyer_award.text

    # A different builder organization cannot compare or award this RFQ.
    suf = _suf()
    reg = client.post(
        f"{API}/auth/register",
        json=registration_payload({
            "email": f"stage8_rival_{suf}@builder.test",
            "password": "BuilderPass@2026",
            "full_name": "Stage8 Rival",
            "org_name": f"Stage8 Rival Org {suf}",
            "org_type": "builder",
            "role": "buyer",
        }),
    )
    assert reg.status_code == 200, reg.text
    rival_h = {"Authorization": f"Bearer {reg.json()['access_token']}"}
    assert _compare(ctx["rfq_id"], rival_h).status_code == 404
    rival_award = client.post(
        f"{API}/procurement/quotes/{quote_id}/award",
        json={"notes": "Cross-org attempt"},
        headers=rival_h,
    )
    assert rival_award.status_code == 404, rival_award.text

    db = SessionLocal()
    try:
        assert db.query(PurchaseOrder).filter(PurchaseOrder.rfq_id == ctx["rfq_id"]).count() == 0
    finally:
        db.close()

    # Invalid transition: withdrawn quotation cannot be awarded.
    ctx2 = _setup_rfq(two_items=False, vendor_count=1)
    sub2 = _submit(ctx2["links"][0], {CEMENT: 2000})
    assert sub2.status_code == 200, sub2.text
    quote2_id = sub2.json()["quote_id"]
    db = SessionLocal()
    try:
        row = db.query(Quote).filter(Quote.id == quote2_id).first()
        row.status = "withdrawn"
        db.commit()
    finally:
        db.close()
    approver_h = _login(APPROVER_EMAIL, APPROVER_PASSWORD)
    withdrawn_award = client.post(
        f"{API}/procurement/quotes/{quote2_id}/award",
        json={"notes": "Withdrawn attempt"},
        headers=approver_h,
    )
    assert withdrawn_award.status_code == 400, withdrawn_award.text
    db = SessionLocal()
    try:
        assert db.query(PurchaseOrder).filter(PurchaseOrder.rfq_id == ctx2["rfq_id"]).count() == 0
    finally:
        db.close()
