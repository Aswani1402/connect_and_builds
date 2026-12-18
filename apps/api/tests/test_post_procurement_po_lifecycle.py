import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.src.main import app
from packages.db.models import User, Vendor
from apps.api.src.core.security import create_access_token, hash_password
from packages.db.session import SessionLocal
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _register_and_verify_vendor(name: str, phone: str, admin_headers: dict):
    suf = uuid.uuid4().hex[:8]
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"vpo_{suf}@example.com",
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
    q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_headers).json()
    verif = next(x for x in q if x["vendor_id"] == reg["vendor_id"])
    assert client.post(
        f"/api/v1/admin/verifications/{verif['id']}/review",
        json={"decision": "approve"},
        headers=admin_headers,
    ).status_code == 200
    return reg["vendor_id"], vh


def test_post_procurement_po_lifecycle_grn_invoices_payments():
    suf = uuid.uuid4().hex[:6]
    admin_tok = client.post(
        "/api/v1/auth/login",
        data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"},
    ).json()["access_token"]
    admin_h = {"Authorization": f"Bearer {admin_tok}"}

    created_vids = []
    try:
        v1_id, v1_h = _register_and_verify_vendor(f"Awarded PO Vendor {suf}", "9842107701", admin_h)
        v2_id, v2_h = _register_and_verify_vendor(f"Other PO Vendor {suf}", "9842107702", admin_h)
        created_vids.extend([v1_id, v2_id])

        b_reg_res = client.post(
            "/api/v1/auth/register",
            json=registration_payload({
                "email": f"b_po_{suf}@example.com",
                "password": "BuilderPass@2026",
                "full_name": "PO Builder",
                "phone": "9842107799",
                "business_name": f"PO Infra {suf}",
                "town": "Nagercoil",
                "pincode": "629001",
                "address": "Vadasery Site",
                "org_type": "builder",
            }),
        ).json()
        b_h = {"Authorization": f"Bearer {b_reg_res['access_token']}"}
        db = SessionLocal()
        try:
            app_uid = f"usr_app_{suf}"
            db.add(
                User(
                    id=app_uid,
                    org_id=b_reg_res["org_id"],
                    email=f"app_po_{suf}@example.com",
                    hashed_password=hash_password("Approve@2026"),
                    full_name="PO Approver",
                    role="approver",
                    is_active=True,
                )
            )
            db.commit()
            app_tok = create_access_token({"sub": app_uid, "role": "approver", "org_id": b_reg_res["org_id"]})
            app_h = {"Authorization": f"Bearer {app_tok}"}
        finally:
            db.close()
        proj = client.post(
            "/api/v1/projects",
            json={"name": "PO Project", "site_address": "Vadasery, Nagercoil", "town": "Nagercoil", "pincode": "629001", "budget_paise": 50000000},
            headers=b_h,
        ).json()

        req = client.post(
            "/api/v1/procurement/requirements",
            json={
                "project_id": proj["id"],
                "title": "Steel Supply Order",
                "delivery_address": "Vadasery Site",
                "items": [{"material_name": "Fe550D TMT Bar", "quantity": 100, "unit": "Bags"}],
            },
            headers=b_h,
        ).json()
        rfq = client.post(
            "/api/v1/procurement/rfqs",
            json={"requirement_id": req["requirement_id"], "vendor_ids": [v1_id]},
            headers=b_h,
        ).json()
        q1 = client.post(
            "/api/v1/procurement/quotes",
            json={"rfq_id": rfq["rfq_id"], "items": [{"material_name": "Fe550D TMT Bar", "quantity": 100, "unit": "Bags", "unit_price_paise": 50000, "tax_rate_bps": 1800}]},
            headers=v1_h,
        ).json()
        award = client.post(f"/api/v1/procurement/quotes/{q1['quote_id']}/award", json={"notes": "Approved"}, headers=app_h)
        assert award.status_code == 200, award.text
        po_id = award.json()["po_id"]

        # 1. Vendor visibility & cross-vendor isolation
        v1_pos = client.get("/api/v1/procurement/purchase-orders", headers=v1_h)
        assert v1_pos.status_code == 200 and any(p["id"] == po_id for p in v1_pos.json())
        v2_pos = client.get("/api/v1/procurement/purchase-orders", headers=v2_h)
        assert v2_pos.status_code == 200 and all(p["id"] != po_id for p in v2_pos.json())
        assert client.get(f"/api/v1/procurement/purchase-orders/{po_id}", headers=v2_h).status_code == 403

        # 2. Vendor cannot record GRN or cancel or mark delivered
        po_detail = client.get(f"/api/v1/procurement/purchase-orders/{po_id}", headers=v1_h).json()
        poi_id = po_detail["items"][0]["id"]
        assert client.patch(f"/api/v1/procurement/purchase-orders/{po_id}/status", json={"status": "delivered"}, headers=v1_h).status_code == 403
        assert client.post(f"/api/v1/procurement/purchase-orders/{po_id}/grn", json={"items": [{"purchase_order_item_id": poi_id, "received_qty": 50, "accepted_qty": 50}]}, headers=v1_h).status_code == 403

        # 3. Builder cannot spoof vendor acknowledge via /acknowledge
        assert client.post(f"/api/v1/procurement/purchase-orders/{po_id}/acknowledge", json={"expected_delivery_date": "2026-12-20"}, headers=b_h).status_code == 403

        # 4. Vendor acknowledges PO & schedules expected delivery date
        ack = client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/acknowledge",
            json={"expected_delivery_date": "2026-12-20", "delivery_schedule_notes": "Dispatching in 2 lots"},
            headers=v1_h,
        )
        assert ack.status_code == 200 and ack.json()["po_status"] == "acknowledged"

        # 5. Partial GRN (60 received, 55 accepted, 5 damaged) -> status becomes part_delivered
        grn1 = client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/grn",
            json={
                "grn_number": f"GRN-B6-{suf}-01",
                "delivery_challan_no": "DC-101",
                "items": [{"purchase_order_item_id": poi_id, "received_qty": 60, "accepted_qty": 55, "rejected_qty": 0, "damaged_qty": 5}],
            },
            headers=b_h,
        )
        assert grn1.status_code == 200, grn1.text
        assert grn1.json()["po_status"] == "part_delivered" and grn1.json()["all_fulfilled"] is False

        # Duplicate GRN number blocked 409; over-receipt (50 more accepted > 100 ordered) blocked 400
        assert client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/grn",
            json={"grn_number": f"GRN-B6-{suf}-01", "items": [{"purchase_order_item_id": poi_id, "received_qty": 10, "accepted_qty": 10}]},
            headers=b_h,
        ).status_code == 409
        assert client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/grn",
            json={"items": [{"purchase_order_item_id": poi_id, "received_qty": 50, "accepted_qty": 50}]},
            headers=b_h,
        ).status_code == 400

        # Cannot cancel or revert part_delivered PO
        assert client.patch(f"/api/v1/procurement/purchase-orders/{po_id}/status", json={"status": "cancelled"}, headers=b_h).status_code == 400
        assert client.patch(f"/api/v1/procurement/purchase-orders/{po_id}/status", json={"status": "issued"}, headers=b_h).status_code == 400

        # Second GRN completes remaining 45 accepted -> status auto-transitions to delivered
        grn2 = client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/grn",
            json={"delivery_challan_no": "DC-102", "items": [{"purchase_order_item_id": poi_id, "received_qty": 45, "accepted_qty": 45}]},
            headers=b_h,
        )
        assert grn2.status_code == 200 and grn2.json()["po_status"] == "delivered" and grn2.json()["all_fulfilled"] is True

        # Monotonic terminal guard: delivered cannot revert or accept another GRN
        assert client.patch(f"/api/v1/procurement/purchase-orders/{po_id}/status", json={"status": "acknowledged"}, headers=b_h).status_code == 400
        assert client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/grn",
            json={"items": [{"purchase_order_item_id": poi_id, "received_qty": 1, "accepted_qty": 1}]},
            headers=b_h,
        ).status_code == 400

        # 6. Vendor submits invoice -> duplicate blocked 409 -> vendor cannot approve -> builder approves
        inv = client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/invoices",
            json={"invoice_number": f"INV-B6-{suf}", "invoice_date": "2026-12-20", "amount_paise": po_detail["total_paise"]},
            headers=v1_h,
        )
        assert inv.status_code == 200, inv.text
        inv_id = inv.json()["id"]
        assert client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/invoices",
            json={"invoice_number": f"INV-B6-{suf}", "amount_paise": 1000},
            headers=v1_h,
        ).status_code == 409
        assert client.post(f"/api/v1/procurement/purchase-orders/{po_id}/invoices/{inv_id}/review", json={"decision": "approved"}, headers=v1_h).status_code == 403
        assert client.post(f"/api/v1/procurement/purchase-orders/{po_id}/invoices/{inv_id}/review", json={"decision": "approved"}, headers=b_h).status_code == 200

        # 7. Builder records payment (vendor blocked 403, overpayment blocked 400) -> invoice auto-paid
        assert client.post(f"/api/v1/procurement/purchase-orders/{po_id}/payments", json={"payment_reference": "UTR-V", "amount_paise": 1000}, headers=v1_h).status_code == 403
        assert client.post(f"/api/v1/procurement/purchase-orders/{po_id}/payments", json={"payment_reference": "UTR-OVR", "amount_paise": po_detail["total_paise"] + 1}, headers=b_h).status_code == 400
        pay = client.post(
            f"/api/v1/procurement/purchase-orders/{po_id}/payments",
            json={"invoice_id": inv_id, "payment_reference": f"UTR-{suf}", "payment_mode": "bank_transfer", "amount_paise": po_detail["total_paise"]},
            headers=b_h,
        )
        assert pay.status_code == 200 and pay.json()["balance_paise"] == 0
        final_po = client.get(f"/api/v1/procurement/purchase-orders/{po_id}", headers=b_h).json()
        assert final_po["invoices"][0]["status"] == "paid"
        assert final_po["financial_summary"]["balance_paise"] == 0
    finally:
        if created_vids:
            db = SessionLocal()
            try:
                db.query(Vendor).filter(Vendor.id.in_(created_vids)).update({"is_public_directory": False}, synchronize_session=False)
                db.commit()
            finally:
                db.close()
