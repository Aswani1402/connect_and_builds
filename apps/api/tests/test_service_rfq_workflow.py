import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.src.main import app
from packages.db.models import Service, ServiceCategory, Vendor, VendorServiceMapping
from packages.db.session import SessionLocal
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def test_service_rfq_workflow_and_provider_separation():
    suf = uuid.uuid4().hex[:6]
    db = SessionLocal()
    try:
        cat = ServiceCategory(
            id=f"scat_{suf}",
            name=f"Heavy Earthwork {suf}",
            slug=f"heavy-earthwork-{suf}",
            description="Machinery & site preparation",
            sort_order=1,
            is_active=True,
        )
        db.add(cat)
        db.flush()

        svc = Service(
            id=f"svc_{suf}",
            service_category_id=cat.id,
            service_code=f"SRV-{suf}-1",
            name=f"JCB Backhoe Loader {suf}",
            slug=f"jcb-backhoe-{suf}",
            provider_type="equipment_rental",
            pricing_unit="Hour",
            description="Hourly JCB hire with operator",
            is_active=True,
        )
        db.add(svc)

        v_ok = Vendor(
            id=f"vnd_sok_{suf}",
            name=f"Approved Fleet {suf}",
            phone="9842108811",
            town="Nagercoil",
            pincode="629001",
            district="Kanyakumari",
            state="Tamil Nadu",
            verification_status="verified",
            is_verified=True,
            is_active=True,
            is_public_directory=True,
        )
        v_cand = Vendor(
            id=f"vnd_scand_{suf}",
            name=f"Candidate Fleet {suf}",
            phone="9842108822",
            town="Marthandam",
            pincode="629165",
            district="Kanyakumari",
            state="Tamil Nadu",
            verification_status="unverified",
            is_verified=False,
            is_active=True,
            is_public_directory=True,
        )
        db.add_all([v_ok, v_cand])
        db.flush()

        db.add_all([
            VendorServiceMapping(
                id=f"vsm_ok_{suf}",
                vendor_id=v_ok.id,
                service_id=svc.id,
                mapping_status="verified",
                mapping_source="admin",
                service_unit="Hour",
                is_active=True,
            ),
            VendorServiceMapping(
                id=f"vsm_cand_{suf}",
                vendor_id=v_cand.id,
                service_id=svc.id,
                mapping_status="candidate",
                mapping_source="directory",
                service_unit="Hour",
                is_active=True,
            ),
        ])
        db.commit()
        svc_id = svc.id
        svc_name = svc.name
    finally:
        db.close()

    buyer_email = f"b_svc_{suf}@example.com"
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": buyer_email,
            "password": "BuilderPass@2026",
            "full_name": "Service Buyer",
            "phone": "9842108877",
            "business_name": f"Service Builder Org {suf}",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "15 Water Tank Road",
            "org_type": "builder",
        }),
    )
    assert reg.status_code == 200, reg.text
    buyer_headers = {"Authorization": f"Bearer {reg.json()['access_token']}"}

    proj = client.post(
        "/api/v1/projects",
        json={
            "name": "Excavation & Site Work",
            "site_address": "15 Water Tank Road, Nagercoil",
            "town": "Nagercoil",
            "pincode": "629001",
            "budget_paise": 50000000,
        },
        headers=buyer_headers,
    )
    assert proj.status_code == 200, proj.text
    project_id = proj.json()["id"]

    # Builder-facing service catalogue exposes verified mappings only.
    v_res = client.get(f"/api/v1/services/{svc_id}/vendors")
    assert v_res.status_code == 200, v_res.text
    v_data = v_res.json()
    assert "approved_vendors" in v_data and "candidate_vendors" in v_data
    assert v_data["approved_count"] == 1 and v_data["approved_vendors"][0]["vendor_id"] == f"vnd_sok_{suf}"
    assert v_data["candidate_count"] == 0
    assert v_data["candidate_vendors"] == []
    assert all(v["is_verified"] for v in v_data["approved_vendors"])

    # Create service / machinery + labour requirement then issue RFQ with full service scope metadata
    req_res = client.post(
        "/api/v1/procurement/requirements",
        json={
            "project_id": project_id,
            "title": "Foundation Excavation & Mason Crew",
            "delivery_address": "15 Water Tank Road, Nagercoil",
            "instructions": "Mobilize machinery before 7 AM with operator.",
            "items": [
                {
                    "service_id": svc_id,
                    "requirement_kind": "equipment",
                    "material_name": svc_name,
                    "quantity": 16,
                    "unit": "Hour",
                    "duration_text": "2 Days",
                    "capacity_or_workers": "1 Excavator + Operator",
                    "spec_notes": "Hard soil excavation",
                },
                {
                    "requirement_kind": "labour",
                    "material_name": "Masonry Team",
                    "subcategory_name": "Civil Crew",
                    "quantity": 6,
                    "unit": "Shift",
                    "duration_text": "5 Days",
                    "capacity_or_workers": "6 Masons + 4 Helpers",
                    "spec_notes": "Plastering & brickwork",
                },
            ],
        },
        headers=buyer_headers,
    )
    assert req_res.status_code == 200, req_res.text
    req_data = req_res.json()
    assert req_data["requirement_type"] == "service"

    rfq_create = client.post(
        "/api/v1/procurement/rfqs",
        json={
            "requirement_id": req_data["requirement_id"],
            "eligibility_mode": "all_eligible",
            "eligibility_location": "Nagercoil",
        },
        headers=buyer_headers,
    )
    assert rfq_create.status_code == 200, rfq_create.text
    rfq_id = rfq_create.json()["rfq_id"]

    req_detail = client.get(f"/api/v1/procurement/requirements/{req_data['id']}", headers=buyer_headers)
    assert req_detail.status_code == 200, req_detail.text
    detail_json = req_detail.json()
    assert detail_json["requirement_type"] == "service"
    assert detail_json["instructions"] == "Mobilize machinery before 7 AM with operator."
    assert len(detail_json["items"]) == 2
    assert detail_json["items"][0]["service_id"] == svc_id
    assert detail_json["items"][0]["requirement_kind"] == "equipment"
    assert detail_json["items"][0]["duration_text"] == "2 Days"
    assert detail_json["items"][0]["capacity_or_workers"] == "1 Excavator + Operator"
    assert detail_json["items"][1]["requirement_kind"] == "labour"

    rfq_detail = client.get(f"/api/v1/procurement/rfqs/{rfq_id}", headers=buyer_headers)
    assert rfq_detail.status_code == 200, rfq_detail.text
    rfq_json = rfq_detail.json()
    assert rfq_json["eligibility_mode"] == "all_eligible"
    assert rfq_json["eligibility_location"] == "Nagercoil"
    equip_line = next(x for x in rfq_json["line_items"] if x["requirement_kind"] == "equipment")
    labour_line = next(x for x in rfq_json["line_items"] if x["requirement_kind"] == "labour")
    assert equip_line["duration_text"] == "2 Days"
    assert equip_line["capacity_or_workers"] == "1 Excavator + Operator"

    pub_form = client.get(f"/api/v1/procurement/public-form/{rfq_id}")
    assert pub_form.status_code == 200, pub_form.text
    pub_json = pub_form.json()
    assert pub_json["eligibility_mode"] == "all_eligible"
    pub_equip = next(x for x in pub_json["line_items"] if x["requirement_kind"] == "equipment")
    pub_labour = next(x for x in pub_json["line_items"] if x["requirement_kind"] == "labour")
    assert pub_equip["service_id"] == svc_id
    assert pub_labour["requirement_kind"] == "labour"
