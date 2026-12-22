"""Step 3.2 isolated tests: builder registration -> BuilderBusinessProfile.

Runs against the disposable alembic-migrated SQLite temp DB from conftest
(never nanjilbuilds.db / Neon). Uses the real register endpoint with a
single-use OTP proof minted by the test helper. Vendor registration and
existing auth behaviour are asserted unchanged.
"""
import uuid

import pytest
from fastapi.testclient import TestClient

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import (
    User, Organization, BuilderBusinessProfile, Vendor,
)
import apps.api.src.modules.auth as auth_mod

client = TestClient(app)

REGISTER = "/api/v1/auth/register"
VALID_GSTIN = "33ABCDE1234F1Z5"


def _unique_builder(**overrides):
    email = f"bbp_{uuid.uuid4().hex[:10]}@builder.test"
    payload = {
        "email": email,
        "password": "SecurePass@2026",
        "full_name": "Builder Owner",
        "org_name": f"Cape Builders {uuid.uuid4().hex[:6]}",
        "org_type": "builder",
        "role": "buyer",
    }
    payload.update(overrides)
    return email, payload


def _cleanup_builder(email: str, org_id: str | None):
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


def test_builder_registration_full_business_details_persists_profile():
    email, payload = _unique_builder(
        legal_name="Cape Infra Pvt Ltd",
        contact_person="S. Arumugam",
        business_phone="9842000099",
        business_email="ops@capeinfra.test",
        whatsapp_number="9842000099",
        whatsapp_opt_in=True,
        address="12 Main Road",
        town="Nagercoil",
        district="Kanyakumari",
        state="Tamil Nadu",
        pincode="629001",
        gstin=VALID_GSTIN,
    )
    resp = client.post(REGISTER, json=registration_payload(payload))
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["org_type"] == "builder"
    assert data["vendor_id"] is None
    org_id = data["org_id"]

    db = SessionLocal()
    try:
        user = db.query(User).filter_by(email=email).one()
        assert user.org_id == org_id
        profile = db.query(BuilderBusinessProfile).filter_by(org_id=org_id).one()
        assert profile.legal_name == "Cape Infra Pvt Ltd"
        assert profile.contact_person == "S. Arumugam"
        # Auth mobile (OTP) must not be copied into the public business phone.
        assert profile.business_phone == "9842000099"
        assert profile.business_phone != user.phone
        assert profile.business_email == "ops@capeinfra.test"
        assert profile.whatsapp_number == "9842000099"
        assert profile.whatsapp_opt_in is True
        assert profile.address == "12 Main Road"
        assert profile.town == "Nagercoil"
        assert profile.district == "Kanyakumari"
        assert profile.state == "Tamil Nadu"
        assert profile.pincode == "629001"
        assert profile.gstin == VALID_GSTIN
        assert profile.organization.id == org_id
    finally:
        db.close()
        _cleanup_builder(email, org_id)


def test_builder_registration_optional_fields_omitted_and_defaults():
    email, payload = _unique_builder()  # no business fields at all
    resp = client.post(REGISTER, json=registration_payload(payload))
    assert resp.status_code == 200, resp.text
    data = resp.json()
    org_id = data["org_id"]

    db = SessionLocal()
    try:
        profile = db.query(BuilderBusinessProfile).filter_by(org_id=org_id).one()
        # Exactly one profile, 1:1, with safe fallbacks and NULL optionals.
        assert profile.legal_name == payload["org_name"]
        assert profile.contact_person == "Builder Owner"
        assert profile.business_phone is None
        assert profile.business_email is None
        assert profile.whatsapp_number is None
        assert profile.address is None
        assert profile.district is None
        assert profile.state is None
        assert profile.gstin is None
        assert profile.whatsapp_opt_in is False  # explicit opt-in only; default off
    finally:
        db.close()
        _cleanup_builder(email, org_id)


def test_builder_invalid_gstin_and_pincode_rejected_without_user():
    # No OTP proof: validation runs before proof verification, so a 400 here
    # also proves invalid data never reaches persistence / OTP consumption.
    for bad in (
        {"gstin": "NOT-A-GSTIN", "pincode": "629001"},
        {"gstin": VALID_GSTIN, "pincode": "12345"},
    ):
        email, payload = _unique_builder(phone="9842700000", **bad)
        resp = client.post(REGISTER, json=payload)  # intentionally no otp_proof
        assert resp.status_code == 400, (bad, resp.status_code, resp.text)
        db = SessionLocal()
        try:
            assert db.query(User).filter_by(email=email).count() == 0
            assert db.query(BuilderBusinessProfile).filter_by(gstin=bad.get("gstin")).count() == 0
        finally:
            db.close()


def test_vendor_registration_remains_unchanged_no_builder_profile():
    email = f"vnd_{uuid.uuid4().hex[:10]}@vendor.test"
    payload = {
        "email": email,
        "password": "VendorPass@2026",
        "full_name": "Vendor Owner",
        "phone": "9842100000",
        "org_name": f"Kumari Traders {uuid.uuid4().hex[:6]}",
        "business_name": f"Kumari Traders {uuid.uuid4().hex[:6]}",
        "org_type": "vendor",
        "role": "vendor_admin",
        "town": "Nagercoil",
        "pincode": "629001",
        "address": "Vendor Line 1",
        "whatsapp_opt_in": True,
    }
    resp = client.post(REGISTER, json=registration_payload(payload))
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["org_type"] == "vendor"
    assert data["vendor_id"] is not None
    org_id = data["org_id"]

    db = SessionLocal()
    try:
        vendor = db.query(Vendor).filter_by(org_id=org_id).one()
        assert vendor.address == "Vendor Line 1"
        assert vendor.pincode == "629001"
        assert vendor.whatsapp_opt_in is True
        # Vendors must NOT get a builder business profile.
        assert db.query(BuilderBusinessProfile).filter_by(org_id=org_id).count() == 0
    finally:
        db.close()
        # Vendor has many related rows; the temp DB is disposable, so leave
        # vendor rows in place (matches existing vendor register tests).


def test_failed_profile_persistence_rolls_back_registration(monkeypatch):
    email, payload = _unique_builder(
        legal_name=f"Rollback Builders {uuid.uuid4().hex[:6]}",
        gstin=VALID_GSTIN,
        pincode="629001",
    )
    payload = registration_payload(payload)

    def _boom(*_a, **_k):
        raise RuntimeError("forced builder profile persistence failure")

    monkeypatch.setattr(auth_mod, "BuilderBusinessProfile", _boom)

    raised = False
    try:
        resp = client.post(REGISTER, json=payload)
        raised = resp.status_code >= 500
    except Exception:
        raised = True
    assert raised is True

    db = SessionLocal()
    try:
        # Single-transaction register: org/user/profile all rolled back.
        assert db.query(User).filter_by(email=email).count() == 0
        assert db.query(BuilderBusinessProfile).filter_by(
            legal_name=payload["legal_name"]
        ).count() == 0
    finally:
        db.close()
