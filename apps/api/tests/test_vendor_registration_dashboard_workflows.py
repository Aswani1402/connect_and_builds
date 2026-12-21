"""Vendor registration, profile persistence, public contact privacy, review and
cross-vendor isolation workflows against the real isolated database."""
import json
import os
import sys
import uuid

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.models import AuditLog, Vendor, VendorVerification
from packages.db.session import SessionLocal

client = TestClient(app)
API = "/api/v1"


def _headers(username: str, password: str) -> dict:
    res = client.post(f"{API}/auth/login", data={"username": username, "password": password})
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


def _admin_headers() -> dict:
    return _headers("admin@nanjilbuilds.in", "Admin@Nanjil2026")


def _unique_phone() -> str:
    return f"9843{uuid.uuid4().int % 1000000:06d}"


def _register_vendor_full(**overrides):
    suf = uuid.uuid4().hex[:8]
    phone = _unique_phone()
    payload = registration_payload({
        "email": f"vwf_{suf}@example.com",
        "password": "VendorPass@2026",
        "full_name": "Vendor Owner",
        "phone": phone,
        "business_name": f"Kanyakumari Build Depot {suf}",
        "contact_person": "Ramesh Kumar",
        "business_phone": "+91 98421 77001",
        "whatsapp_number": "919842177002",
        "town": "Nagercoil",
        "district": "Kanyakumari",
        "state": "Tamil Nadu",
        "pincode": "629001",
        "address": "18 Main Bazaar Road, Nagercoil",
        "gstin": "33abcde1234f1z5",
        "description": "Cement, steel and aggregates supplier across Kanyakumari district.",
        "logo_url": "https://cdn.example.com/logos/kumari.png",
        "whatsapp_opt_in": True,
        "org_type": "vendor",
    })
    payload.update(overrides)
    return client.post(f"{API}/auth/register", json=payload), phone


def test_vendor_registration_persists_profile_and_public_contact_after_approval():
    reg_resp, _phone = _register_vendor_full()
    assert reg_resp.status_code == 200, reg_resp.text
    reg = reg_resp.json()
    vendor_id = reg["vendor_id"]
    vendor_h = {"Authorization": f"Bearer {reg['access_token']}"}
    admin_h = _admin_headers()

    # Profile fields are persisted to the real database and returned by /vendors/me.
    db = SessionLocal()
    try:
        row = db.query(Vendor).filter_by(id=vendor_id).first()
        assert row is not None
        assert row.contact_person == "Ramesh Kumar"
        assert row.phone == "+91 98421 77001"
        assert row.whatsapp_number == "919842177002"
        assert row.district == "Kanyakumari"
        assert row.state == "Tamil Nadu"
        assert row.pincode == "629001"
        assert row.gstin == "33ABCDE1234F1Z5"
        assert "aggregates" in (row.description or "")
        assert row.logo_url == "https://cdn.example.com/logos/kumari.png"
        assert row.verification_status == "pending"
        assert row.is_verified is False
        assert row.is_public_directory is False
        verif = db.query(VendorVerification).filter_by(vendor_id=vendor_id).order_by(
            VendorVerification.created_at.desc()
        ).first()
        assert verif is not None and verif.status == "pending"
    finally:
        db.close()

    me = client.get(f"{API}/vendors/me", headers=vendor_h)
    assert me.status_code == 200, me.text
    me_body = me.json()
    assert me_body["contact_person"] == "Ramesh Kumar"
    assert me_body["phone"] == "+91 98421 77001"
    assert me_body["whatsapp_number"] == "919842177002"
    assert me_body["district"] == "Kanyakumari"
    assert me_body["state"] == "Tamil Nadu"
    assert me_body["gstin"] == "33ABCDE1234F1Z5"
    assert me_body["description"].startswith("Cement, steel")
    assert me_body["logo_url"].endswith("/kumari.png")
    assert me_body["latest_verification"]["status"] == "pending"
    assert me_body["verification_status"] == "pending"

    # Pending self-registered vendor is not exposed publicly.
    hidden = client.get(f"{API}/vendors/{vendor_id}")
    assert hidden.status_code == 404

    # Admin approves -> public profile exposes actual phone and description/logo,
    # but never private contact_person, org, consent or verification internals.
    pending = client.get(f"{API}/admin/verifications?status=pending", headers=admin_h).json()
    my_verif = next(v for v in pending if v["vendor_id"] == vendor_id)
    approved = client.post(
        f"{API}/admin/verifications/{my_verif['id']}/review",
        json={"decision": "approve", "notes": "GST and premises checked"},
        headers=admin_h,
    )
    assert approved.status_code == 200, approved.text

    public = client.get(f"{API}/vendors/{vendor_id}")
    assert public.status_code == 200, public.text
    pub = public.json()
    assert pub["phone"] == "+91 98421 77001"
    assert pub["description"].startswith("Cement, steel")
    assert pub["logo_url"].endswith("/kumari.png")
    assert pub["whatsapp_number"] == "919842177002"
    assert pub["town"] == "Nagercoil"
    assert pub["district"] == "Kanyakumari"
    assert pub["is_verified"] is True
    for private_field in (
        "contact_person",
        "gstin",
        "org_id",
        "whatsapp_opt_in",
        "verification_status",
        "latest_verification",
        "claimed_by_user_id",
        "source_url",
        "lead_origin",
    ):
        assert private_field not in pub

    # Public list also exposes the reachable business phone, never private contacts.
    listed = client.get(f"{API}/vendors?q={pub['name'][:20]}&limit=100").json()
    item = next(v for v in listed["items"] if v["id"] == vendor_id)
    assert item["phone"] == "+91 98421 77001"
    assert item["description"].startswith("Cement, steel")
    assert item["logo_url"].endswith("/kumari.png")
    assert "contact_person" not in item


def test_vendor_registration_and_profile_validation_and_cross_vendor_ownership():
    # Invalid vendor registration inputs are rejected before persistence.
    bad_cases = [
        {"business_phone": "123"},
        {"whatsapp_number": "12-34"},
        {"pincode": "12345"},
        {"gstin": "NOTAGSTIN"},
        {"logo_url": "javascript:alert(1)"},
    ]
    for bad in bad_cases:
        before = client.get(f"{API}/vendors?limit=1").json()["total"]
        resp, _ = _register_vendor_full(**bad)
        assert resp.status_code == 400, (bad, resp.text)
        assert client.get(f"{API}/vendors?limit=1").json()["total"] == before

    r1, _ = _register_vendor_full()
    r2, _ = _register_vendor_full()
    assert r1.status_code == 200 and r2.status_code == 200
    v1 = r1.json()
    v2 = r2.json()
    h1 = {"Authorization": f"Bearer {v1['access_token']}"}
    h2 = {"Authorization": f"Bearer {v2['access_token']}"}
    buyer_h = _headers("buyer@kbuilders.in", "Buyer@Kbuild2026")

    # Persistent editing persists all editable fields to the database.
    upd = client.put(
        f"{API}/vendors/me",
        json={
            "contact_person": "Suresh Nair",
            "whatsapp_number": "+91 98421 77999",
            "district": "Thiruvananthapuram",
            "state": "Kerala",
            "town": "Neyyattinkara",
            "pincode": "695121",
            "gstin": "32ABCDE1234F1Z5",
            "description": "Updated description for public buyers.",
            "logo_url": "https://cdn.example.com/logos/updated.webp",
        },
        headers=h1,
    )
    assert upd.status_code == 200, upd.text
    body = upd.json()["vendor"]
    assert body["contact_person"] == "Suresh Nair"
    assert body["whatsapp_number"] == "+91 98421 77999"
    assert body["district"] == "Thiruvananthapuram"
    assert body["state"] == "Kerala"
    assert body["pincode"] == "695121"
    assert body["gstin"] == "32ABCDE1234F1Z5"
    assert body["description"] == "Updated description for public buyers."
    assert body["logo_url"].endswith("/updated.webp")

    db = SessionLocal()
    try:
        row = db.query(Vendor).filter_by(id=v1["vendor_id"]).first()
        assert row.description == "Updated description for public buyers."
        assert row.logo_url.endswith("/updated.webp")
        assert row.whatsapp_number == "+91 98421 77999"
        assert row.gstin == "32ABCDE1234F1Z5"
    finally:
        db.close()

    # Invalid edit values are rejected without mutating stored data.
    for bad in (
        {"pincode": "123"},
        {"gstin": "BAD"},
        {"logo_url": "data:text/html;base64,PHNjcmlwdD4="},
        {"whatsapp_number": "123"},
    ):
        res = client.put(f"{API}/vendors/me", json=bad, headers=h1)
        assert res.status_code == 400, (bad, res.text)
    unchanged = client.get(f"{API}/vendors/me", headers=h1).json()
    assert unchanged["pincode"] == "695121"
    assert unchanged["gstin"] == "32ABCDE1234F1Z5"

    # Protected verification fields cannot be mass-assigned by the owner.
    mass = client.put(
        f"{API}/vendors/me",
        json={"description": "Safe edit", "is_verified": True, "verification_status": "verified", "trust_level": "preferred"},
        headers=h1,
    )
    assert mass.status_code == 200, mass.text
    assert mass.json()["vendor"]["is_verified"] is False
    assert mass.json()["vendor"]["verification_status"] == "pending"
    assert mass.json()["vendor"]["description"] == "Safe edit"

    # Other vendors and builders cannot read or edit this vendor's private profile.
    assert client.get(f"{API}/vendors/me", headers={}).status_code == 401
    assert client.put(f"{API}/vendors/{v1['vendor_id']}", json={"description": "Hijack"}, headers=h2).status_code == 403
    assert client.put(f"{API}/vendors/{v1['vendor_id']}", json={"description": "Hijack"}, headers=buyer_h).status_code == 403
    assert client.get(f"{API}/vendors/{v1['vendor_id']}/listings").status_code == 404  # not yet public/approved
    own = client.get(f"{API}/vendors/me", headers=h2).json()
    assert own["description"].startswith("Cement")


def test_vendor_verification_pending_rejected_resubmitted_approved_visibility():
    reg_resp, _ = _register_vendor_full()
    assert reg_resp.status_code == 200
    reg = reg_resp.json()
    vendor_id = reg["vendor_id"]
    vendor_h = {"Authorization": f"Bearer {reg['access_token']}"}
    admin_h = _admin_headers()
    buyer_h = _headers("buyer@kbuilders.in", "Buyer@Kbuild2026")

    # Vendor submits verification documents.
    submitted = client.post(
        f"{API}/vendors/{vendor_id}/verification",
        json={
            "document_type": "gst_certificate",
            "document_url": "https://docs.example.com/gst.pdf",
            "notes": "GST certificate attached",
        },
        headers=vendor_h,
    )
    assert submitted.status_code == 200, submitted.text
    sb = submitted.json()
    assert sb["verification_status"] == "pending"
    assert sb["latest_verification"]["status"] == "pending"
    assert sb["latest_verification"]["document_type"] == "gst_certificate"
    verif_id = sb["verification_id"]

    # Non-admin cannot review verifications.
    forbidden = client.post(
        f"{API}/admin/verifications/{verif_id}/review",
        json={"decision": "approve"},
        headers=vendor_h,
    )
    assert forbidden.status_code == 403
    assert client.post(
        f"{API}/admin/verifications/{verif_id}/review",
        json={"decision": "approve"},
        headers=buyer_h,
    ).status_code == 403

    # Rejection requires a reason and becomes visible to the owner.
    missing_reason = client.post(
        f"{API}/admin/verifications/{verif_id}/review",
        json={"decision": "reject"},
        headers=admin_h,
    )
    assert missing_reason.status_code == 400
    rejected = client.post(
        f"{API}/admin/verifications/{verif_id}/review",
        json={"decision": "reject", "reason": "GST number mismatch"},
        headers=admin_h,
    )
    assert rejected.status_code == 200, rejected.text
    me_rej = client.get(f"{API}/vendors/me", headers=vendor_h).json()
    assert me_rej["verification_status"] == "rejected"
    assert me_rej["is_verified"] is False
    assert me_rej["latest_verification"]["status"] == "rejected"
    assert me_rej["latest_verification"]["rejection_reason"] == "GST number mismatch"
    assert client.get(f"{API}/vendors/{vendor_id}").status_code == 404

    # Resubmission returns to pending; admin approval makes profile public and verified.
    resub = client.post(
        f"{API}/vendors/{vendor_id}/verification",
        json={
            "document_type": "gst_certificate",
            "document_url": "https://docs.example.com/gst-corrected.pdf",
            "notes": "Corrected GST certificate",
        },
        headers=vendor_h,
    )
    assert resub.status_code == 200
    assert resub.json()["verification_status"] == "pending"
    me_pending = client.get(f"{API}/vendors/me", headers=vendor_h).json()
    assert me_pending["latest_verification"]["status"] == "pending"

    approved = client.post(
        f"{API}/admin/verifications/{resub.json()['verification_id']}/review",
        json={"decision": "approve", "notes": "Reviewed corrected documents"},
        headers=admin_h,
    )
    assert approved.status_code == 200, approved.text
    me_ok = client.get(f"{API}/vendors/me", headers=vendor_h).json()
    assert me_ok["is_verified"] is True
    assert me_ok["verification_status"] == "verified"
    assert me_ok["latest_verification"]["status"] == "approved"
    assert client.get(f"{API}/vendors/{vendor_id}").status_code == 200

    db = SessionLocal()
    try:
        audits = db.query(AuditLog).filter_by(entity_id=vendor_id, action="VENDOR_VERIFICATION_DOC_SUBMITTED").all()
        assert len(audits) >= 2
        reviews = db.query(AuditLog).filter_by(action="VENDOR_VERIFICATION_REVIEWED").all()
        assert any(json.loads(a.details or "{}").get("vendor_id") == vendor_id for a in reviews)
    finally:
        db.close()


def test_vendor_materials_services_catalogue_review_and_cross_vendor_controls():
    admin_h = _admin_headers()
    r1, _ = _register_vendor_full()
    r2, _ = _register_vendor_full()
    assert r1.status_code == 200 and r2.status_code == 200
    v1 = r1.json()
    v2 = r2.json()
    h1 = {"Authorization": f"Bearer {v1['access_token']}"}
    h2 = {"Authorization": f"Bearer {v2['access_token']}"}

    # Approve vendor 1 so its reviewed catalogue relationships become public.
    pending = client.get(f"{API}/admin/verifications?status=pending", headers=admin_h).json()
    v1_verif = next(v for v in pending if v["vendor_id"] == v1["vendor_id"])
    assert client.post(
        f"{API}/admin/verifications/{v1_verif['id']}/review",
        json={"decision": "approve", "notes": "Approved"},
        headers=admin_h,
    ).status_code == 200

    cat = client.get(f"{API}/catalogue/materials?q=cement&limit=1").json()["items"][0]
    from packages.db.models import Service, ServiceCategory
    from packages.db.session import SessionLocal as _SessionLocal

    dbs = _SessionLocal()
    try:
        if dbs.query(Service).count() == 0:
            scat = ServiceCategory(name="Workflow Services", slug=f"workflow-services-{uuid.uuid4().hex[:6]}")
            dbs.add(scat)
            dbs.flush()
            dbs.add(
                Service(
                    service_category_id=scat.id,
                    service_code=f"SVC-WF-{uuid.uuid4().hex[:6]}",
                    name="Site Electrical Works",
                    slug=f"site-electrical-works-{uuid.uuid4().hex[:6]}",
                    pricing_unit="Job",
                )
            )
            dbs.commit()
    finally:
        dbs.close()

    svc_list = client.get(f"{API}/services?limit=5").json()
    svc_items = svc_list.get("items") or svc_list.get("services") or []
    assert svc_items, svc_list

    # Vendor 1 adds a material-linked product listing -> pending review, not public yet.
    listing_resp = client.post(
        f"{API}/vendors/me/listings",
        json={
            "material_id": cat["id"],
            "product_name": "Fresh OPC 53 Bag",
            "brand": "Kumari",
            "unit": "Bags",
            "unit_price_paise": 42000,
            "gst_rate_bps": 2800,
            "delivery_locations": ["Nagercoil", "Marthandam"],
        },
        headers=h1,
    )
    assert listing_resp.status_code == 200, listing_resp.text
    listing = listing_resp.json()
    assert listing["listing_status"] == "pending_review"
    assert all(x["id"] != listing["id"] for x in client.get(f"{API}/catalogue/materials/{cat['id']}/listings").json()["listings"])

    # Cross-vendor isolation for listings and services.
    assert client.put(f"{API}/vendors/me/listings/{listing['id']}", json={"brand": "Hijack"}, headers=h2).status_code == 403
    assert client.post(f"{API}/vendors/me/listings/{listing['id']}/deactivate", headers=h2).status_code == 403
    svc_resp = client.post(
        f"{API}/vendors/me/services",
        json={"service_id": svc_items[0]["id"], "service_area": "Kanyakumari", "notes": "Owned crew"},
        headers=h1,
    )
    assert svc_resp.status_code == 200, svc_resp.text
    svc = svc_resp.json()
    assert svc["mapping_status"] == "candidate"
    assert client.put(f"{API}/vendors/me/services/{svc['id']}", json={"notes": "Hijack"}, headers=h2).status_code == 403
    assert client.post(f"{API}/vendors/me/services/{svc['id']}/deactivate", headers=h2).status_code == 403

    # Admin approves the listing -> verified material mapping + public listing.
    admin_listings = client.get(f"{API}/admin/listings?status=pending_review", headers=admin_h).json()
    assert any(x["id"] == listing["id"] for x in admin_listings["listings"])
    review = client.post(
        f"{API}/admin/listings/{listing['id']}/review",
        json={"decision": "approved", "notes": "Verified"},
        headers=admin_h,
    )
    assert review.status_code == 200, review.text
    public_listings = client.get(f"{API}/catalogue/materials/{cat['id']}/listings").json()["listings"]
    assert any(x["id"] == listing["id"] for x in public_listings)

    # Admin reviews the service relationship -> public mapped services include it.
    candidates = client.get(f"{API}/admin/mappings?mapping_type=service&mapping_status=candidate&limit=100", headers=admin_h)
    assert candidates.status_code == 200, candidates.text
    cand_list = candidates.json()
    rows = cand_list.get("mappings") or cand_list.get("items") or []
    mine = next(r for r in rows if r["id"] == svc["id"])
    svc_review = client.post(
        f"{API}/admin/mappings/review",
        json={"mapping_type": "service", "mapping_id": mine["id"], "decision": "verified", "notes": "Approved"},
        headers=admin_h,
    )
    assert svc_review.status_code == 200, svc_review.text

    pub = client.get(f"{API}/vendors/{v1['vendor_id']}").json()
    assert any(m["material_id"] == cat["id"] for m in pub["mapped_materials"])
    assert any(s["service_id"] == svc_items[0]["id"] for s in pub["mapped_services"])
    assert "contact_person" not in pub
