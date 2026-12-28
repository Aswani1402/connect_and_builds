"""Independent quotation cutoff tests: never use a production database."""
from datetime import datetime, date, timedelta, timezone
from types import SimpleNamespace
import json
import os
import uuid

from fastapi import HTTPException
import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.orm import Session

from apps.api.src.core.rfq_collection import rfq_submission_closes_at, resolve_submission_closes_at
from apps.api.src.modules.procurement import _get_rfq_submission_rejection_reason
from packages.db.models import Organization, User, Project, Integration, Requirement, RFQ


def test_submission_deadline_does_not_follow_comparison_window():
    now = datetime.now(timezone.utc)
    rfq = SimpleNamespace(status="open", created_at=now - timedelta(hours=12),
                          collection_deadline=now - timedelta(hours=11),
                          submission_closes_at=now + timedelta(hours=12),
                          submission_deadline=None)
    assert _get_rfq_submission_rejection_reason(rfq) is None
    rfq.submission_closes_at = now - timedelta(seconds=1)
    assert "deadline has passed" in _get_rfq_submission_rejection_reason(rfq)
    for state in ("awarded", "cancelled", "closed", "expired"):
        rfq.status = state
        rfq.submission_closes_at = now + timedelta(hours=1)
        assert _get_rfq_submission_rejection_reason(rfq)


def test_presets_custom_delivery_cap_and_legacy_dates():
    now = datetime(2026, 12, 27, 16, 30, tzinfo=timezone.utc)
    assert resolve_submission_closes_at(issued=now) == now + timedelta(hours=24)
    assert resolve_submission_closes_at(issued=now, submission_hours=48) == now + timedelta(hours=48)
    assert resolve_submission_closes_at(issued=now, delivery_date=date(2026,12,27)) == datetime(2026,12,27,18,30,tzinfo=timezone.utc)
    custom = datetime(2026,12,30,4,30,tzinfo=timezone.utc)
    assert resolve_submission_closes_at(issued=now, submission_closes_at=custom, delivery_date=date(2026,12,30)) == custom
    for invalid in [
        dict(submission_hours=48, delivery_date=date(2026,12,28)),
        dict(submission_closes_at=custom, delivery_date=date(2026,12,28)),
        dict(submission_closes_at=custom.replace(tzinfo=None)),
        dict(submission_hours=24, submission_deadline=date(2026,12,30)),
    ]:
        with pytest.raises(HTTPException):
            resolve_submission_closes_at(issued=now, **invalid)
    old = SimpleNamespace(created_at=now, submission_deadline=date(2026,12,30))
    assert rfq_submission_closes_at(old) == datetime(2026,12,31,tzinfo=timezone.utc)
    old.submission_deadline = None
    assert rfq_submission_closes_at(old) == now + timedelta(hours=24)


def test_pg_inbound_wrappers_persist_exact_cutoff_and_preserve_replay():
    url = os.getenv("TEST_POSTGRES_DSN")
    if not url:
        pytest.skip("Set a disposable loopback TEST_POSTGRES_DSN migrated to head")
    from urllib.parse import urlparse
    parsed = urlparse(url)
    assert parsed.hostname in ("127.0.0.1", "localhost", "::1") and "test" in parsed.path
    url = url.replace("postgresql://", "postgresql+psycopg2://", 1)
    engine = create_engine(url)
    try:
        with Session(engine) as db:
            org = Organization(name="Disposable RFQ timing", slug="deadline-test-" + uuid.uuid4().hex[:12], org_type="builder")
            db.add(org); db.flush()
            user = User(org_id=org.id, email=f"{uuid.uuid4().hex}@example.test", hashed_password="unused",
                        full_name="Disposable buyer", role="buyer", is_active=True, is_verified=True)
            project = Project(org_id=org.id, project_code="RFQ-" + uuid.uuid4().hex[:12], name="RFQ test", site_address="Local site")
            intg = Integration(org_id=org.id, provider="generic", display_name="Test", is_enabled=True, comparison_window_minutes=60)
            db.add_all([user, project, intg]); db.flush()
            now = datetime.now(timezone.utc)
            req_date = now.date() + timedelta(days=10)

            def create(hours=None, exact=None):
                n = uuid.uuid4().hex[:12]
                p = {
                    "claim_id":"iir_"+n,"integration_id":intg.id,"org_id":org.id,
                    "idempotency_key":"idem-"+n,"builder_ref":"deadline-"+n,"request_hash":"a"*64,
                    "requirement_id":"req_"+n,"requirement_code":"REQ-"+n,"title":"Deadline test",
                    "provider":"generic","delivery_location":"Test","delivery_date":req_date.isoformat(),
                    "created_by":user.id,"project_id":project.id,"rfq_id":"rfq_"+n,
                    "rfq_number":"RFQ-"+n,"rfq_title":"Deadline test","submission_deadline":"",
                    "submission_hours":hours,"submission_closes_at":exact or "",
                    "instructions":"Submit quotes","comparison_window_minutes":60,
                    "items":[{"id":"rli_"+n,"material_name":"Cement","subcategory_name":"General",
                              "quantity":1,"unit":"Bag","rfq_line_item_id":"rfl_"+n}],
                    "nanjil_vendors":[],"external_vendors":[],"raw_payload":{},
                    "amal_log_id":"aml_"+n,"unmapped_fields":[],"audit_id":"aud_"+n,
                    "source_system":"generic","received_at":now.isoformat()
                }
                call = text("select nanjil_inbound_create_requirement(cast(:p as jsonb))")
                result = db.execute(call, {"p":json.dumps(p)}).scalar_one()
                assert result["outcome"]=="created"
                r = db.get(RFQ, p["rfq_id"])
                assert r.submission_closes_at.isoformat() == datetime.fromisoformat(result["rfq"]["submission_closes_at"]).isoformat()
                start = r.created_at.replace(tzinfo=timezone.utc)
                assert r.collection_deadline - start == timedelta(hours=1)
                assert r.submission_closes_at == (datetime.fromisoformat(exact) if exact else start + timedelta(hours=hours or 24))
                replay = db.execute(call, {"p":json.dumps(p)}).scalar_one()
                assert replay["outcome"] == "existing"
                db.refresh(r)
                assert r.submission_closes_at == (datetime.fromisoformat(exact) if exact else start + timedelta(hours=hours or 24))
                return r

            first = create()
            create(48)
            exact = (now+timedelta(days=3)).replace(microsecond=0).isoformat()
            create(exact=exact)
            n=uuid.uuid4().hex[:12]
            revision={"old_rfq_id":first.id,"org_id":org.id,"requirement_id":first.requirement_id,
                      "new_rfq_id":"rfq_"+n,"rfq_number":"RFQ-"+n,"revision":2,"title":"Revised",
                      "submission_deadline":"","submission_closes_at":exact,"delivery_address":"Test",
                      "instructions":"Submit","comparison_window_minutes":60,"items":[],"rfq_line_item_ids":[]}
            out=db.execute(text("select nanjil_revise_rfq(cast(:p as jsonb))"),{"p":json.dumps(revision)}).scalar_one()
            assert out["outcome"]=="revised"
            revised=db.get(RFQ, revision["new_rfq_id"])
            assert revised.submission_closes_at==datetime.fromisoformat(exact)
            db.refresh(first)
            assert first.status=="closed"
            assert first.id!=revised.id
            db.rollback()
    finally:
        engine.dispose()
