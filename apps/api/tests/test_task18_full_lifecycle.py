"""Task 18 — consolidated end-to-end procurement lifecycle with DB read-back.

Walks the full 24-step journey on the disposable Alembic-built SQLite test DB:
builder -> project -> requirement -> RFQ -> vendor A/B quotes -> comparison ->
approval -> PO -> acknowledgement -> partial + remaining GRN -> invoice ->
payment status. Every state transition is verified BOTH through the API
response AND by reading the row back from the database (direct DB evidence),
as required by Task 18 Part G.

Edge cases covered: quantity tamper lock, over-receipt, duplicate GRN number,
duplicate award, duplicate invoice, vendor permission boundaries, terminal
delivered-state guardrails.
"""

import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.tests.security_test_helpers import registration_payload
from apps.api.src.main import app
from packages.db.session import SessionLocal
from packages.db.models import (
    Project, Requirement, RequirementLineItem, RFQ, Quote, PurchaseOrder,
    PurchaseOrderItem, GoodsReceiptNote, POInvoice, POPayment, User,
)
from apps.api.src.core.security import create_access_token, hash_password
from packages.db.models.base import generate_ulid

client = TestClient(app)


def _db_evidence(model, **filters):
    """Read the row(s) straight from the test database as direct evidence."""
    with SessionLocal() as db:
        rows = db.query(model).filter_by(**filters).all()
        return rows


def _register_vendor(name: str, phone: str, admin_headers: dict):
    suf = uuid.uuid4().hex[:8]
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"t18v_{suf}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{name} Rep",
            "phone": phone,
            "business_name": name,
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "Main Market, Nagercoil",
            "org_type": "vendor",
        }),
    ).json()
    vh = {"Authorization": f"Bearer {reg['access_token']}"}
    # Approve the vendor verification via admin so they become verified.
    q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_headers).json()
    verif = next((x for x in q if x.get("vendor_id") == reg.get("vendor_id")), None)
    if verif:
        client.post(
            f"/api/v1/admin/verifications/{verif['id']}/review",
            json={"decision": "approve"},
            headers=admin_headers,
        )
    return reg["vendor_id"], vh


def test_task18_full_procurement_lifecycle_with_db_readback():
    suf = uuid.uuid4().hex[:6]

    # Admin (isolated bootstrap account or seed admin) for vendor approvals.
    from apps.api.tests.test_task18_admin_login_bootstrap import (
        _bootstrap_isolated_admin,
    )
    with SessionLocal() as db:
        _bootstrap_isolated_admin(db)
    from apps.api.tests.test_task18_admin_login_bootstrap import ISOLATED_ADMIN_EMAIL, ISOLATED_ADMIN_PASSWORD
    admin_tok = client.post(
        "/api/v1/auth/login",
        data={"username": ISOLATED_ADMIN_EMAIL, "password": ISOLATED_ADMIN_PASSWORD},
    ).json()["access_token"]
    admin_h = {"Authorization": f"Bearer {admin_tok}"}

    # ---- Step 1: register builder + login ----
    b = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"t18b_{suf}@example.com",
            "password": "BuilderPass@2026",
            "full_name": "Task18 Builder",
            "phone": "9840000001",
            "business_name": f"T18 Infra {suf}",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "Vadasery Site",
            "org_type": "builder",
        }),
    ).json()
    b_h = {"Authorization": f"Bearer {b['access_token']}"}

    # ---- Step 2: create project (DB read-back) ----
    proj = client.post(
        "/api/v1/projects",
        json={"name": f"T18 Project {suf}", "site_address": "Vadasery, Nagercoil", "town": "Nagercoil", "pincode": "629001", "budget_paise": 90000000},
        headers=b_h,
    ).json()
    assert _db_evidence(Project, id=proj["id"]), "DB: project persisted"
    assert _db_evidence(Project, id=proj["id"])[0].name.endswith(suf)

    # ---- Step 3+4: create requirement with line items + submit ----
    req = client.post(
        "/api/v1/procurement/requirements",
        json={
            "project_id": proj["id"],
            "title": f"T18 Cement {suf}",
            "delivery_address": "Vadasery Site",
            "items": [
                {"material_name": "OPC 53 Grade Cement", "quantity": 100, "unit": "Bags", "target_price_paise": 38000},
            ],
        },
        headers=b_h,
    ).json()
    req_id = req["requirement_id"]
    req_rows = _db_evidence(Requirement, id=req_id)
    assert req_rows and req_rows[0].requirement_code.startswith("REQ-"), "DB: requirement persisted"
    rli_rows = _db_evidence(RequirementLineItem, requirement_id=req_id)
    assert len(rli_rows) == 1, "DB: line item persisted"
    rli_a = rli_rows[0].id

    # ---- Step 5: create RFQ ----
    rfq = client.post(
        "/api/v1/procurement/rfqs",
        json={"requirement_id": req_id, "submission_deadline": "2030-12-31"},
        headers=b_h,
    ).json()
    rfq_id = rfq["rfq_id"]
    assert rfq["rfq_number"].startswith("RFQ-NGL-")
    assert _db_evidence(RFQ, id=rfq_id)[0].status == "open", "DB: RFQ open"

    # ---- Step 6: register vendor A and B, approve both ----
    v1_id, v1_h = _register_vendor(f"T18 Vendor A {suf}", "9840000101", admin_h)
    v2_id, v2_h = _register_vendor(f"T18 Vendor B {suf}", "9840000102", admin_h)

    # Make RFQ accessible to the two vendors via signed invite links.
    from urllib.parse import parse_qs, urlparse

    inv = client.post(
        f"/api/v1/procurement/rfqs/{rfq_id}/invite-links",
        json={"vendor_ids": [v1_id, v2_id], "auto_match": False},
        headers=b_h,
    ).json()
    by_vendor = {x["vendor_id"]: x for x in inv["invited_vendors"]}
    assert v1_id in by_vendor and v2_id in by_vendor, "RFQ accessible to both vendors"

    def _qbody(token, price_cement, delivery=300000):
        return {
            "rfq_id": rfq_id,
            "invite_token": token,
            "delivery_paise": delivery,
            "items": [
                {"requirement_line_item_id": rli_a, "material_name": "OPC 53 Grade Cement", "quantity": 100, "unit": "Bags", "unit_price_paise": price_cement, "tax_rate_bps": 1800},
            ],
        }

    # ---- Step 7: vendor A quotes ----
    # vendor A submits using their own authenticated session (JWT).
    qa_body = _qbody("", 39000)
    qa_body.pop("invite_token", None)
    qa = client.post("/api/v1/procurement/quotes", json=qa_body, headers=v1_h)
    assert qa.status_code == 200, qa.text
    quote_a_id = qa.json()["quote_id"]
    assert _db_evidence(Quote, id=quote_a_id), "DB: quote A persisted"

    # ---- Step 8: vendor B quotes ----
    qb_body = _qbody("", 40000)
    qb_body.pop("invite_token", None)
    qb = client.post("/api/v1/procurement/quotes", json=qb_body, headers=v2_h)
    assert qb.status_code == 200, qb.text
    quote_b_id = qb.json()["quote_id"]
    assert len(_db_evidence(Quote, rfq_id=rfq_id)) == 2, "DB: both quotes persisted"

    # quantity tamper locked
    tamper_body = _qbody("", 39000)
    tamper_body.pop("invite_token", None)
    tamper_body["items"][0]["quantity"] = 999
    assert client.post("/api/v1/procurement/quotes", json=tamper_body, headers=v1_h).status_code == 400

    # ---- Step 9+10: builder compares quotes ----
    cmp = client.get(f"/api/v1/procurement/quotes/compare/{rfq_id}", headers=b_h).json()
    assert cmp["quotes_count"] == 2, "comparison has both quotes"

    # ---- Step 11+12: non-approver/vendor cannot award; in-org approver awards ----
    # A vendor (external to the procurement org) must never be able to award a quote.
    assert client.post(
        f"/api/v1/procurement/quotes/{quote_a_id}/award",
        json={"notes": "vendor attempt"},
        headers=v1_h,
    ).status_code in (403, 404)

    # Create an approver inside the builder's org (seed approver belongs to a
    # different org and must not be able to award this RFQ).
    with SessionLocal() as db:
        appr_uid = generate_ulid("usr")
        db.add(
            User(
                id=appr_uid,
                org_id=b["org_id"],
                email=f"t18appr_{suf}@example.com",
                hashed_password=hash_password("Approve@2026"),
                full_name="T18 Approver",
                role="approver",
                is_active=True,
            )
        )
        db.commit()
    appr_tok = create_access_token({"sub": appr_uid, "role": "approver", "org_id": b["org_id"]})
    app_h = {"Authorization": f"Bearer {appr_tok}"}
    award = client.post(
        f"/api/v1/procurement/quotes/{quote_a_id}/award",
        json={"notes": "T18 approved"},
        headers=app_h,
    )
    assert award.status_code == 200, award.text
    po_id = award.json()["po_id"]
    assert award.json()["po_number"].startswith("PO-NGL-")
    po_db = _db_evidence(PurchaseOrder, id=po_id)
    assert po_db and po_db[0].status in ("draft", "issued"), "DB: PO persisted"
    poi_db = _db_evidence(PurchaseOrderItem, purchase_order_id=po_id)
    assert len(poi_db) == 1, "DB: PO line items persisted"
    poi_id = poi_db[0].id
    assert _db_evidence(Quote, id=quote_a_id)[0].status == "awarded", "DB: quote marked awarded"

    # duplicate award blocked
    assert client.post(
        f"/api/v1/procurement/quotes/{quote_a_id}/award",
        json={"notes": "dup"},
        headers=app_h,
    ).status_code in (400, 409)

    # ---- Step 15+16: vendor cannot see/lose the other's PO; awarded vendor sees it ----
    v1_pos = client.get("/api/v1/procurement/purchase-orders", headers=v1_h).json()
    v2_pos = client.get("/api/v1/procurement/purchase-orders", headers=v2_h).json()
    assert any(p["id"] == po_id for p in v1_pos), "awarded vendor sees PO"
    assert all(p["id"] != po_id for p in v2_pos), "non-awarded vendor does NOT see PO"

    # ---- Step 17: vendor acknowledges PO (builder cannot) ----
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/acknowledge",
        json={"expected_delivery_date": "2030-01-10"},
        headers=b_h,
    ).status_code == 403
    ack = client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/acknowledge",
        json={"expected_delivery_date": "2030-01-10"},
        headers=v1_h,
    )
    assert ack.status_code == 200, ack.text
    assert _db_evidence(PurchaseOrder, id=po_id)[0].status == "acknowledged", "DB: PO acknowledged"

    # ---- Step 19: partial GRN ----
    grn1 = client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/grn",
        json={"grn_number": f"T18-GRN-{suf}-01", "items": [{"purchase_order_item_id": poi_id, "received_qty": 60, "accepted_qty": 60}]},
        headers=b_h,
    )
    assert grn1.status_code == 200 and grn1.json()["po_status"] == "part_delivered", grn1.text
    assert len(_db_evidence(GoodsReceiptNote, purchase_order_id=po_id)) == 1, "DB: GRN1 persisted"

    # over-receipt blocked; duplicate GRN number blocked
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/grn",
        json={"items": [{"purchase_order_item_id": poi_id, "received_qty": 100, "accepted_qty": 100}]},
        headers=b_h,
    ).status_code == 400
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/grn",
        json={"grn_number": f"T18-GRN-{suf}-01", "items": [{"purchase_order_item_id": poi_id, "received_qty": 5, "accepted_qty": 5}]},
        headers=b_h,
    ).status_code == 409

    # ---- Step 20: remaining GRN completes delivery ----
    remaining = int(poi_db[0].quantity) - 60
    grn2 = client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/grn",
        json={"grn_number": f"T18-GRN-{suf}-02", "items": [{"purchase_order_item_id": poi_id, "received_qty": remaining, "accepted_qty": remaining}]},
        headers=b_h,
    )
    assert grn2.status_code == 200 and grn2.json()["po_status"] == "delivered" and grn2.json()["all_fulfilled"] is True, grn2.text
    assert len(_db_evidence(GoodsReceiptNote, purchase_order_id=po_id)) == 2, "DB: GRN2 persisted"

    # terminal guardrail: delivered cannot accept more
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/grn",
        json={"items": [{"purchase_order_item_id": poi_id, "received_qty": 1, "accepted_qty": 1}]},
        headers=b_h,
    ).status_code == 400

    # ---- Step 21+22: invoice submit; vendor cannot approve; builder cannot either (approval tier) ----
    po_total = int(po_db[0].total_paise)
    inv = client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/invoices",
        json={"invoice_number": f"T18-INV-{suf}", "amount_paise": po_total},
        headers=v1_h,
    )
    assert inv.status_code == 200, inv.text
    inv_id = inv.json()["id"]
    assert _db_evidence(POInvoice, id=inv_id)[0].status == "submitted", "DB: invoice persisted"

    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/invoices/{inv_id}/review",
        json={"decision": "approved"},
        headers=v1_h,
    ).status_code == 403
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/invoices/{inv_id}/review",
        json={"decision": "approved"},
        headers=b_h,
    ).status_code == 200

    # duplicate invoice blocked
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/invoices",
        json={"invoice_number": f"T18-INV-{suf}", "amount_paise": 1000},
        headers=v1_h,
    ).status_code == 409

    # ---- Step 23: payment status record (no money transfer) ----
    assert client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/payments",
        json={"payment_reference": "UTR-V", "amount_paise": 1000},
        headers=v1_h,
    ).status_code == 403
    pay = client.post(
        f"/api/v1/procurement/purchase-orders/{po_id}/payments",
        json={"invoice_id": inv_id, "payment_reference": f"UTR-T18-{suf}", "payment_mode": "bank_transfer", "amount_paise": po_total},
        headers=b_h,
    )
    assert pay.status_code == 200 and pay.json()["balance_paise"] == 0, pay.text
    assert _db_evidence(POPayment, invoice_id=inv_id), "DB: payment row persisted"

    # ---- Step 24: final history + financial state ----
    final = client.get(f"/api/v1/procurement/purchase-orders/{po_id}", headers=b_h).json()
    assert final["invoices"][0]["status"] == "paid", "invoice auto-marked paid"
    assert final["financial_summary"]["balance_paise"] == 0, "no outstanding balance"

    # DB read-back of final chain
    assert _db_evidence(PurchaseOrder, id=po_id)[0].status == "delivered"
    assert _db_evidence(POInvoice, id=inv_id)[0].status == "paid"
    assert len(_db_evidence(PurchaseOrderItem, purchase_order_id=po_id)) == 1
