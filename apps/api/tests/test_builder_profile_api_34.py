"""Step 3.4 isolated tests: builder self-service GET/PATCH /builders/me.

Disposable alembic-migrated SQLite temp DB via conftest (never nanjilbuilds.db /
Neon). Builders are created through the real register endpoint (Step 3.2) so a
profile row exists; vendor/admin/unauthenticated/cross-tenant access and field
validation/allowlisting are exercised over the real HTTP + JWT stack.
"""
import uuid

from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import User, Organization, BuilderBusinessProfile, Vendor

client = TestClient(app)
REGISTER = "/api/v1/auth/register"
ME = "/api/v1/builders/me"
VALID_GSTIN = "33ABCDE1234F1Z5"


def _builder(**profile):
    email = f"b34_{uuid.uuid4().hex[:10]}@builder.test"
    payload = {
        "email": email,
        "password": "SecurePass@2026",
        "full_name": "Profile Builder",
        "org_name": f"Profile Builders {uuid.uuid4().hex[:6]}",
        "org_type": "builder",
        "role": "buyer",
        "gstin": VALID_GSTIN,
        "pincode": "629001",
        "business_phone": "9842000099",
        "business_email": "ops@profilebuilders.test",
        "whatsapp_opt_in": True,
        **profile,
    }
    resp = client.post(REGISTER, json=registration_payload(payload))
    assert resp.status_code == 200, resp.text
    data = resp.json()
    return email, data["org_id"], data["access_token"]


def _auth(token):
    return {"Authorization": f"Bearer {token}"}


def _cleanup(email: str, org_id: str | None):
    db = SessionLocal()
    try:
        if org_id:
            db.query(BuilderBusinessProfile).filter_by(org_id=org_id).delete()
            db.query(User).filter_by(org_id=org_id).delete()
            db.query(Organization).filter_by(id=org_id).delete()
            db.commit()
        else:
            u = db.query(User).filter_by(email=email).first()
            if u:
                oid = u.org_id
                db.query(BuilderBusinessProfile).filter_by(org_id=oid).delete()
                db.query(User).filter_by(id=u.id).delete()
                db.query(Organization).filter_by(id=oid).delete()
                db.commit()
    finally:
        db.close()


def test_builder_get_own_profile():
    email, org_id, token = _builder()
    try:
        r = client.get(ME, headers=_auth(token))
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["org_id"] == org_id
        assert body["gstin"] == VALID_GSTIN
        assert body["business_phone"] == "9842000099"
        assert body["whatsapp_opt_in"] is True
        assert body["organization"]["org_type"] == "builder"
    finally:
        _cleanup(email, org_id)


def test_builder_patch_own_profile_normalizes_and_persists():
    email, org_id, token = _builder()
    try:
        r = client.patch(
            ME,
            headers=_auth(token),
            json={
                "legal_name": "  Updated Builders Pvt Ltd  ",
                "gstin": " 33abcde1234f1z5 ",
                "business_email": " NEW.OPS@CapeInfra.Test ",
                "pincode": " 629002 ",
                "whatsapp_opt_in": False,
                "district": "Kanyakumari",
            },
        )
        assert r.status_code == 200, r.text
        body = r.json()
        assert body["legal_name"] == "Updated Builders Pvt Ltd"
        assert body["gstin"] == VALID_GSTIN
        assert body["business_email"] == "new.ops@capeinfra.test"
        assert body["pincode"] == "629002"
        assert body["district"] == "Kanyakumari"
        assert body["whatsapp_opt_in"] is False

        db = SessionLocal()
        try:
            p = db.query(BuilderBusinessProfile).filter_by(org_id=org_id).one()
            assert p.legal_name == "Updated Builders Pvt Ltd"
            assert p.gstin == VALID_GSTIN
            assert p.whatsapp_opt_in is False
        finally:
            db.close()
    finally:
        _cleanup(email, org_id)


def test_patch_rejects_invalid_gstin_pincode_email():
    email, org_id, token = _builder()
    try:
        for bad in (
            {"gstin": "BAD-GSTIN"},
            {"pincode": "12"},
            {"business_email": "not-an-email"},
        ):
            r = client.patch(ME, headers=_auth(token), json=bad)
            assert r.status_code == 400, (bad, r.status_code, r.text)
    finally:
        _cleanup(email, org_id)


def test_patch_cannot_modify_protected_identity_fields():
    email, org_id, token = _builder()
    db = SessionLocal()
    try:
        user = db.query(User).filter_by(email=email).one()
        original_role = user.role
        original_phone = user.phone
        original_hash = user.hashed_password
    finally:
        db.close()

    r = client.patch(
        ME,
        headers=_auth(token),
        json={
            "legal_name": "Allowed Name",
            "org_id": "org_attacker",
            "id": "bbp_attacker",
            "role": "admin",
            "password": "HackedPass@1",
            "phone": "+919999999999",
            "is_verified": True,
        },
    )
    # Allowed business field applies; protected keys are ignored, not errors.
    assert r.status_code == 200, r.text
    assert r.json()["legal_name"] == "Allowed Name"
    assert r.json()["org_id"] == org_id

    db = SessionLocal()
    try:
        p = db.query(BuilderBusinessProfile).filter_by(org_id=org_id).one()
        assert p.id != "bbp_attacker"
        assert p.org_id == org_id
        u = db.query(User).filter_by(email=email).one()
        assert u.role == original_role
        assert u.phone == original_phone
        assert u.hashed_password == original_hash
        assert u.role != "admin"
    finally:
        db.close()
        _cleanup(email, org_id)


def test_missing_profile_returns_404_and_does_not_create():
    email, org_id, token = _builder()
    db = SessionLocal()
    try:
        db.query(BuilderBusinessProfile).filter_by(org_id=org_id).delete()
        db.commit()
    finally:
        db.close()

    try:
        g = client.get(ME, headers=_auth(token))
        assert g.status_code == 404
        p = client.patch(ME, headers=_auth(token), json={"legal_name": "Should Not Create"})
        assert p.status_code == 404

        db = SessionLocal()
        try:
            assert db.query(BuilderBusinessProfile).filter_by(org_id=org_id).count() == 0
        finally:
            db.close()
    finally:
        _cleanup(email, org_id)


def test_explicit_legacy_profile_create_is_scoped_and_never_overwrites():
    email, org_id, token = _builder()
    db = SessionLocal()
    try:
        db.query(BuilderBusinessProfile).filter_by(org_id=org_id).delete()
        db.commit()
    finally:
        db.close()
    try:
        invalid = client.post(ME, headers=_auth(token), json={"pincode": "bad"})
        assert invalid.status_code == 400
        assert client.get(ME, headers=_auth(token)).status_code == 404
        created = client.post(ME, headers=_auth(token), json={
            "org_id": "other-org", "legal_name": "Legacy builder", "business_email": "OPS@EXAMPLE.COM"
        })
        assert created.status_code == 201, created.text
        assert created.json()["org_id"] == org_id
        assert created.json()["business_email"] == "ops@example.com"
        assert created.json()["whatsapp_opt_in"] is False
        duplicate = client.post(ME, headers=_auth(token), json={"legal_name": "Do not overwrite"})
        assert duplicate.status_code == 409
        fresh = client.get(ME, headers=_auth(token))
        assert fresh.json()["legal_name"] == "Legacy builder"
    finally:
        _cleanup(email, org_id)


def test_vendor_cannot_access_builder_profile_endpoints():
    email = f"v34_{uuid.uuid4().hex[:10]}@vendor.test"
    payload = {
        "email": email,
        "password": "VendorPass@2026",
        "full_name": "Vendor Owner",
        "phone": "9842100000",
        "org_name": f"V Traders {uuid.uuid4().hex[:6]}",
        "business_name": f"V Traders {uuid.uuid4().hex[:6]}",
        "org_type": "vendor",
        "role": "vendor_admin",
        "town": "Nagercoil",
        "pincode": "629001",
        "address": "Vendor St",
        "whatsapp_opt_in": True,
    }
    resp = client.post(REGISTER, json=registration_payload(payload))
    assert resp.status_code == 200, resp.text
    token = resp.json()["access_token"]
    org_id = resp.json()["org_id"]
    try:
        assert client.get(ME, headers=_auth(token)).status_code == 403
        assert client.patch(ME, headers=_auth(token), json={"legal_name": "x"}).status_code == 403
        # Vendor profile still exists and is untouched.
        db = SessionLocal()
        try:
            assert db.query(Vendor).filter_by(org_id=org_id).count() == 1
            assert db.query(BuilderBusinessProfile).filter_by(org_id=org_id).count() == 0
        finally:
            db.close()
    finally:
        # Vendor rows are numerous; temp DB is disposable, leave them (matches
        # existing vendor register tests). No builder profile was created.
        pass


def test_unauthenticated_and_cross_tenant_access_rejected():
    # No token.
    assert client.get(ME).status_code in (401, 403)
    assert client.patch(ME, json={"legal_name": "x"}).status_code in (401, 403)

    # Two distinct builders: A's token can only ever resolve to A's own org;
    # an org id supplied via query/body is ignored.
    email_a, org_a, token_a = _builder(org_name=f"Tenant A {uuid.uuid4().hex[:6]}")
    email_b, org_b, token_b = _builder(org_name=f"Tenant B {uuid.uuid4().hex[:6]}")
    try:
        ra = client.get(f"{ME}?org_id={org_b}", headers=_auth(token_a))
        assert ra.status_code == 200
        assert ra.json()["org_id"] == org_a  # query org_id ignored

        rb = client.get(ME, headers=_auth(token_b))
        assert rb.status_code == 200
        assert rb.json()["org_id"] == org_b
        assert ra.json()["org_id"] != rb.json()["org_id"]

        # A cannot read B by path/query; /me has no target-id parameter.
        assert client.get(f"{ME}/{org_b}", headers=_auth(token_a)).status_code in (404, 405)
    finally:
        _cleanup(email_a, org_a)
        _cleanup(email_b, org_b)
