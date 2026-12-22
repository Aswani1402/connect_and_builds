"""Task 13 closure tests: trust levels, admin user/org management, vendor service
listings, unit conversion, and the vendor-material reconciliation invariants.
"""
import os
import sys

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.src.core.units import convert_quantity, normalize_unit, units_compatible
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


def _login(username: str, password: str):
    return client.post("/api/v1/auth/login", data={"username": username, "password": password})


def _headers(username: str, password: str):
    res = _login(username, password)
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


def _admin_headers():
    return _headers("admin@nanjilbuilds.in", "Admin@Nanjil2026")


def test_unit_normalisation_and_conversion_helpers():
    assert normalize_unit("kg") == "Kg"
    assert normalize_unit("Kilograms") == "Kg"
    assert normalize_unit("sq.ft") == "Sqft"
    assert units_compatible("kg", "tonnes")
    assert not units_compatible("kg", "litre")
    assert float(convert_quantity(1000, "kg", "Tonnes")) == 1.0
    assert float(convert_quantity(1, "Feet", "Metre")) != 1.0

    import pytest

    with pytest.raises(ValueError):
        convert_quantity(1, "kg", "litre")
    with pytest.raises(ValueError):
        convert_quantity(-1, "kg", "Tonnes")


def test_catalogue_unit_endpoints():
    listing = client.get("/api/v1/catalogue/units")
    assert listing.status_code == 200
    units = {u["unit"] for u in listing.json()["units"]}
    assert {"Kg", "Tonnes", "Sqft", "Nos"}.issubset(units)

    ok = client.get(
        "/api/v1/catalogue/units/convert",
        params={"quantity": 1500, "from_unit": "kg", "to_unit": "tonnes"},
    )
    assert ok.status_code == 200
    assert ok.json()["converted_quantity_value"] == 1.5

    bad = client.get(
        "/api/v1/catalogue/units/convert",
        params={"quantity": 1, "from_unit": "kg", "to_unit": "litre"},
    )
    assert bad.status_code == 400


def test_admin_sets_graded_vendor_trust_level():
    admin_h = _admin_headers()
    vendors = client.get("/api/v1/admin/vendors?limit=1", headers=admin_h)
    assert vendors.status_code == 200
    vendor_id = vendors.json()["vendors"][0]["id"]

    invalid = client.post(
        f"/api/v1/admin/vendors/{vendor_id}/trust-level",
        headers=admin_h,
        json={"trust_level": "gold-plated"},
    )
    assert invalid.status_code == 400

    for level in ("basic", "trusted", "preferred", "unverified"):
        res = client.post(
            f"/api/v1/admin/vendors/{vendor_id}/trust-level",
            headers=admin_h,
            json={"trust_level": level},
        )
        assert res.status_code == 200, res.text
        assert res.json()["trust_level"] == level
        assert res.json()["is_verified"] is (level != "unverified")


def test_admin_user_and_org_management_with_safety_guards():
    admin_h = _admin_headers()

    users = client.get("/api/v1/admin/users", headers=admin_h)
    assert users.status_code == 200
    payload = users.json()
    assert payload["total"] >= 1
    admin_user = next(u for u in payload["users"] if u["role"] == "admin")

    # Cannot deactivate or demote the last active administrator.
    assert (
        client.patch(
            f"/api/v1/admin/users/{admin_user['id']}",
            headers=admin_h,
            json={"is_active": False},
        ).status_code
        == 400
    )
    assert (
        client.patch(
            f"/api/v1/admin/users/{admin_user['id']}",
            headers=admin_h,
            json={"role": "viewer"},
        ).status_code
        == 400
    )

    orgs = client.get("/api/v1/admin/organizations", headers=admin_h)
    assert orgs.status_code == 200
    assert orgs.json()["total"] >= 1
    org = orgs.json()["organizations"][0]

    bad = client.patch(
        f"/api/v1/admin/organizations/{org['id']}",
        headers=admin_h,
        json={"auto_approve_under_paise": 60000000, "second_approval_above_paise": 50000000},
    )
    assert bad.status_code == 400

    ok = client.patch(
        f"/api/v1/admin/organizations/{org['id']}",
        headers=admin_h,
        json={"auto_approve_under_paise": 5000000, "second_approval_above_paise": 50000000},
    )
    assert ok.status_code == 200
    assert ok.json()["auto_approve_under_paise"] == 5000000

    # A non-admin can never reach these management endpoints.
    buyer_h = _headers("buyer@kbuilders.in", "Buyer@Kbuild2026")
    assert client.get("/api/v1/admin/users", headers=buyer_h).status_code == 403
    assert client.get("/api/v1/admin/organizations", headers=buyer_h).status_code == 403


def test_vendor_service_listing_lifecycle_and_catalogue():
    from packages.db.session import SessionLocal
    from packages.db.models import Service, ServiceCategory

    db = SessionLocal()
    try:
        if db.query(Service).count() == 0:
            cat = ServiceCategory(name="Testing Services", slug="testing-services")
            db.add(cat)
            db.flush()
            db.add(
                Service(
                    service_category_id=cat.id,
                    service_code="SVC-TEST-001",
                    name="Test Site Electrical Works",
                    slug="test-site-electrical-works",
                    pricing_unit="Job",
                )
            )
            db.commit()
    finally:
        db.close()

    services = client.get("/api/v1/services")
    assert services.status_code == 200
    assert services.json()["total"] > 0

    vendor_h = None
    import uuid

    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"svc_vendor_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": "Service Vendor Manager",
            "phone": "9842155999",
            "business_name": "Kanyakumari Service Works",
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "1 Service Road",
            "org_type": "vendor",
        }),
    )
    assert reg.status_code == 200, reg.text
    vendor_h = {"Authorization": f"Bearer {reg.json()['access_token']}"}
    existing = client.get("/api/v1/vendors/me/services", headers=vendor_h)
    assert existing.status_code == 200, existing.text
    mapped = {row["service_id"] for row in existing.json()}
    candidates = [s["id"] for s in services.json()["items"] if s["id"] not in mapped]
    assert candidates, "seed should leave at least one unmapped service to declare"
    service_id = candidates[0]

    created = client.post(
        "/api/v1/vendors/me/services",
        headers=vendor_h,
        json={"service_id": service_id, "service_area": "Kanyakumari", "notes": "Test listing"},
    )
    assert created.status_code == 200, created.text
    body = created.json()
    assert body["service_id"] == service_id
    assert body["mapping_status"] == "candidate"
    assert body["mapping_source"] == "vendor_declared"

    # Duplicate active declaration is rejected.
    dup = client.post(
        "/api/v1/vendors/me/services",
        headers=vendor_h,
        json={"service_id": service_id},
    )
    assert dup.status_code == 400

    listed = client.get("/api/v1/vendors/me/services", headers=vendor_h)
    assert listed.status_code == 200
    assert any(row["id"] == body["id"] for row in listed.json())

    off = client.post(f"/api/v1/vendors/me/services/{body['id']}/deactivate", headers=vendor_h)
    assert off.status_code == 200
    assert off.json()["is_active"] is False

    # Reactivating through POST is idempotent and returns the existing mapping.
    again = client.post(
        "/api/v1/vendors/me/services",
        headers=vendor_h,
        json={"service_id": service_id},
    )
    assert again.status_code == 200
    assert again.json()["id"] == body["id"]
    assert again.json()["is_active"] is True


def test_admin_material_requires_matching_subcategory_and_rejects_duplicate():
    from packages.db.session import get_db
    from packages.db.models import Category, Subcategory
    import uuid
    session_gen = app.dependency_overrides[get_db]()
    try:
        db = next(session_gen)
        sub = db.query(Subcategory).first()
        assert sub
        other = db.query(Category).filter(Category.id != sub.category_id).first()
        assert other
        category_id, subcategory_id, wrong_id = sub.category_id, sub.id, other.id
    finally:
        session_gen.close()
    admin_h = _admin_headers()
    body = {"name": "Admin test material " + uuid.uuid4().hex, "category_id": category_id, "unit": "Bag", "spec": "Test only"}
    assert client.post("/api/v1/admin/materials", headers=admin_h, json=body).status_code == 422
    bad = client.post("/api/v1/admin/materials", headers=admin_h, json={**body, "category_id": wrong_id, "subcategory_id": subcategory_id})
    assert bad.status_code == 400
    good = client.post("/api/v1/admin/materials", headers=admin_h, json={**body, "subcategory_id": subcategory_id})
    assert good.status_code == 200, good.text
    assert good.json()["subcategory_id"] == subcategory_id
    duplicate = client.post("/api/v1/admin/materials", headers=admin_h, json={**body, "subcategory_id": subcategory_id})
    assert duplicate.status_code == 409
