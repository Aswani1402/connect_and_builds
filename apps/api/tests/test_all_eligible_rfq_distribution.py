import json
import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.src.main import app
from packages.db.models import (
    Material,
    RFQVendorInvitation,
    Service,
    ServiceCategory,
    Vendor,
    VendorProductListing,
    VendorServiceMapping,
)
from packages.db.session import SessionLocal
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _register_verified_vendor(name: str, phone: str, town: str, admin_headers: dict):
    suf = uuid.uuid4().hex[:8]
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"v_elig_{suf}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{name} Manager",
            "phone": phone,
            "business_name": name,
            "town": town,
            "pincode": "629001",
            "address": f"Main Road, {town}",
            "org_type": "vendor",
        }),
    )
    assert reg.status_code == 200, reg.text
    rj = reg.json()
    vh = {"Authorization": f"Bearer {rj['access_token']}"}
    q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_headers).json()
    verif = next(x for x in q if x["vendor_id"] == rj["vendor_id"])
    rev = client.post(
        f"/api/v1/admin/verifications/{verif['id']}/review",
        json={"decision": "approve", "notes": "Batch 5 verification"},
        headers=admin_headers,
    )
    assert rev.status_code == 200
    return rj["vendor_id"], vh


def test_all_eligible_rfq_distribution_and_eligibility_guards():
    suf = uuid.uuid4().hex[:6]
    admin_tok = client.post(
        "/api/v1/auth/login",
        data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"},
    ).json()["access_token"]
    admin_h = {"Authorization": f"Bearer {admin_tok}"}

    created_vids = []
    # Pick existing seeded materials so test_health_and_catalogue counts (6319/10) stay pristine
    mats = client.get("/api/v1/catalogue/materials?limit=2").json()["items"]
    mat_id, mat_name = mats[0]["id"], mats[0]["name"]
    mat_unit = mats[0].get("unit") or "Bags"
    other_mat_id = mats[1]["id"]

    db = SessionLocal()
    try:
        scat = ServiceCategory(id=f"bscat_{suf}", name=f"Crane Hire {suf}", slug=f"crane-hire-{suf}", sort_order=99, is_active=True)
        db.add(scat)
        db.flush()
        svc = Service(
            id=f"bsvc_{suf}",
            service_category_id=scat.id,
            service_code=f"SRV-B5-{suf}",
            name=f"Mobile Crane 20T {suf}",
            slug=f"mobile-crane-{suf}",
            provider_type="equipment_rental",
            pricing_unit="Hour",
            is_active=True,
        )
        db.add(svc)
        db.commit()
        svc_id, svc_name = svc.id, svc.name
    finally:
        db.close()

    try:
        # 1. Verified Nagercoil supplier with approved listing for mat_id
        v_ok_id, v_ok_h = _register_verified_vendor(f"Eligible Nagercoil {suf}", "9842105501", "Nagercoil", admin_h)
        created_vids.append(v_ok_id)
        pl_ok = client.post(
            "/api/v1/vendors/me/listings",
            json={
                "material_id": mat_id,
                "product_name": "Nagercoil Cement Bag",
                "brand": "Ramco",
                "unit": mat_unit,
                "unit_price_paise": 39500,
                "gst_rate_bps": 2800,
                "delivery_locations": ["Nagercoil"],
            },
            headers=v_ok_h,
        ).json()
        assert client.post(
            f"/api/v1/admin/listings/{pl_ok['id']}/review",
            json={"decision": "approved"},
            headers=admin_h,
        ).status_code == 200

        # 2. Verified vendor in Marthandam with approved listing for mat_id (wrong location when Nagercoil requested)
        v_loc_id, v_loc_h = _register_verified_vendor(f"Marthandam Supplier {suf}", "9842105502", "Marthandam", admin_h)
        created_vids.append(v_loc_id)
        pl_loc = client.post(
            "/api/v1/vendors/me/listings",
            json={
                "material_id": mat_id,
                "product_name": "Marthandam Cement Bag",
                "brand": "Dalmia",
                "unit": mat_unit,
                "unit_price_paise": 39000,
                "gst_rate_bps": 2800,
                "delivery_locations": ["Marthandam"],
            },
            headers=v_loc_h,
        ).json()
        assert client.post(
            f"/api/v1/admin/listings/{pl_loc['id']}/review",
            json={"decision": "approved"},
            headers=admin_h,
        ).status_code == 200

        # 3. Verified vendor in Nagercoil with ONLY another material (wrong material) + pending listing on mat_id
        v_wrong_id, v_wrong_h = _register_verified_vendor(f"Other Mat Nagercoil {suf}", "9842105503", "Nagercoil", admin_h)
        created_vids.append(v_wrong_id)
        pl_other = client.post(
            "/api/v1/vendors/me/listings",
            json={
                "material_id": other_mat_id,
                "product_name": "Other Material",
                "unit": "Unit",
                "unit_price_paise": 6000,
                "delivery_locations": ["Nagercoil"],
            },
            headers=v_wrong_h,
        ).json()
        client.post(f"/api/v1/admin/listings/{pl_other['id']}/review", json={"decision": "approved"}, headers=admin_h)
        # Pending (not approved) listing for mat_id MUST NOT grant eligibility
        client.post(
            "/api/v1/vendors/me/listings",
            json={
                "material_id": mat_id,
                "product_name": "Pending Cement",
                "unit": mat_unit,
                "unit_price_paise": 38000,
                "delivery_locations": ["Nagercoil"],
            },
            headers=v_wrong_h,
        )

        # 4. Unverified vendor in Nagercoil (even if seeded approved listing directly) MUST be blocked
        reg_unv = client.post(
            "/api/v1/auth/register",
            json=registration_payload({
                "email": f"v_unv_{suf}@example.com",
                "password": "VendorPass@2026",
                "full_name": "Unverified Mgr",
                "phone": "9842105504",
                "business_name": f"Unverified Org {suf}",
                "town": "Nagercoil",
                "pincode": "629001",
                "address": "Nagercoil",
                "org_type": "vendor",
            }),
        ).json()
        v_unv_h = {"Authorization": f"Bearer {reg_unv['access_token']}"}
        created_vids.append(reg_unv["vendor_id"])
        db = SessionLocal()
        try:
            db.add(
                VendorProductListing(
                    vendor_id=reg_unv["vendor_id"],
                    material_id=mat_id,
                    product_name="Unverified Listing",
                    unit=mat_unit,
                    unit_price_paise=35000,
                    listing_status="approved",
                    is_active=True,
                    delivery_locations=json.dumps(["Nagercoil"]),
                )
            )
            db.add(
                VendorServiceMapping(
                    vendor_id=v_ok_id,
                    service_id=svc_id,
                    mapping_status="verified",
                    mapping_source="admin",
                    service_unit="Hour",
                    service_area="Nagercoil",
                    is_active=True,
                )
            )
            db.commit()
        finally:
            db.close()

        # Builder creates Requirement -> all_eligible RFQ (location Nagercoil) AND invite_only RFQ
        b_reg = client.post(
            "/api/v1/auth/register",
            json=registration_payload({
                "email": f"b_elig_{suf}@example.com",
                "password": "BuilderPass@2026",
                "full_name": "Elig Builder",
                "phone": "9842105599",
                "business_name": f"Elig Infra {suf}",
                "town": "Nagercoil",
                "pincode": "629001",
                "address": "Site X",
                "org_type": "builder",
            }),
        ).json()
        b_h = {"Authorization": f"Bearer {b_reg['access_token']}"}
        proj = client.post(
            "/api/v1/projects",
            json={"name": "Proj B5", "site_address": "Nagercoil", "town": "Nagercoil", "pincode": "629001", "budget_paise": 10000000},
            headers=b_h,
        ).json()

        req_all = client.post(
            "/api/v1/procurement/requirements",
            json={
                "project_id": proj["id"],
                "title": "All Eligible Mat RFQ",
                "delivery_address": "Nagercoil Site",
                "items": [{"material_id": mat_id, "material_name": mat_name, "quantity": 100, "unit": mat_unit}],
            },
            headers=b_h,
        ).json()
        rfq_all = client.post(
            "/api/v1/procurement/rfqs",
            json={"requirement_id": req_all["requirement_id"], "eligibility_mode": "all_eligible", "eligibility_location": "Nagercoil"},
            headers=b_h,
        ).json()
        rfq_all_id = rfq_all["rfq_id"]

        req_inv = client.post(
            "/api/v1/procurement/requirements",
            json={
                "project_id": proj["id"],
                "title": "Invite Only Mat RFQ",
                "delivery_address": "Nagercoil Site",
                "items": [{"material_id": mat_id, "material_name": mat_name, "quantity": 50, "unit": mat_unit}],
            },
            headers=b_h,
        ).json()
        rfq_inv = client.post(
            "/api/v1/procurement/rfqs",
            json={"requirement_id": req_inv["requirement_id"], "eligibility_mode": "invite_only"},
            headers=b_h,
        ).json()
        rfq_inv_id = rfq_inv["rfq_id"]

        # Builder eligible-vendors endpoint includes v_ok_id and excludes v_loc_id, v_wrong_id, unverified
        elig_list = client.get(f"/api/v1/procurement/rfqs/{rfq_all_id}/eligible-vendors", headers=b_h)
        assert elig_list.status_code == 200, elig_list.text
        elig_ids = {x["vendor_id"] for x in elig_list.json()["eligible_vendors"]}
        assert v_ok_id in elig_ids
        assert v_loc_id not in elig_ids
        assert v_wrong_id not in elig_ids
        assert reg_unv["vendor_id"] not in elig_ids

        # Anonymous submission stays strictly blocked
        assert client.post(
            "/api/v1/procurement/quotes",
            json={"rfq_id": rfq_all_id, "items": [{"material_name": mat_name, "quantity": 100, "unit": mat_unit, "unit_price_paise": 39500}]},
        ).status_code == 401

        # Vendor list_rfqs visibility checks
        ok_list = client.get("/api/v1/procurement/rfqs", headers=v_ok_h).json()
        assert any(x["id"] == rfq_all_id and x["access_type"] == "all_eligible" for x in ok_list)
        assert all(x["id"] != rfq_inv_id for x in ok_list)

        for h in (v_loc_h, v_wrong_h, v_unv_h):
            lst = client.get("/api/v1/procurement/rfqs", headers=h).json()
            assert all(x["id"] != rfq_all_id for x in lst)
            assert client.get(f"/api/v1/procurement/rfqs/{rfq_all_id}", headers=h).status_code == 403
            q_bad = client.post(
                "/api/v1/procurement/quotes",
                json={"rfq_id": rfq_all_id, "items": [{"material_name": mat_name, "quantity": 100, "unit": mat_unit, "unit_price_paise": 39500}]},
                headers=h,
            )
            assert q_bad.status_code == 403

        # v_ok_id CANNOT access invite_only RFQ
        assert client.get(f"/api/v1/procurement/rfqs/{rfq_inv_id}", headers=v_ok_h).status_code == 403
        assert client.post(
            "/api/v1/procurement/quotes",
            json={"rfq_id": rfq_inv_id, "items": [{"material_name": mat_name, "quantity": 50, "unit": mat_unit, "unit_price_paise": 39500}]},
            headers=v_ok_h,
        ).status_code == 403

        # v_ok_id opens public-form -> eligible_vendor -> submits quote (and tampered quantity fails 400)
        pf = client.get(f"/api/v1/procurement/public-form/{rfq_all_id}", headers=v_ok_h)
        assert pf.status_code == 200 and pf.json()["can_submit"] is True and pf.json()["submission_mode"] == "eligible_vendor"

        tamper_q = client.post(
            "/api/v1/procurement/quotes",
            json={"rfq_id": rfq_all_id, "items": [{"material_name": mat_name, "quantity": 999, "unit": mat_unit, "unit_price_paise": 39500}]},
            headers=v_ok_h,
        )
        assert tamper_q.status_code == 400

        good_q = client.post(
            "/api/v1/procurement/quotes",
            json={"rfq_id": rfq_all_id, "items": [{"material_name": mat_name, "quantity": 100, "unit": mat_unit, "unit_price_paise": 39500, "tax_rate_bps": 2800}]},
            headers=v_ok_h,
        )
        assert good_q.status_code == 200, good_q.text

        # Verify zero duplicate invitations were created for (rfq_all_id, v_ok_id)
        db = SessionLocal()
        try:
            inv_cnt = db.query(RFQVendorInvitation).filter(
                RFQVendorInvitation.rfq_id == rfq_all_id, RFQVendorInvitation.vendor_id == v_ok_id
            ).count()
            assert inv_cnt == 1
        finally:
            db.close()

        # Service all_eligible RFQ works identically for v_ok_id via VendorServiceMapping
        req_svc = client.post(
            "/api/v1/procurement/requirements",
            json={
                "project_id": proj["id"],
                "title": "All Eligible Crane RFQ",
                "delivery_address": "Nagercoil Site",
                "items": [{"service_id": svc_id, "requirement_kind": "equipment", "material_name": svc_name, "quantity": 8, "unit": "Hour"}],
            },
            headers=b_h,
        ).json()
        rfq_svc = client.post(
            "/api/v1/procurement/rfqs",
            json={"requirement_id": req_svc["requirement_id"], "eligibility_mode": "all_eligible", "eligibility_location": "Nagercoil"},
            headers=b_h,
        ).json()
        assert client.post(
            "/api/v1/procurement/quotes",
            json={"rfq_id": rfq_svc["rfq_id"], "items": [{"material_name": svc_name, "quantity": 8, "unit": "Hour", "unit_price_paise": 180000}]},
            headers=v_ok_h,
        ).status_code == 200
    finally:
        # Keep public vendor directory count (272) pristine for subsequent test_health_and_catalogue
        if created_vids:
            db = SessionLocal()
            try:
                db.query(Vendor).filter(Vendor.id.in_(created_vids)).update({"is_public_directory": False}, synchronize_session=False)
                db.commit()
            finally:
                db.close()
