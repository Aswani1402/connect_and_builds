"""Batch 7 — purchase order webhooks and delayed comparison-window dispatch."""

import json
import uuid
from urllib.parse import parse_qs, urlparse

from fastapi.testclient import TestClient

from apps.api.src.core import webhooks as wh_mod
from apps.api.src.main import app
from packages.db.models import PurchaseOrder, WebhookDelivery, WebhookScheduledJob
from packages.db.session import SessionLocal

client = TestClient(app)


def _login(email: str, password: str) -> dict:
    resp = client.post("/api/v1/auth/login", data={"username": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _configure_webhook(headers: dict, suffix: str, window_minutes: int) -> dict:
    patch = client.patch(
        "/api/v1/integrations/config",
        json={"provider": "amal", "display_name": f"Window Link {suffix}", "comparison_window_minutes": window_minutes},
        headers=headers,
    )
    assert patch.status_code == 200, patch.text
    assert patch.json()["comparison_window_minutes"] == window_minutes

    resp = client.put(
        "/api/v1/integrations/webhook",
        json={
            "url": f"https://example.com/hooks/{suffix}",
            "subscribed_events": [
                "rfq.created",
                "quote.received",
                "rfq.comparison_ready",
                "rfq.completed",
                "purchase_order.created",
                "purchase_order.status_updated",
            ],
            "is_enabled": True,
        },
        headers=headers,
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def _create_rfq_with_quote(buyer_h: dict, suffix: str) -> dict:
    projects = client.get("/api/v1/projects", headers=buyer_h).json()
    assert projects, "Seed project missing"
    req_resp = client.post(
        "/api/v1/procurement/requirements",
        json={
            "project_id": projects[0]["id"],
            "title": f"Batch 7 Window RFQ {suffix}",
            "delivery_address": "Vadasery Site, Nagercoil",
            "items": [
                {
                    "material_name": "OPC 53 Grade Cement",
                    "subcategory_name": "Cement, lime and binders",
                    "quantity": 50,
                    "unit": "Bags",
                }
            ],
        },
        headers=buyer_h,
    )
    assert req_resp.status_code == 200, req_resp.text
    req_id = req_resp.json()["requirement_id"]

    rfq_resp = client.post("/api/v1/procurement/rfqs", json={"requirement_id": req_id}, headers=buyer_h)
    assert rfq_resp.status_code == 200, rfq_resp.text
    rfq_id = rfq_resp.json()["rfq_id"]

    vendor_id = client.get("/api/v1/vendors?limit=1").json()["items"][0]["id"]
    inv_resp = client.post(
        f"/api/v1/procurement/rfqs/{rfq_id}/invite-links",
        json={"vendor_ids": [vendor_id], "auto_match": False},
        headers=buyer_h,
    )
    assert inv_resp.status_code == 200, inv_resp.text
    signed_path = inv_resp.json()["invited_vendors"][0]["signed_path"]
    token = parse_qs(urlparse(signed_path).query)["t"][0]

    form = client.get(f"/api/v1/procurement/public-form/{rfq_id}?t={token}").json()
    assert form["can_submit"] is True, form
    rli_id = form["line_items"][0]["requirement_line_item_id"]

    quote_resp = client.post(
        "/api/v1/procurement/quotes",
        json={
            "rfq_id": rfq_id,
            "invite_token": token,
            "payment_terms": "30 days",
            "delivery_timeline": "Within 48 hours",
            "delivery_paise": 20000,
            "items": [
                {
                    "requirement_line_item_id": rli_id,
                    "material_name": "OPC 53 Grade Cement",
                    "quantity": 50,
                    "unit": "Bags",
                    "unit_price_paise": 38000,
                    "tax_rate_bps": 2800,
                }
            ],
        },
    )
    assert quote_resp.status_code == 200, quote_resp.text
    return {"rfq_id": rfq_id, "quote_id": quote_resp.json()["quote_id"], "token": token}


def test_delayed_comparison_window_schedules_and_dispatches(monkeypatch):
    suffix = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")

    captured = []

    def fake_post(url, body_bytes, headers, timeout=5.0):
        captured.append(json.loads(body_bytes.decode("utf-8")))
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", fake_post)

    _configure_webhook(buyer_h, suffix, 15)
    ctx = _create_rfq_with_quote(buyer_h, suffix)

    quote_event = next((e for e in captured if e["event"] == "quote.received"), None)
    assert quote_event is not None
    assert quote_event["comparison_window_minutes"] == 15

    db = SessionLocal()
    try:
        job = (
            db.query(WebhookScheduledJob)
            .filter(
                WebhookScheduledJob.rfq_id == ctx["rfq_id"],
                WebhookScheduledJob.event_type == "rfq.comparison_ready",
            )
            .first()
        )
        assert job is not None and job.status == "pending"
        job_id = job.id
    finally:
        db.close()

    # No false "delayed" claim: the response says scheduled, and nothing is sent yet.
    close_resp = client.post(f"/api/v1/procurement/rfqs/{ctx['rfq_id']}/close", headers=buyer_h)
    assert close_resp.status_code == 200, close_resp.text
    assert close_resp.json()["comparison_notification"] == "scheduled"
    assert not any(e["event"] == "rfq.comparison_ready" for e in captured)

    dispatched = client.post(
        "/api/v1/integrations/webhooks/dispatch-due",
        json={"force": True},
        headers=buyer_h,
    )
    assert dispatched.status_code == 200, dispatched.text
    assert dispatched.json()["dispatched_count"] >= 1

    comparison_event = next(
        (
            e
            for e in captured
            if e["event"] == "rfq.comparison_ready" and e.get("rfq_id") == ctx["rfq_id"]
        ),
        None,
    )
    assert comparison_event is not None
    assert comparison_event["comparison"]["quotes_count"] == 1
    assert comparison_event["comparison_window_minutes"] == 15

    db = SessionLocal()
    try:
        job = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        assert job.status == "dispatched"
        assert job.dispatched_at is not None
    finally:
        db.close()


def test_immediate_comparison_and_purchase_order_webhooks(monkeypatch):
    suffix = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    approver_h = _login("approver@kbuilders.in", "Approve@Kbuild2026")
    admin_h = _login("admin@nanjilbuilds.in", "Admin@Nanjil2026")

    captured = []

    def fake_post(url, body_bytes, headers, timeout=5.0):
        captured.append(json.loads(body_bytes.decode("utf-8")))
        return 200, "ok"

    monkeypatch.setattr(wh_mod, "http_post_transport", fake_post)

    _configure_webhook(buyer_h, suffix, 0)

    # Immediate comparison path (no integration window configured).
    ctx = _create_rfq_with_quote(buyer_h, suffix)
    close_resp = client.post(f"/api/v1/procurement/rfqs/{ctx['rfq_id']}/close", headers=buyer_h)
    assert close_resp.status_code == 200, close_resp.text
    assert close_resp.json()["comparison_notification"] == "immediate"
    assert any(
        e["event"] == "rfq.comparison_ready" and e["rfq_id"] == ctx["rfq_id"] for e in captured
    )

    # Purchase order created + status updated.
    po_ctx = _create_rfq_with_quote(buyer_h, f"{suffix}po")
    award = client.post(
        f"/api/v1/procurement/quotes/{po_ctx['quote_id']}/award",
        json={"notes": "Batch 7 PO webhook test"},
        headers=approver_h,
    )
    assert award.status_code == 200, award.text
    po_id = award.json()["po_id"]

    created_event = next(
        (e for e in captured if e["event"] == "purchase_order.created" and e.get("po_id") == po_id),
        None,
    )
    assert created_event is not None
    assert created_event["po_number"] == award.json()["po_number"]
    assert created_event["status"] == "issued"
    assert created_event["total_paise"] > 0
    assert created_event["items"]

    ack = client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/acknowledge",
        json={"expected_delivery_date": "2026-12-30", "delivery_schedule_notes": "Gate 2 delivery"},
        headers=admin_h,
    )
    assert ack.status_code == 200, ack.text
    assert ack.json()["po_status"] == "acknowledged"

    updated_event = next(
        (
            e
            for e in captured
            if e["event"] == "purchase_order.status_updated" and e.get("po_id") == po_id
        ),
        None,
    )
    assert updated_event is not None
    assert updated_event["previous_status"] == "issued"
    assert updated_event["new_status"] == "acknowledged"
    assert updated_event["expected_delivery_date"] == "2026-12-30"

    db = SessionLocal()
    try:
        created_delivery = (
            db.query(WebhookDelivery)
            .filter(
                WebhookDelivery.entity_id == po_id,
                WebhookDelivery.event_type == "purchase_order.created",
            )
            .first()
        )
        assert created_delivery is not None and created_delivery.status == "delivered"
        status_delivery = (
            db.query(WebhookDelivery)
            .filter(
                WebhookDelivery.entity_id == po_id,
                WebhookDelivery.event_type == "purchase_order.status_updated",
            )
            .first()
        )
        assert status_delivery is not None and status_delivery.status == "delivered"
        assert db.query(PurchaseOrder).filter(PurchaseOrder.id == po_id).first().status == "acknowledged"
    finally:
        db.close()
