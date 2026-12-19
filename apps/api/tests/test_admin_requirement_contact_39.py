"""Step 3.9 isolated tests: admin-only builder contact visibility on requirements.

Disposable alembic-migrated SQLite + FastAPI TestClient (never nanjilbuilds.db /
Neon). Builders/vendors/unauthenticated callers must NOT reach the cross-tenant
admin requirement contact data; platform admins may. Snapshot fields are the
per-requirement contact_name/contact_phone (never auth credentials).
"""
import uuid

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import User, Organization, Project, Requirement

client = TestClient(app)
REGISTER = "/api/v1/auth/register"
ADMIN_LOGIN = "/api/v1/auth/login"
ADMIN_REQ = "/api/v1/admin/requirements"
VALID_GSTIN = "33ABCDE1234F1Z5"  # not used here but keeps builder payloads valid if extended


def _admin_headers():
    r = client.post(
        ADMIN_LOGIN,
        data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"},
    )
    assert r.status_code == 200, r.text
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _register_builder():
    email = f"a39_{uuid.uuid4().hex[:10]}@builder.test"
    payload = {
        "email": email,
        "password": "SecurePass@2026",
        "full_name": "Req Builder",
        "org_name": f"Req Builders {uuid.uuid4().hex[:6]}",
        "org_type": "builder",
        "role": "buyer",
        "phone": "9842100000",
    }
    r = client.post(REGISTER, json=registration_payload(payload))
    assert r.status_code == 200, r.text
    d = r.json()
    return email, d["org_id"], d["access_token"]


def _register_vendor():
    email = f"a39v_{uuid.uuid4().hex[:10]}@vendor.test"
    payload = {
        "email": email,
        "password": "VendorPass@2026",
        "full_name": "Req Vendor",
        "phone": "9842100000",
        "org_name": f"Req Vendors {uuid.uuid4().hex[:6]}",
        "business_name": f"Req Vendors {uuid.uuid4().hex[:6]}",
        "org_type": "vendor",
        "role": "vendor_admin",
        "town": "Nagercoil",
        "pincode": "629001",
        "address": "Vendor St",
        "whatsapp_opt_in": True,
    }
    r = client.post(REGISTER, json=registration_payload(payload))
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


def _seed_requirement(org_id: str, user_id: str, *, with_contact: bool, code: str):
    db = SessionLocal()
    try:
        proj = Project(
            org_id=org_id,
            name=f"Proj {code}",
            project_code=code,
            site_address="Site 1",
            town="Nagercoil",
            pincode="629001",
            budget_paise=0,
            status="active",
        )
        db.add(proj)
        db.flush()
        req = Requirement(
            requirement_code=code,
            org_id=org_id,
            project_id=proj.id,
            title=f"Requirement {code}",
            source="portal",
            status="submitted",
            requirement_type="material",
            delivery_address="Site 1",
            instructions="Internal description for admin view",
            created_by=user_id,
            contact_name="Snapshot Builder" if with_contact else None,
            contact_phone="9842000099" if with_contact else None,
        )
        db.add(req)
        db.commit()
        return req.id, proj.id
    finally:
        db.close()


def _cleanup(req_id: str, proj_id: str, email: str):
    db = SessionLocal()
    try:
        db.query(Requirement).filter_by(id=req_id).delete()
        db.query(Project).filter_by(id=proj_id).delete()
        u = db.query(User).filter_by(email=email).first()
        if u:
            db.query(User).filter_by(id=u.id).delete()
            db.query(Organization).filter_by(id=u.org_id).delete()
        db.commit()
    finally:
        db.close()


def test_admin_sees_builder_contact_list_and_detail():
    email, org_id, _ = _register_builder()
    db = SessionLocal()
    try:
        user = db.query(User).filter_by(email=email).one()
        user_id = user.id
    finally:
        db.close()
    code = f"REQ39A{uuid.uuid4().hex[:6]}"
    req_id, proj_id = _seed_requirement(org_id, user_id, with_contact=True, code=code)
    admin_h = _admin_headers()
    try:
        lst = client.get(f"{ADMIN_REQ}?limit=200", headers=admin_h)
        assert lst.status_code == 200, lst.text
        rows = lst.json()["requirements"]
        row = next((r for r in rows if r["id"] == req_id), None)
        assert row is not None
        assert row["contact_name"] == "Snapshot Builder"
        assert row["contact_phone"] == "9842000099"
        assert row["requirement_code"] == code
        assert row["title"]
        assert row["description"] == "Internal description for admin view"
        assert row["created_at"]

        det = client.get(f"{ADMIN_REQ}/{req_id}", headers=admin_h)
        assert det.status_code == 200, det.text
        d = det.json()
        assert d["contact_name"] == "Snapshot Builder"
        assert d["contact_phone"] == "9842000099"
        # Never leak auth secrets.
        for secret_key in ("password", "hashed_password", "otp", "otp_proof", "token", "access_token", "refresh_token"):
            assert secret_key not in d
    finally:
        _cleanup(req_id, proj_id, email)


def test_admin_detail_missing_snapshot_is_null_not_created():
    email, org_id, _ = _register_builder()
    db = SessionLocal()
    try:
        user = db.query(User).filter_by(email=email).one()
        user_id = user.id
    finally:
        db.close()
    code = f"REQ39B{uuid.uuid4().hex[:6]}"
    req_id, proj_id = _seed_requirement(org_id, user_id, with_contact=False, code=code)
    admin_h = _admin_headers()
    try:
        det = client.get(f"{ADMIN_REQ}/{req_id}", headers=admin_h)
        assert det.status_code == 200, det.text
        d = det.json()
        assert d["contact_name"] is None
        assert d["contact_phone"] is None
        # GET must not auto-create or mutate.
        db = SessionLocal()
        try:
            r = db.query(Requirement).filter_by(id=req_id).one()
            assert r.contact_name is None and r.contact_phone is None
        finally:
            db.close()
    finally:
        _cleanup(req_id, proj_id, email)


def test_builder_vendor_unauthenticated_cannot_access_admin_requirements():
    # Unauthenticated.
    assert client.get(ADMIN_REQ).status_code in (401, 403)

    email, org_id, builder_token = _register_builder()
    vendor_token = _register_vendor()
    code = f"REQ39C{uuid.uuid4().hex[:6]}"
    db = SessionLocal()
    try:
        user = db.query(User).filter_by(email=email).one()
        user_id = user.id
    finally:
        db.close()
    req_id, proj_id = _seed_requirement(org_id, user_id, with_contact=True, code=code)
    try:
        # Builder (non-admin) is forbidden from the cross-tenant admin API.
        assert client.get(ADMIN_REQ, headers={"Authorization": f"Bearer {builder_token}"}).status_code == 403
        # Vendor is forbidden.
        assert client.get(ADMIN_REQ, headers={"Authorization": f"Bearer {vendor_token}"}).status_code == 403
        assert client.get(f"{ADMIN_REQ}/{req_id}", headers={"Authorization": f"Bearer {vendor_token}"}).status_code == 403
        # Vendor also cannot read the builder requirement through the owner/procurement API.
        assert client.get(
            f"/api/v1/procurement/requirements/{req_id}",
            headers={"Authorization": f"Bearer {vendor_token}"},
        ).status_code == 403
    finally:
        _cleanup(req_id, proj_id, email)
