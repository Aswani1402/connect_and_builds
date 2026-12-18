import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _register_and_verify_vendor(name: str, phone: str, admin_headers: dict):
    email = f"vcat_{uuid.uuid4().hex[:8]}@example.com"
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": email,
            "password": "VendorPass@2026",
            "full_name": f"{name} Manager",
            "phone": phone,
            "business_name": name,
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "10 College Road",
            "org_type": "vendor",
        }),
    ).json()
    vh = {"Authorization": f"Bearer {reg['access_token']}"}
    q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_headers).json()
    verif = next(x for x in q if x["vendor_id"] == reg["vendor_id"])
    rev = client.post(
        f"/api/v1/admin/verifications/{verif['id']}/review",
        json={"decision": "approve", "notes": "Verified for listing tests"},
        headers=admin_headers,
    )
    assert rev.status_code == 200
    return reg["vendor_id"], vh


def test_vendor_self_service_product_listings_and_separation():
    admin_tok = client.post(
        "/api/v1/auth/login",
        data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"},
    ).json()["access_token"]
    admin_h = {"Authorization": f"Bearer {admin_tok}"}

    buyer_tok = client.post(
        "/api/v1/auth/login",
        data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"},
    ).json()["access_token"]
    buyer_h = {"Authorization": f"Bearer {buyer_tok}"}

    v1_id, v1_h = _register_and_verify_vendor("Kumari Cement House", "9842155001", admin_h)
    v2_id, v2_h = _register_and_verify_vendor("Thuckalay Steel Yard", "9842155002", admin_h)

    # Pick real material from catalogue
    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1").json()["items"][0]
    mat_id = mat["id"]

    # Builder cannot create vendor listing (403)
    assert client.post(
        "/api/v1/vendors/me/listings",
        json={"material_id": mat_id, "product_name": "Illegal", "unit": "Bags"},
        headers=buyer_h,
    ).status_code == 403

    # Vendor 1 adds branded listing -> starts as pending_review (NOT auto-published to builders)
    created = client.post(
        "/api/v1/vendors/me/listings",
        json={
            "material_id": mat_id,
            "product_name": "UltraTech OPC 53 Superfresh",
            "brand": "UltraTech",
            "specification": "IS 12269, 50 kg moisture-sealed bag",
            "unit": "Bags",
            "unit_price_paise": 39500,
            "gst_rate_bps": 2800,
            "gst_included": False,
            "availability_status": "in_stock",
            "min_order_qty": 25,
            "delivery_locations": ["Nagercoil", "Marthandam"],
        },
        headers=v1_h,
    )
    assert created.status_code == 200, created.text
    listing = created.json()
    assert listing["brand"] == "UltraTech"
    assert listing["listing_status"] == "pending_review"
    assert listing["min_order_qty"] == 25
    assert listing["delivery_locations"] == ["Nagercoil", "Marthandam"]

    # Pending listing must NOT appear in builder-facing approved listings yet
    before_pub = client.get(f"/api/v1/catalogue/materials/{mat_id}/listings").json()
    assert all(x["id"] != listing["id"] for x in before_pub["listings"])

    # Vendor 2 cannot edit or deactivate Vendor 1's listing (403)
    assert client.put(
        f"/api/v1/vendors/me/listings/{listing['id']}",
        json={"brand": "HijackedBrand"},
        headers=v2_h,
    ).status_code == 403
    assert client.post(
        f"/api/v1/vendors/me/listings/{listing['id']}/deactivate",
        headers=v2_h,
    ).status_code == 403

    # Admin approves listing -> appears in approved builder listings + upserts verified material mapping
    assert client.get("/api/v1/admin/listings", headers=v1_h).status_code == 403
    adm_q = client.get("/api/v1/admin/listings?status=pending_review", headers=admin_h).json()
    assert any(x["id"] == listing["id"] for x in adm_q["listings"])

    rev = client.post(
        f"/api/v1/admin/listings/{listing['id']}/review",
        json={"decision": "approved", "notes": "Brand & spec verified"},
        headers=admin_h,
    )
    assert rev.status_code == 200
    assert rev.json()["listing_status"] == "approved"

    # Builder-facing /catalogue/materials/{id}/listings & /vendors show approved listing cleanly separated
    after_pub = client.get(f"/api/v1/catalogue/materials/{mat_id}/listings").json()
    assert any(x["id"] == listing["id"] and x["brand"] == "UltraTech" for x in after_pub["listings"])

    vendors_resp = client.get(f"/api/v1/catalogue/materials/{mat_id}/vendors").json()
    assert any(x["id"] == listing["id"] for x in vendors_resp["approved_listings"])
    assert len(client.get(f"/api/v1/vendors/{v1_id}/listings").json()) >= 1

    # Vendor edits price -> reverts to pending_review; deactivate hides from public
    upd = client.put(
        f"/api/v1/vendors/me/listings/{listing['id']}",
        json={"unit_price_paise": 41000},
        headers=v1_h,
    )
    assert upd.status_code == 200
    assert upd.json()["listing_status"] == "pending_review"

    deact = client.post(f"/api/v1/vendors/me/listings/{listing['id']}/deactivate", headers=v1_h)
    assert deact.status_code == 200 and deact.json()["is_active"] is False
    assert all(x["id"] != listing["id"] for x in client.get(f"/api/v1/vendors/{v1_id}/listings").json())
