import hashlib
import hmac
import json
import uuid
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient

from apps.api.src.core import webhooks as wh_mod
from apps.api.src.main import app
from packages.db.models import ExternalVendorReference, PurchaseOrder, RFQ, Vendor, WebhookDelivery, WebhookEndpoint
from packages.db.session import SessionLocal
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _login(email: str, password: str) -> dict:
    resp = client.post("/api/v1/auth/login", data={"username": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def test_builder_integration_end_to_end_lifecycle(monkeypatch):
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    approver_h = _login("approver@kbuilders.in", "Approve@Kbuild2026")
    reg_v = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"vnd_int_{suf}@example.com",
            "password": "VendorPass!2026",
            "full_name": f"Vendor Check {suf}",
            "org_name": f"Vendor Org {suf}",
            "role": "vendor_admin",
            "phone": f"98422{uuid.uuid4().int % 100000:05d}",
        }),
    )
    assert reg_v.status_code == 200, reg_v.text
    vendor_h = {"Authorization": f"Bearer {reg_v.json()['access_token']}"}

    # Vendor accounts cannot manage builder integrations (403)
    assert client.get("/api/v1/integrations/config", headers=vendor_h).status_code == 403

    # Step 1: Builder configures integration & creates an API key
    cfg_resp = client.get("/api/v1/integrations/config", headers=buyer_h)
    assert cfg_resp.status_code == 200, cfg_resp.text
    assert cfg_resp.json()["integration"]["is_enabled"] is True

    patch_resp = client.patch(
        "/api/v1/integrations/config",
        json={"provider": "amal", "display_name": f"Amal Production Link {suf}", "is_enabled": True},
        headers=buyer_h,
    )
    assert patch_resp.status_code == 200
    assert patch_resp.json()["provider"] == "amal"

    key_resp = client.post("/api/v1/integrations/api-keys", json={"label": f"Amal Primary {suf}"}, headers=buyer_h)
    assert key_resp.status_code == 200, key_resp.text
    raw_api_key = key_resp.json()["api_key"]
    key_id = key_resp.json()["id"]
    # Local/test environments must not mint production-looking keys.
    assert raw_api_key.startswith("nb_test_")
    assert not raw_api_key.startswith("nb_live_")

    # Verify webhook configuration encrypts secret at rest and signs test payloads
    captured_posts = []
    mock_status = {"code": 200, "body": "ok"}

    def fake_post(url: str, body_bytes: bytes, headers: dict, timeout: float = 5.0):
        captured_posts.append({
            "url": url,
            "raw_body": body_bytes,
            "json": json.loads(body_bytes.decode("utf-8")),
            "headers": headers,
        })
        return mock_status["code"], mock_status["body"]

    monkeypatch.setattr(wh_mod, "http_post_transport", fake_post)

    wh_resp = client.put(
        "/api/v1/integrations/webhook",
        json={
            "url": f"https://example.com/webhooks/nanjil/{suf}",
            "subscribed_events": ["rfq.created", "quote.received", "rfq.completed"],
            "is_enabled": True,
        },
        headers=buyer_h,
    )
    assert wh_resp.status_code == 200, wh_resp.text
    wh_secret = wh_resp.json()["signing_secret"]
    assert wh_secret and wh_secret.startswith("whsec_")
    ep_id = wh_resp.json()["id"]

    db = SessionLocal()
    try:
        ep_row = db.query(WebhookEndpoint).filter(WebhookEndpoint.id == ep_id).first()
        assert ep_row.signing_secret_encrypted.startswith("fernet_v1:")
        from apps.api.src.core.webhooks import decrypt_webhook_secret
        assert decrypt_webhook_secret(ep_row.signing_secret_encrypted) == wh_secret
        assert wh_secret not in ep_row.signing_secret_encrypted
    finally:
        db.close()

    test_wh_resp = client.post("/api/v1/integrations/webhook/test", headers=buyer_h)
    assert test_wh_resp.status_code == 200
    assert len(captured_posts) == 1
    sig_hdr = captured_posts[-1]["headers"]["X-Nanjil-Signature"]
    ts_hdr = captured_posts[-1]["headers"]["X-Nanjil-Timestamp"]
    for suffix in ("Signature", "Timestamp", "Event", "Event-Id"):
        assert captured_posts[-1]["headers"][f"X-ConnectAndBuilds-{suffix}"] == captured_posts[-1]["headers"][f"X-Nanjil-{suffix}"]
    expected_sig = "sha256=" + hmac.new(
        wh_secret.encode("utf-8"),
        f"{ts_hdr}.".encode("utf-8") + captured_posts[-1]["raw_body"],
        hashlib.sha256,
    ).hexdigest()
    assert sig_hdr == expected_sig

    # Step 2: Inbound requirement via API key -> creates Requirement + RFQ (NO PurchaseOrder!)
    dir_vendor = client.get("/api/v1/vendors?limit=1").json()["items"][0]
    api_headers = {"Authorization": f"Bearer {raw_api_key}", "Idempotency-Key": f"idem-{suf}-01"}
    req_body = {
        "builder_reference": f"AMAL-PR-{suf}",
        "project": {"code": "PRJ-NGL-001"},
        "title": f"Foundation Batch {suf}",
        "delivery_location": "Plot 12, Asaripallam Road, Nagercoil",
        "required_by": "2026-12-28",
        "items": [
            {"material": "OPC 53 Grade Cement", "quantity": 120, "unit": "Bags", "specifications": "Fresh batch"}
        ],
        "nanjil_vendor_ids": [dir_vendor["id"]],
        "external_vendors": [{"vendor_ref": f"EXT-V-{suf}", "name": f"Amal Regular Steel Supplier {suf}"}],
    }
    in_resp = client.post("/api/v1/integrations/requirements", json=req_body, headers=api_headers)
    assert in_resp.status_code == 200, in_resp.text
    in_data = in_resp.json()
    rfq_id = in_data["rfq_id"]
    assert in_data["status"] == "rfq_created"
    assert in_data["revision"] == 1
    assert in_data["invited_vendors_count"] == 2

    try:
        # Confirm zero automatic PO was created
        db = SessionLocal()
        try:
            assert db.query(PurchaseOrder).filter(PurchaseOrder.rfq_id == rfq_id).count() == 0
            # Confirm external shadow vendor is hidden from public directory
            shadow_v = db.query(Vendor).filter(Vendor.name == f"Amal Regular Steel Supplier {suf}").first()
            assert shadow_v is not None
            assert shadow_v.is_public_directory is False
        finally:
            db.close()

        pub_vendors = client.get(f"/api/v1/vendors?q=Amal Regular Steel Supplier {suf}").json()["items"]
        assert pub_vendors == []

        # Verify rfq.created webhook fired with signed links for both internal & external vendor
        rfq_created_evt = next((p["json"] for p in captured_posts if p["json"]["event"] == "rfq.created"), None)
        assert rfq_created_evt is not None
        assert rfq_created_evt["builder_reference"] == f"AMAL-PR-{suf}"
        assert len(rfq_created_evt["quote_links"]) == 2
        ext_link = next(l for l in rfq_created_evt["quote_links"] if l["vendor_source"] == "external")
        ext_token = parse_qs(urlparse(ext_link["signed_path"]).query)["t"][0]

        # Idempotency replay with same payload returns identical result; altered payload returns 409 Conflict
        replay_resp = client.post("/api/v1/integrations/requirements", json=req_body, headers=api_headers)
        assert replay_resp.status_code == 200
        assert replay_resp.json()["rfq_id"] == rfq_id

        altered = dict(req_body, delivery_location="Different Site Address")
        conflict_resp = client.post("/api/v1/integrations/requirements", json=altered, headers=api_headers)
        assert conflict_resp.status_code == 409

        # Step 3: Quote tampering rejection (vendor tries changing quantity or unit)
        rfq_form = client.get(f"/api/v1/procurement/public-form/{rfq_id}?t={ext_token}").json()
        assert rfq_form["can_submit"] is True
        rli_id = rfq_form["line_items"][0]["requirement_line_item_id"]

        tamper_qty = client.post(
            "/api/v1/procurement/quotes",
            json={
                "rfq_id": rfq_id,
                "invite_token": ext_token,
                "payment_terms": "30 days",
                "delivery_timeline": "2 days",
                "delivery_paise": 50000,
                "items": [{
                    "requirement_line_item_id": rli_id,
                    "material_name": "OPC 53 Grade Cement",
                    "quantity": 999,
                    "unit": "Bags",
                    "unit_price_paise": 38500,
                    "tax_rate_bps": 2800,
                }],
            },
        )
        assert tamper_qty.status_code == 400
        assert "locked" in tamper_qty.json()["detail"].lower()

        # Step 4: Valid quote with brand & delivery_timeline -> triggers IMMEDIATE quote.received webhook
        valid_q = client.post(
            "/api/v1/procurement/quotes",
            json={
                "rfq_id": rfq_id,
                "invite_token": ext_token,
                "business_name": f"Amal Regular Steel Supplier {suf}",
                "contact_person": f"Vendor Contact {suf}",
                "contact_phone": "9842100000",
                "payment_terms": "30 days",
                "delivery_timeline": "Within 48 hours",
                "delivery_paise": 50000,
                "items": [{
                    "requirement_line_item_id": rli_id,
                    "material_name": "OPC 53 Grade Cement",
                    "brand": "Ramco Supergrade",
                    "quantity": 120,
                    "unit": "Bags",
                    "unit_price_paise": 38500,
                    "tax_rate_bps": 2800,
                }],
            },
        )
        assert valid_q.status_code == 200, valid_q.text
        quote_id = valid_q.json()["quote_id"]

        quote_evt = next((p["json"] for p in captured_posts if p["json"]["event"] == "quote.received"), None)
        assert quote_evt is not None
        assert quote_evt["quote"]["delivery_timeline"] == "Within 48 hours"
        assert quote_evt["quote"]["items"][0]["brand"] == "Ramco Supergrade"
        assert quote_evt["comparison_summary"]["quotes_count"] == 1

        # Confirm still ZERO automatic PO after quote received
        db = SessionLocal()
        try:
            assert db.query(PurchaseOrder).filter(PurchaseOrder.rfq_id == rfq_id).count() == 0
        finally:
            db.close()

        # Step 5: Webhook failure schedules retry & manual retry succeeds
        mock_status["code"] = 500
        mock_status["body"] = "upstream error"
        close_resp = client.post(f"/api/v1/procurement/rfqs/{rfq_id}/close", headers=buyer_h)
        assert close_resp.status_code == 200, close_resp.text

        db = SessionLocal()
        try:
            failed_deliv = (
                db.query(WebhookDelivery)
                .filter(WebhookDelivery.entity_id == rfq_id, WebhookDelivery.event_type == "rfq.completed")
                .first()
            )
            assert failed_deliv is not None
            assert failed_deliv.status == "retrying"
            assert failed_deliv.attempt_count == 1
            assert failed_deliv.next_retry_at is not None
            failed_deliv_id = failed_deliv.id
        finally:
            db.close()

        mock_status["code"] = 200
        mock_status["body"] = "recovered"
        retry_resp = client.post(f"/api/v1/integrations/webhook/deliveries/{failed_deliv_id}/retry", headers=buyer_h)
        assert retry_resp.status_code == 200
        assert retry_resp.json()["status"] == "delivered"

        # Step 6: Builder revises RFQ after sending -> creates revision 2 & keeps rev 1 closed
        rev_resp = client.post(
            f"/api/v1/integrations/rfqs/{rfq_id}/revise",
            json={
                "title": f"Foundation Batch Revised {suf}",
                "items": [{"material": "OPC 53 Grade Cement", "quantity": 150, "unit": "Bags"}],
            },
            headers={"Authorization": f"Bearer {raw_api_key}"},
        )
        assert rev_resp.status_code == 200, rev_resp.text
        assert rev_resp.json()["revision"] == 2
        assert rev_resp.json()["previous_rfq_id"] == rfq_id
        rfq_v2_id = rev_resp.json()["rfq_id"]

        # Closed rev 1 quote cannot be awarded
        closed_award = client.post(f"/api/v1/procurement/quotes/{quote_id}/award", json={"notes": "Closed rev"}, headers=approver_h)
        assert closed_award.status_code == 400

        # Submit quote on rev 2 and manually award -> PO created ONLY on explicit approver action
        rfq_v2_info = client.get(f"/api/v1/integrations/rfqs/{rfq_v2_id}", headers={"Authorization": f"Bearer {raw_api_key}"}).json()
        assert rfq_v2_info["revision"] == 2
        assert rfq_v2_info["invitations_count"] == 2
        v2_evt = next(p["json"] for p in reversed(captured_posts) if p["json"]["event"] == "rfq.created" and p["json"]["rfq_id"] == rfq_v2_id)
        v2_ext_link = next(l for l in v2_evt["quote_links"] if l["vendor_source"] == "external")
        v2_token = parse_qs(urlparse(v2_ext_link["signed_path"]).query)["t"][0]
        v2_form = client.get(f"/api/v1/procurement/public-form/{rfq_v2_id}?t={v2_token}").json()
        v2_rli_id = v2_form["line_items"][0]["requirement_line_item_id"]

        v2_quote = client.post(
            "/api/v1/procurement/quotes",
            json={
                "rfq_id": rfq_v2_id,
                "invite_token": v2_token,
                "business_name": f"Amal Regular Steel Supplier {suf}",
                "contact_person": f"Vendor Contact {suf}",
                "contact_phone": "9842100000",
                "payment_terms": "30 days",
                "delivery_timeline": "Within 24 hours",
                "delivery_paise": 40000,
                "items": [{
                    "requirement_line_item_id": v2_rli_id,
                    "material_name": "OPC 53 Grade Cement",
                    "brand": "Coromandel King",
                    "quantity": 150,
                    "unit": "Bags",
                    "unit_price_paise": 38000,
                    "tax_rate_bps": 2800,
                }],
            },
        )
        assert v2_quote.status_code == 200, v2_quote.text

        # Step 7: Manual approver award creates PO (only explicit manual approval)
        award_resp = client.post(
            f"/api/v1/procurement/quotes/{v2_quote.json()['quote_id']}/award",
            json={"notes": "Manual approver decision"},
            headers=approver_h,
        )
        assert award_resp.status_code == 200, award_resp.text
        assert award_resp.json()["po_number"].startswith("PO-NGL-")

        # Step 8: Revoke API key -> immediate 401
        revoke_resp = client.post(f"/api/v1/integrations/api-keys/{key_id}/revoke", headers=buyer_h)
        assert revoke_resp.status_code == 200
        revoked_call = client.get(f"/api/v1/integrations/rfqs/{rfq_id}", headers={"Authorization": f"Bearer {raw_api_key}"})
        assert revoked_call.status_code == 401
    finally:
        cleanup_db = SessionLocal()
        try:
            shadow_ids = [
                r[0]
                for r in cleanup_db.query(ExternalVendorReference.shadow_vendor_id)
                .filter(ExternalVendorReference.external_vendor_ref == f"EXT-V-{suf}")
                .all()
                if r[0]
            ]
            cleanup_db.query(ExternalVendorReference).filter(
                ExternalVendorReference.external_vendor_ref == f"EXT-V-{suf}"
            ).delete(synchronize_session=False)
            if shadow_ids:
                from packages.db.models import PurchaseOrderItem, QuoteLineItem, Quote, RFQVendorInvitation
                po_ids = [r[0] for r in cleanup_db.query(PurchaseOrder.id).filter(PurchaseOrder.vendor_id.in_(shadow_ids)).all()]
                if po_ids:
                    cleanup_db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id.in_(po_ids)).delete(synchronize_session=False)
                    cleanup_db.query(PurchaseOrder).filter(PurchaseOrder.id.in_(po_ids)).delete(synchronize_session=False)
                q_ids = [r[0] for r in cleanup_db.query(Quote.id).filter(Quote.vendor_id.in_(shadow_ids)).all()]
                if q_ids:
                    cleanup_db.query(QuoteLineItem).filter(QuoteLineItem.quote_id.in_(q_ids)).delete(synchronize_session=False)
                    cleanup_db.query(Quote).filter(Quote.id.in_(q_ids)).delete(synchronize_session=False)
                cleanup_db.query(RFQVendorInvitation).filter(RFQVendorInvitation.vendor_id.in_(shadow_ids)).delete(synchronize_session=False)
                cleanup_db.query(Vendor).filter(Vendor.id.in_(shadow_ids)).delete(synchronize_session=False)
            cleanup_db.commit()
        finally:
            cleanup_db.close()


def test_inbound_requirement_comparison_window_default_and_override():
    """Explicit 30-minute quotation window, per-RFQ override, and revision inheritance."""
    from datetime import datetime, timedelta, timezone

    from packages.db.models import WebhookScheduledJob

    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")

    patch = client.patch(
        "/api/v1/integrations/config",
        json={"comparison_window_minutes": 30},
        headers=buyer_h,
    )
    assert patch.status_code == 200, patch.text
    assert patch.json()["comparison_window_minutes"] == 30

    key_resp = client.post("/api/v1/integrations/api-keys", json={"label": f"Window {suf}"}, headers=buyer_h)
    assert key_resp.status_code == 200, key_resp.text
    api_key = key_resp.json()["api_key"]
    auth = {"Authorization": f"Bearer {api_key}", "Idempotency-Key": f"win-{suf}-default"}

    base_body = {
        "builder_reference": f"WIN-{suf}",
        "delivery_location": "Vadasery Site, Nagercoil",
        "required_by": "2027-01-20",
        "items": [{"material": "OPC 53 Grade Cement", "quantity": 10, "unit": "Bags"}],
    }
    resp = client.post("/api/v1/integrations/requirements", json=base_body, headers=auth)
    assert resp.status_code == 200, resp.text
    default_rfq_id = resp.json()["rfq_id"]

    def check_window(response, minutes):
        data = response.json()
        start = datetime.fromisoformat(data["collection_started_at"])
        end = datetime.fromisoformat(data["collection_deadline"])
        assert start.tzinfo and end.tzinfo and end - start == timedelta(minutes=minutes)
        assert data["collection_deadline"] == data["collection_original_deadline"]
        detail = client.get(f"/api/v1/integrations/rfqs/{data['rfq_id']}", headers=auth)
        assert detail.status_code == 200
        for field in ("collection_started_at", "collection_deadline", "collection_original_deadline"):
            assert detail.json()[field] == data[field]

    check_window(resp, 30)
    replay = client.post("/api/v1/integrations/requirements", json=base_body, headers=auth)
    assert replay.json()["collection_deadline"] == resp.json()["collection_deadline"]

    override_body = dict(base_body, builder_reference=f"WIN-{suf}-OVR", comparison_window_minutes=45)
    override_auth = {"Authorization": f"Bearer {api_key}", "Idempotency-Key": f"win-{suf}-override"}
    resp2 = client.post("/api/v1/integrations/requirements", json=override_body, headers=override_auth)
    assert resp2.status_code == 200, resp2.text
    override_rfq_id = resp2.json()["rfq_id"]
    check_window(resp2, 45)

    db = SessionLocal()
    try:
        now = datetime.now(timezone.utc)
        default_rfq = db.query(RFQ).filter(RFQ.id == default_rfq_id).first()
        assert default_rfq is not None and default_rfq.comparison_window_minutes is None
        default_job = (
            db.query(WebhookScheduledJob)
            .filter(WebhookScheduledJob.rfq_id == default_rfq_id, WebhookScheduledJob.status == "pending")
            .first()
        )
        assert default_job is not None
        assert default_job.scheduled_for == default_rfq.collection_deadline
        due = default_job.scheduled_for
        if due.tzinfo is None:
            due = due.replace(tzinfo=timezone.utc)
        assert timedelta(minutes=29) <= due - now <= timedelta(minutes=31)

        override_rfq = db.query(RFQ).filter(RFQ.id == override_rfq_id).first()
        assert override_rfq is not None and override_rfq.comparison_window_minutes == 45
        override_job = (
            db.query(WebhookScheduledJob)
            .filter(WebhookScheduledJob.rfq_id == override_rfq_id, WebhookScheduledJob.status == "pending")
            .first()
        )
        assert override_job is not None
        assert override_job.scheduled_for == override_rfq.collection_deadline
        due2 = override_job.scheduled_for
        if due2.tzinfo is None:
            due2 = due2.replace(tzinfo=timezone.utc)
        assert timedelta(minutes=44) <= due2 - now <= timedelta(minutes=46)
    finally:
        db.close()

    # Revision with an explicit 0 window means "send immediately": no scheduled job.
    revise = client.post(
        f"/api/v1/integrations/rfqs/{override_rfq_id}/revise",
        json={"comparison_window_minutes": 0},
        headers={"Authorization": f"Bearer {api_key}"},
    )
    assert revise.status_code == 200, revise.text
    revised_rfq_id = revise.json()["rfq_id"]
    check_window(revise, 0)
    assert revise.json()["revision"] == 2

    db = SessionLocal()
    try:
        revised_rfq = db.query(RFQ).filter(RFQ.id == revised_rfq_id).first()
        assert revised_rfq is not None and revised_rfq.comparison_window_minutes == 0
        assert (
            db.query(WebhookScheduledJob)
            .filter(WebhookScheduledJob.rfq_id == revised_rfq_id)
            .count()
            == 0
        )
    finally:
        db.close()
