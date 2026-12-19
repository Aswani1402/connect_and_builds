"""Focused isolated tests for the BuilderBusinessProfile foundation (Step 3.1).

Runs against the disposable alembic-migrated SQLite temp database provided by
``conftest.py`` (never ``nanjilbuilds.db`` and never a remote/Neon URL). These
tests cover ORM persistence, the 1:1 organization uniqueness, timestamps and the
org relationship only. They do NOT exercise registration UI/handlers, profile
APIs, vendor visibility or procurement workflows.
"""
import pytest
from sqlalchemy.exc import IntegrityError

from packages.db.session import SessionLocal, engine
from packages.db.models import Organization, BuilderBusinessProfile
from packages.db.models.base import generate_ulid


def _isolated_session():
    url = str(engine.url)
    assert url.startswith("sqlite"), f"model tests must use isolated sqlite, got: {url}"
    assert "nanjilbuilds.db" not in url, f"refusing to run against seed/real DB: {url}"
    assert "neon" not in url.lower(), f"refusing to run against remote DB: {url}"
    return SessionLocal()


def test_builder_profile_persists_and_is_one_to_one_per_org():
    db = _isolated_session()
    org_id = None
    try:
        org = Organization(
            name="BBP Isolated Builders",
            slug=f"bbp-iso-{generate_ulid('')[-12:]}",
            org_type="builder",
            is_active=True,
        )
        db.add(org)
        db.flush()
        org_id = org.id

        profile = BuilderBusinessProfile(
            org_id=org_id,
            legal_name="BBP Isolated Builders Pvt Ltd",
            contact_person="Test Owner",
            business_phone="9842000001",
            business_email="owner@bbp-isolated.test",
            whatsapp_number="9842000001",
            whatsapp_opt_in=True,
            address="1 Test Street",
            town="Nagercoil",
            district="Kanyakumari",
            state="Tamil Nadu",
            pincode="629001",
            gstin="33ABCDE1234F1Z5",
        )
        db.add(profile)
        db.commit()

        loaded = (
            db.query(BuilderBusinessProfile)
            .filter_by(org_id=org_id)
            .one()
        )
        assert loaded.legal_name == "BBP Isolated Builders Pvt Ltd"
        assert loaded.contact_person == "Test Owner"
        assert loaded.business_phone == "9842000001"
        assert loaded.business_email == "owner@bbp-isolated.test"
        assert loaded.whatsapp_number == "9842000001"
        assert loaded.whatsapp_opt_in is True
        assert loaded.address == "1 Test Street"
        assert loaded.town == "Nagercoil"
        assert loaded.district == "Kanyakumari"
        assert loaded.state == "Tamil Nadu"
        assert loaded.pincode == "629001"
        assert loaded.gstin == "33ABCDE1234F1Z5"
        assert loaded.created_at is not None
        assert loaded.updated_at is not None
        assert loaded.organization.id == org_id

        # 1:1 uniqueness: a second profile for the same organization is rejected.
        db.add(BuilderBusinessProfile(org_id=org_id, legal_name="Duplicate"))
        with pytest.raises(IntegrityError):
            db.commit()
        db.rollback()
    finally:
        db.rollback()
        db.close()

        # Self-clean using a fresh session so shared temp-DB state never leaks.
        cleanup = SessionLocal()
        try:
            if org_id is not None:
                cleanup.query(BuilderBusinessProfile).filter_by(org_id=org_id).delete()
                cleanup.query(Organization).filter_by(id=org_id).delete()
                cleanup.commit()
        finally:
            cleanup.close()
