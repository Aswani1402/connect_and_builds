"""Step 3.3 isolated tests: builder registration atomicity, duplicate safety,
rollback on user-insertion failure, and FastAPI field-normalization parity.

Disposable alembic-migrated SQLite temp DB via conftest (never nanjilbuilds.db /
Neon). Uses the real register endpoint + single-use OTP proof helper. Vendor
registration and existing auth behaviour are not modified.
"""
import uuid

import pytest
from fastapi.testclient import TestClient
from sqlalchemy import event
from sqlalchemy.orm import Session

from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.session import SessionLocal
from packages.db.models import User, Organization, BuilderBusinessProfile

client = TestClient(app)
REGISTER = "/api/v1/auth/register"
VALID_GSTIN = "33ABCDE1234F1Z5"


def _builder(**overrides):
    email = f"a33_{uuid.uuid4().hex[:10]}@builder.test"
    payload = {
        "email": email,
        "password": "SecurePass@2026",
        "full_name": "Atomic Builder",
        "org_name": f"Atomic Builders {uuid.uuid4().hex[:6]}",
        "org_type": "builder",
        "role": "buyer",
    }
    payload.update(overrides)
    return email, payload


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


def test_failure_during_user_insertion_rolls_back_org_and_profile():
    """Force a flush failure when the new User is written; the org INSERT that
    was flushed earlier in the same transaction must also roll back."""
    email, payload = _builder(
        legal_name=f"Rollback User {uuid.uuid4().hex[:6]}",
        gstin=VALID_GSTIN,
        pincode="629001",
    )
    payload = registration_payload(payload)
    org_name = payload["org_name"]

    def _raise_on_new_user(session, flush_context, instances):
        if any(isinstance(o, User) for o in session.new):
            raise RuntimeError("forced user insertion failure")

    event.listen(Session, "before_flush", _raise_on_new_user)
    try:
        try:
            resp = client.post(REGISTER, json=payload)
            # Handled 500 or a raised server exception both indicate failure;
            # the dependency's finally: db.close() rolls the transaction back.
            assert resp.status_code >= 500
        except Exception:
            pass
    finally:
        event.remove(Session, "before_flush", _raise_on_new_user)

    db = SessionLocal()
    try:
        assert db.query(User).filter_by(email=email).count() == 0
        assert db.query(Organization).filter_by(name=org_name).count() == 0
        assert db.query(BuilderBusinessProfile).filter_by(legal_name=payload["legal_name"]).count() == 0
    finally:
        db.close()
        _cleanup(email, None)


def test_duplicate_registration_creates_no_second_profile():
    email, payload = _builder(
        legal_name=f"Once Only {uuid.uuid4().hex[:6]}",
        gstin=VALID_GSTIN,
    )
    first = client.post(REGISTER, json=registration_payload(payload))
    assert first.status_code == 200, first.text
    org_id = first.json()["org_id"]

    db = SessionLocal()
    try:
        assert db.query(User).filter_by(email=email).count() == 1
        assert db.query(BuilderBusinessProfile).filter_by(org_id=org_id).count() == 1
    finally:
        db.close()

    # Same email + fresh proof: duplicate check rejects before any insert.
    second = client.post(REGISTER, json=registration_payload(payload))
    assert second.status_code == 400, second.text

    db = SessionLocal()
    try:
        assert db.query(User).filter_by(email=email).count() == 1
        assert db.query(BuilderBusinessProfile).filter_by(org_id=org_id).count() == 1
    finally:
        db.close()
        _cleanup(email, org_id)


def test_builder_field_normalization_matches_shared_rules():
    messy_gstin = " 33abcde1234f1z5 "
    messy_email = " OPS@CapeInfra.Test "
    email, payload = _builder(
        legal_name="Normalized Fields Pvt Ltd",
        contact_person="  S. Arumugam  ",
        business_email=messy_email,
        gstin=messy_gstin,
        pincode=" 629001 ",
        town="  Nagercoil  ",
        whatsapp_opt_in=True,
    )
    resp = client.post(REGISTER, json=registration_payload(payload))
    assert resp.status_code == 200, resp.text
    org_id = resp.json()["org_id"]

    db = SessionLocal()
    try:
        p = db.query(BuilderBusinessProfile).filter_by(org_id=org_id).one()
        assert p.gstin == VALID_GSTIN                 # trimmed, uppercased, no spaces
        assert p.business_email == "ops@capeinfra.test"  # trimmed + lowercased
        assert p.pincode == "629001"                 # trimmed
        assert p.town == "Nagercoil"                 # trimmed
        assert p.contact_person == "S. Arumugam"
        assert p.whatsapp_opt_in is True
    finally:
        db.close()
        _cleanup(email, org_id)
