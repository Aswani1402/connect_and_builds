"""Stage 2 — Quotation submission lifecycle completion.

Verifies initial submission, unchanged detection, quotation revisions, history,
persisted submission outcomes, integration event emission/deduplication and
vendor/public-link privacy against the disposable test database.
"""
import json
import uuid
from datetime import date, timedelta
from urllib.parse import parse_qs, urlparse

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core import webhooks as wh_mod
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import (
    AuditLog,
    ExternalVendorReference,
    Quote,
    QuoteLineItem,
    RFQVendorInvitation,
    Vendor,
    WebhookDelivery,
)

client = TestClient(app)
API = "/api/v1"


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


def _register_builder(suf: str) -> dict:
    payload = registration_payload({
        "email": f"st2_{suf}@builder.test",
        "password": "BuilderPass@2026",
        "full_name": "Stage2 Builder Owner",
        "org_name": f"Stage2 Builder {suf}",
        "org_type": "builder",
        "role": "buyer",
    })
    r = client.post(f"{API}/auth/register", json=payload)
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _register_vendor(suf: str):
    email = f"st2v_{suf}@example.com"
    r = client.post(
        f"{API}/auth/register",
        json=registration_payload({
            "email": email,
            "password": "VendorPass@2026",
            "full_name": "Stage2 Vendor Rep",
            "phone": f"98426{uuid.uuid4().int % 100000:05d}",
            "business_name": f"Stage2 Platform Traders {suf}",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "Stage2 Market Street, Nagercoil",
            "gstin": "33BBBBB0000B1Z5",
            "org_type": "vendor",
        }),
    )
    assert r.status_code == 200, r.text
    login = client.post(f"{API}/auth/login", data={"username": email, "password": "VendorPass@2026"})
    assert login.status_code == 200, login.text
    headers = {"Authorization": f"Bearer {login.json()['access_token']}"}
    me = client.get(f"{API}/vendors/me", headers=headers)
    assert me.status_code == 200, me.text
    vendor_id = me.json()["id"]
    db = SessionLocal()
    try:
        v = db.query(Vendor).filter_by(id=vendor_id).first()
        v.is_verified = True
        v.verification_status = "verified"
        v.is_public_directory = True
        db.commit()
    finally:
        db.close()
    return headers, vendor_id


def _setup_ctx(*, with_platform: bool = True, external_item_id=None):
    suf = _suf()
    buyer_h = _register_builder(suf)
    key_resp = client.post(f"{API}/integrations/api-keys", json={"label": f"Stage2 {suf}"}, headers=buyer_h)
    assert key_resp.status_code == 200, key_resp.text
    raw_key = key_resp.json()["api_key"]
    wh_resp = client.put(
        f"{API}/integrations/webhook",
        json={
            "url": f"https://example.com/hooks/st2-{suf}",
            "subscribed_events": ["rfq.created", "quote.received", "rfq.completed"],
            "is_enabled": True,
        },
        headers=buyer_h,
    )
    assert wh_resp.status_code == 200, wh_resp.text

    platform_h = platform_vendor_id = None
    if with_platform:
        platform_h, platform_vendor_id = _register_vendor(suf)

    body = {
        "builder_reference": f"ST2-{suf}",
        "delivery_location": "Stage2 Quote Site, Nagercoil",
        "required_by": "2027-06-15",
        "title": f"Stage2 RFQ {suf}",
        "items": [{"material": "OPC 53 Grade Cement", "quantity": 50, "unit": "Bags", "specifications": "st2"}],
        "external_vendors": [{"vendor_ref": f"EXT-{suf}", "name": f"Stage2 External Supplier {suf}"}],
    }
    if external_item_id is not None:
        body["items"][0]["external_item_id"] = external_item_id
    if platform_vendor_id:
        body["nanjil_vendor_ids"] = [platform_vendor_id]
    r = client.post(
        f"{API}/integrations/requirements",
        json=body,
        headers={"Authorization": f"Bearer {raw_key}", "Idempotency-Key": f"idem-st2-{suf}"},
    )
    assert r.status_code == 200, r.text
    data = r.json()
    links = data["quote_links"]

    def _link(source: str):
        return next(l for l in links if l["vendor_source"] == source)

    ext_link = _link("external")
    ext_token = parse_qs(urlparse(ext_link["signed_path"]).query)["t"][0]
    form = client.get(f"{API}/procurement/public-form/{data['rfq_id']}?t={ext_token}")
    assert form.status_code == 200, form.text
    form_data = form.json()
    line = form_data["line_items"][0]
    ctx = {
        "suf": suf,
        "buyer_h": buyer_h,
        "api_h": {"Authorization": f"Bearer {raw_key}"},
        "created": data,
        "rfq_id": data["rfq_id"],
        "ext_vendor_id": ext_link["vendor_id"],
        "ext_ref": ext_link.get("external_vendor_ref") or f"EXT-{suf}",
        "ext_token": ext_token,
        "line": line,
        "public_form": form_data,
        "platform_h": platform_h,
        "platform_vendor_id": platform_vendor_id,
    }
    if platform_vendor_id:
        plat_link = _link("nanjilbuilds")
        ctx["platform_token"] = parse_qs(urlparse(plat_link["signed_path"]).query)["t"][0]
        pform = client.get(f"{API}/procurement/public-form/{data['rfq_id']}?t={ctx['platform_token']}")
        assert pform.status_code == 200, pform.text
        ctx["platform_line"] = pform.json()["line_items"][0]
    return ctx


def _quote_payload(ctx: dict, *, token: str, line: dict, price: int = 39000, **over) -> dict:
    payload = {
        "rfq_id": ctx["rfq_id"],
        "invite_token": token,
        "payment_terms": "20 days net",
        "delivery_timeline": "Within 3 days",
        "delivery_paise": 25000,
        "notes": "Stage2 lifecycle quote",
        "business_name": f"Stage2 External Supplier {ctx['suf']}",
        "contact_person": "Stage2 Shop Owner",
        "phone": "9876543210",
        "gstin": "33AAAAA0000A1Z5",
        "items": [{
            "requirement_line_item_id": line["requirement_line_item_id"],
            "material_name": line["material_name"],
            "quantity": int(line["quantity"]),
            "unit": line["unit"],
            "unit_price_paise": price,
            "tax_rate_bps": 2800,
        }],
    }
    payload.update(over)
    return payload


def _quote_events(captured, rfq_id: str):
    return [
        p for p in captured
        if isinstance(p.get("json"), dict)
        and p["json"].get("event") == "quote.received"
        and p["json"].get("rfq_id") == rfq_id
    ]


def _deliveries(quote_id: str):
    db = SessionLocal()
    try:
        return db.query(WebhookDelivery).filter_by(event_type="quote.received", entity_id=quote_id).all()
    finally:
        db.close()


def test_stage2_outcomes_created_unchanged_revised_and_history(captured):
    ctx = _setup_ctx(with_platform=False)
    rfq_id = ctx["rfq_id"]
    token, line = ctx["ext_token"], ctx["line"]
    payload_a = _quote_payload(ctx, token=token, line=line, price=39000)

    # created
    first = client.post(f"{API}/procurement/quotes", json=payload_a)
    assert first.status_code == 200, first.text
    d1 = first.json()
    assert d1["submission_outcome"] == "created"
    assert d1["revision_number"] == 1
    assert d1["previous_quote_id"] is None
    q1 = d1["quote_id"]
    assert _deliveries(q1)[0].event_id.startswith(f"evt_quote_{q1}")
    events = _quote_events(captured, rfq_id)
    assert len(events) == 1
    assert events[0]["json"]["quote"]["submission_outcome"] == "created"

    db = SessionLocal()
    try:
        row = db.query(Quote).filter_by(id=q1).first()
        assert row.submission_outcome == "created"
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=ctx["ext_vendor_id"]).count() == 1
        assert db.query(QuoteLineItem).filter_by(quote_id=q1).count() == 1
        audit = db.query(AuditLog).filter_by(action="QUOTE_SUBMITTED", entity_id=q1).all()
        assert len(audit) == 1
        assert audit[0].details and json.loads(audit[0].details).get("submission_outcome") == "created"
    finally:
        db.close()

    # unchanged exact replay: same quote, persisted outcome, audit, no new row/event
    dup = client.post(f"{API}/procurement/quotes", json=payload_a)
    assert dup.status_code == 200, dup.text
    du = dup.json()
    assert du["submission_outcome"] == "unchanged"
    assert du["unchanged"] is True
    assert du["quote_id"] == q1
    assert du["quote_number"] == d1["quote_number"]
    assert int(du["total_paise"]) == int(d1["total_paise"])
    assert len(_quote_events(captured, rfq_id)) == 1
    assert len(_deliveries(q1)) == 1
    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=ctx["ext_vendor_id"]).count() == 1
        assert db.query(Quote).filter_by(id=q1).first().submission_outcome == "unchanged"
        unchanged_audits = db.query(AuditLog).filter_by(
            action="QUOTE_SUBMISSION_UNCHANGED", entity_id=q1
        ).all()
        assert len(unchanged_audits) == 1
        assert db.query(AuditLog).filter_by(action="QUOTE_SUBMITTED", entity_id=q1).count() == 1
    finally:
        db.close()

    # revised submission creates a new immutable quote row
    payload_b = _quote_payload(ctx, token=token, line=line, price=37500)
    rev = client.post(f"{API}/procurement/quotes", json=payload_b)
    assert rev.status_code == 200, rev.text
    dr = rev.json()
    assert dr["submission_outcome"] == "revised"
    assert dr["revision_number"] == 2
    assert dr["previous_quote_id"] == q1
    q2 = dr["quote_id"]
    assert q2 != q1
    assert len(_quote_events(captured, rfq_id)) == 2
    assert len(_deliveries(q2)) == 1
    db = SessionLocal()
    try:
        rows = db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=ctx["ext_vendor_id"]).order_by(Quote.created_at.asc()).all()
        assert len(rows) == 2
        orig = db.query(Quote).filter_by(id=q1).first()
        latest = db.query(Quote).filter_by(id=q2).first()
        assert int(orig.total_paise) == int(d1["total_paise"])
        assert orig.status == "submitted"
        assert latest.submission_outcome == "revised"
        assert int(latest.total_paise) == int(dr["total_paise"]) < int(d1["total_paise"])
        inv = db.query(RFQVendorInvitation).filter_by(rfq_id=rfq_id, vendor_id=ctx["ext_vendor_id"]).first()
        assert inv.status == "quoted"
    finally:
        db.close()

    # A -> B -> A must create a new revision, never collide with the original fingerprint
    again = client.post(f"{API}/procurement/quotes", json=payload_a)
    assert again.status_code == 200, again.text
    da = again.json()
    assert da["submission_outcome"] == "revised"
    assert da["revision_number"] == 3
    assert da["previous_quote_id"] == q2
    q3 = da["quote_id"]
    assert q3 not in {q1, q2}
    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=ctx["ext_vendor_id"]).count() == 3
        assert db.query(Quote).filter_by(id=q3).first().submission_outcome == "revised"
    finally:
        db.close()
    assert len(_quote_events(captured, rfq_id)) == 3
    assert len(_deliveries(q3)) == 1

    # Replaying the current latest revision unchanged is unchanged again
    same_latest = client.post(f"{API}/procurement/quotes", json=payload_a)
    assert same_latest.status_code == 200, same_latest.text
    assert same_latest.json()["submission_outcome"] == "unchanged"
    assert same_latest.json()["quote_id"] == q3
    assert len(_quote_events(captured, rfq_id)) == 3
    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=rfq_id, vendor_id=ctx["ext_vendor_id"]).count() == 3
    finally:
        db.close()


def test_stage2_platform_vendor_quote_history_and_public_privacy(captured):
    ctx = _setup_ctx(with_platform=True)
    rfq_id = ctx["rfq_id"]
    token = ctx["platform_token"]
    line = ctx["platform_line"]

    payload = {
        "rfq_id": rfq_id,
        "invite_token": token,
        "payment_terms": "30 days net",
        "delivery_timeline": "Within 2 days",
        "delivery_paise": 20000,
        "items": [{
            "requirement_line_item_id": line["requirement_line_item_id"],
            "material_name": line["material_name"],
            "quantity": int(line["quantity"]),
            "unit": line["unit"],
            "unit_price_paise": 40000,
            "tax_rate_bps": 2800,
        }],
    }
    first = client.post(f"{API}/procurement/quotes", json=payload)
    assert first.status_code == 200, first.text
    q1 = first.json()["quote_id"]
    payload2 = dict(payload, items=[dict(payload["items"][0], unit_price_paise=40500)])
    second = client.post(f"{API}/procurement/quotes", json=payload2)
    assert second.status_code == 200, second.text
    q2 = second.json()["quote_id"]
    dup = client.post(f"{API}/procurement/quotes", json=payload2)
    assert dup.status_code == 200, dup.text
    assert dup.json()["submission_outcome"] == "unchanged"

    hist = client.get(f"{API}/vendors/me/quotes", headers=ctx["platform_h"])
    assert hist.status_code == 200, hist.text
    rows = [r for r in hist.json() if r["rfq_id"] == rfq_id]
    assert len(rows) == 2
    by_id = {r["id"]: r for r in rows}
    assert by_id[q1]["submission_outcome"] in {"created", "revised"}
    assert by_id[q2]["submission_outcome"] == "unchanged"
    assert {by_id[q1]["revision_number"], by_id[q2]["revision_number"]} == {1, 2}

    # Public form keeps supplier identity scoped and never leaks builder private contact fields
    form = ctx["public_form"]
    iv = form["invited_vendor"]
    assert iv["id"] == ctx["ext_vendor_id"]
    assert iv["vendor_source"] == "external"
    assert iv["external_vendor_ref"] == ctx["ext_ref"]
    serialized = json.dumps(form)
    for forbidden in ("builder@", "Buyer@Kbuild", "buyer_phone", "builder_phone", "builder_email"):
        assert forbidden not in serialized

    # External vendor shadow row and mapping exist without duplicate vendors
    db = SessionLocal()
    try:
        ext_rows = db.query(Vendor).filter_by(id=ctx["ext_vendor_id"]).all()
        assert len(ext_rows) == 1
        assert ext_rows[0].org_id is None
        ref = db.query(ExternalVendorReference).filter_by(shadow_vendor_id=ctx["ext_vendor_id"]).first()
        assert ref is not None
    finally:
        db.close()

    events = _quote_events(captured, rfq_id)
    assert len(events) == 2
    for ev in events:
        summary = (ev["json"].get("rfq") or {}).get("comparison_summary") or ev["json"].get("comparison_summary")
        if summary is not None:
            assert set(summary.keys()) == {"quotes_count"}
            assert "ranked_quotes" not in json.dumps(ev["json"])
            assert "recommendation" not in json.dumps(ev["json"])


def test_stage2_external_identity_aliases_validation_and_verified_guard():
    ctx = _setup_ctx(with_platform=False)
    token, line = ctx["ext_token"], ctx["line"]

    # Missing identity fields rejected before persistence
    missing = _quote_payload(ctx, token=token, line=line)
    missing.pop("business_name")
    r = client.post(f"{API}/procurement/quotes", json=missing)
    assert r.status_code == 400, r.text

    # Alias fields (business_name/vendor_name, phone/contact_phone) accepted and persisted
    alias_payload = _quote_payload(
        ctx,
        token=token,
        line=line,
        business_name=f"Alias Shop {ctx['suf']}",
        contact_person="Alias Contact",
        phone="9812345678",
    )
    ok = client.post(f"{API}/procurement/quotes", json=alias_payload)
    assert ok.status_code == 200, ok.text
    db = SessionLocal()
    try:
        v = db.query(Vendor).filter_by(id=ctx["ext_vendor_id"]).first()
        assert v.name == f"Alias Shop {ctx['suf']}"
        assert v.contact_person == "Alias Contact"
        assert v.phone == "9812345678"
    finally:
        db.close()

    # Invalid money/date/line values rejected
    cases = [
        (_quote_payload(ctx, token=token, line=line, price=39500, items=[dict(_quote_payload(ctx, token=token, line=line)["items"][0], tax_rate_bps=10001)]), 400),
        (_quote_payload(ctx, token=token, line=line, price=39500, items=[_quote_payload(ctx, token=token, line=line)["items"][0], _quote_payload(ctx, token=token, line=line)["items"][0]]), 400),
        (_quote_payload(ctx, token=token, line=line, price=39500, valid_until=(date.today() - timedelta(days=1)).isoformat()), 400),
        (_quote_payload(ctx, token=token, line=line, price=39500, phone="123"), 422),
        (_quote_payload(ctx, token=token, line=line, price=39500, gstin="BADGST"), 422),
    ]
    for payload, expected in cases:
        resp = client.post(f"{API}/procurement/quotes", json=payload)
        assert resp.status_code == expected, (resp.status_code, resp.text, payload)
    db = SessionLocal()
    try:
        assert db.query(Quote).filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["ext_vendor_id"]).count() == 1
    finally:
        db.close()

    # Verified external supplier cannot directly change business name or phone
    db = SessionLocal()
    try:
        v = db.query(Vendor).filter_by(id=ctx["ext_vendor_id"]).first()
        v.is_verified = True
        v.verification_status = "verified"
        db.commit()
    finally:
        db.close()
    changed = _quote_payload(
        ctx,
        token=token,
        line=line,
        price=39500,
        phone="9899999999",
        business_name="Changed Verified Shop",
    )
    resp = client.post(f"{API}/procurement/quotes", json=changed)
    assert resp.status_code == 409, resp.text
    db = SessionLocal()
    try:
        v = db.query(Vendor).filter_by(id=ctx["ext_vendor_id"]).first()
        assert v.name == f"Alias Shop {ctx['suf']}"
        assert v.phone == "9812345678"
        assert db.query(Quote).filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["ext_vendor_id"]).count() == 1
        rej = db.query(AuditLog).filter_by(
            action="VENDOR_IDENTITY_CHANGE_REJECTED", entity_id=ctx["ext_vendor_id"]
        ).all()
        assert len(rej) >= 1
    finally:
        db.close()

    # Cross-vendor isolation: token cannot be combined with another vendor id
    other = _quote_payload(ctx, token=token, line=line, price=39600, vendor_id="vnd_other_999")
    assert client.post(f"{API}/procurement/quotes", json=other).status_code == 403


def test_vendor_history_notes_and_line_failure_rollback(captured, monkeypatch):
    from sqlalchemy import event
    from packages.db.session import get_db
    from packages.db.models import QuoteLineItem, RFQVendorInvitation

    ctx = _setup_ctx(with_platform=False)
    body = _quote_payload(ctx, token=ctx["ext_token"], line=ctx["line"])
    path = f"{API}/procurement/quotes"
    form = f"{API}/procurement/public-form/{ctx['rfq_id']}?t={ctx['ext_token']}"
    first = client.post(path, json=body)
    assert first.status_code == 200
    body["notes"] = "Updated handling instructions"
    second = client.post(path, json=body)
    assert second.json()["revision_number"] == 2
    history = client.get(form).json()
    assert [q["revision_number"] for q in history["revisions"]] == [2, 1]
    assert history["last_notes"] == body["notes"]
    assert client.get(form.split("?")[0]).json().get("revisions", []) == []

    override = app.dependency_overrides[get_db]

    def _open_db():
        gen = override()
        db = next(gen)
        return gen, db

    def _close_db(gen):
        try:
            next(gen)
        except StopIteration:
            pass
        except Exception:
            try:
                gen.close()
            except Exception:
                pass

    # Snapshot state before the failing request.
    snap_gen, snap_db = _open_db()
    try:
        quote_ids_before = [q.id for q in snap_db.query(Quote).filter_by(rfq_id=ctx["rfq_id"]).all()]
        line_count_before = snap_db.query(QuoteLineItem).filter(QuoteLineItem.quote_id.in_(quote_ids_before)).count()
        inv = snap_db.query(RFQVendorInvitation).filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["platform_vendor_id"]).first()
        inv_snapshot = {
            "status": getattr(inv, "status", None),
            "quoted_at": getattr(inv, "quoted_at", None),
            "quote_submitted_at": getattr(inv, "quote_submitted_at", None),
            "quote_revision": getattr(inv, "quote_revision", None),
            "updated_at": getattr(inv, "updated_at", None),
        }
    finally:
        snap_db.close()
        _close_db(snap_gen)

    # Attach failure hook to the actual request engine.
    hook_gen, hook_db = _open_db()
    engine = hook_db.get_bind()

    def fail_lines(conn, cursor, statement, parameters, context, many):
        if statement.lower().startswith("insert into quote_line_items"):
            raise RuntimeError("line persistence failure")

    event.listen(engine, "before_cursor_execute", fail_lines)
    try:
        body["items"][0]["remarks"] = "Revised handling"
        response = TestClient(app, raise_server_exceptions=False).post(path, json=body)
        assert response.status_code == 500
    finally:
        event.remove(engine, "before_cursor_execute", fail_lines)
        hook_db.close()
        _close_db(hook_gen)

    # Verify rollback using a fresh session from the same override.
    verify_gen, verify_db = _open_db()
    try:
        quotes_after = verify_db.query(Quote).filter_by(rfq_id=ctx["rfq_id"]).all()
        assert len(quotes_after) == 2
        quote_ids_after = [q.id for q in quotes_after]
        assert verify_db.query(QuoteLineItem).filter(QuoteLineItem.quote_id.in_(quote_ids_after)).count() == line_count_before
        inv_after = verify_db.query(RFQVendorInvitation).filter_by(rfq_id=ctx["rfq_id"], vendor_id=ctx["platform_vendor_id"]).first()
        assert {
            "status": getattr(inv_after, "status", None),
            "quoted_at": getattr(inv_after, "quoted_at", None),
            "quote_submitted_at": getattr(inv_after, "quote_submitted_at", None),
            "quote_revision": getattr(inv_after, "quote_revision", None),
            "updated_at": getattr(inv_after, "updated_at", None),
        } == inv_snapshot
    finally:
        verify_db.close()
        _close_db(verify_gen)

    assert len(_quote_events(captured, ctx["rfq_id"])) == 2
    assert client.post(path, json=body).json()["revision_number"] == 3

def test_amal_external_item_reference_and_vendor_revisions(captured):
    ctx = _setup_ctx(with_platform=False, external_item_id="AMAL-ITEM-01")
    auth, old = ctx["api_h"], ctx["rfq_id"]
    first = ctx["created"]["items"][0]
    assert first["external_item_id"] == "AMAL-ITEM-01"
    assert first["requirement_line_item_id"]
    assert first["rfq_line_item_id"]
    for rate in (10003, 10000):
        payload = _quote_payload(ctx, token=ctx["ext_token"], line=ctx["line"], price=rate)
        if rate == 10003:
            payload["items"][0]["external_item_id"] = "UNTRUSTED"
            assert client.post(f"{API}/procurement/quotes", json=payload).status_code == 422
            payload["items"][0].pop("external_item_id")
        res = client.post(f"{API}/procurement/quotes", json=payload)
        assert res.status_code == 200, res.text
    compare = client.get(f"{API}/integrations/rfqs/{old}/quotes", headers=auth).json()
    assert len(compare["comparison_matrix"]) == 2
    latest = next(q for q in compare["comparison_matrix"] if q["is_latest_revision"])
    assert latest["revision_number"] == 2
    for q in compare["comparison_matrix"]:
        assert q["items"][0]["external_item_id"] == "AMAL-ITEM-01"
        assert q["items"][0]["rfq_line_item_id"] == first["rfq_line_item_id"]
    events = _quote_events(captured, old)
    assert len(events) == 2
    for event in events:
        assert event["json"]["quote"]["items"][0]["external_item_id"] == "AMAL-ITEM-01"
    assert events[-1]["json"]["quote"]["revision_number"] == 2
    bad = client.post(f"{API}/integrations/rfqs/{old}/revise", json={"items":[{"material":"OPC 53 Grade Cement","quantity":55,"unit":"Bags"}]}, headers=auth)
    assert bad.status_code == 422
    reuse = client.post(f"{API}/integrations/rfqs/{old}/revise", json={}, headers=auth)
    assert reuse.status_code == 200, reuse.text
    reused = reuse.json()["items"][0]
    assert reused["external_item_id"] == first["external_item_id"]
    assert reused["requirement_line_item_id"] == first["requirement_line_item_id"]
    assert reused["rfq_line_item_id"] != first["rfq_line_item_id"]
    new = client.post(f"{API}/integrations/rfqs/{reuse.json()['rfq_id']}/revise", json={"items":[{"external_item_id":"AMAL-ITEM-01","material":"OPC 53 Grade Cement","quantity":55,"unit":"Bags"}]}, headers=auth)
    assert new.status_code == 200, new.text
    revised = new.json()["items"][0]
    assert revised["external_item_id"] == first["external_item_id"]
    assert revised["quantity"] == 55
    assert revised["requirement_line_item_id"] != first["requirement_line_item_id"]
    assert client.get(f"{API}/integrations/rfqs/{old}",headers=auth).json()["items"][0]["quantity"] == 50
