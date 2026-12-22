import json
import os
import sys
from datetime import datetime, timedelta, timezone

import pytest
from sqlalchemy import create_engine
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from apps.api.src.core import webhooks as wh
from apps.api.src.core.webhook_claims import (
    claim_due_jobs,
    guarded_update_scheduled_job,
    stable_scheduled_event_id,
)
from packages.db.models import (
    Integration,
    Organization,
    Project,
    Requirement,
    RFQ,
    User,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookScheduledJob,
)
from packages.db.session import SessionLocal


def _pg_url():
    return os.getenv("TEST_POSTGRES_DSN") or os.getenv("POSTGRES_TEST_DSN") or os.getenv("TEST_DATABASE_URL_PG")


def _make_pg_sessions():
    url = _pg_url()
    if not url:
        pytest.skip("Disposable PostgreSQL DSN not available (set TEST_POSTGRES_DSN/POSTGRES_TEST_DSN/TEST_DATABASE_URL_PG); real PG concurrency verification not executed")
    if url.startswith("postgres://"):
        url = "postgresql+psycopg://" + url[len("postgres://"):]
    elif url.startswith("postgresql://") and "+" not in url.split("://", 1)[0]:
        url = "postgresql+psycopg://" + url[len("postgresql://"):]
    engine = create_engine(url)
    with engine.connect() as conn:
        conn.exec_driver_sql("SELECT 1")
    Session = sessionmaker(bind=engine)
    return engine, Session


def _cleanup(db, job_ids=None, event_like=None):
    if event_like:
        for pat in event_like:
            db.query(WebhookDelivery).filter(WebhookDelivery.event_id.like(pat)).delete(synchronize_session=False)
    if job_ids:
        db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id.in_(job_ids)).delete(synchronize_session=False)
    db.commit()


def _seed_job(db, *, job_id, org_id, intg_id, rfq_id, due=None, status="pending", **kwargs):
    now = datetime.now(timezone.utc)
    due = due or (now - timedelta(minutes=1))
    job = WebhookScheduledJob(
        id=job_id,
        org_id=org_id,
        integration_id=intg_id,
        rfq_id=rfq_id,
        event_type="rfq.comparison_ready",
        scheduled_for=due,
        status=status,
        lease_version=kwargs.pop("lease_version", 0),
        **kwargs,
    )
    db.add(job)
    db.commit()
    return job


def _ensure_fixture(db):
    org = db.query(Organization).filter(Organization.id == "org_sched_test").first()
    if not org:
        org = Organization(id="org_sched_test", name="Sched Test Org", slug="sched-test-org", org_type="buyer", is_active=True)
        db.add(org)
        db.commit()
    user = db.query(User).filter(User.id == "usr_sched_test").first()
    if not user:
        user = User(
            id="usr_sched_test",
            org_id=org.id,
            email="sched-test@example.local",
            hashed_password="not-used-in-tests",
            full_name="Sched Test User",
            role="buyer",
            is_active=True,
            is_verified=True,
        )
        db.add(user)
        db.commit()
    project = db.query(Project).filter(Project.id == "prj_sched_test").first()
    if not project:
        project = Project(
            id="prj_sched_test",
            org_id=org.id,
            name="Sched Test Project",
            project_code="PRJ-SCHED-TEST",
            site_address="Sched Test Site",
        )
        db.add(project)
        db.commit()
    req = db.query(Requirement).filter(Requirement.id == "req_sched_test").first()
    if not req:
        req = Requirement(
            id="req_sched_test",
            org_id=org.id,
            project_id=project.id,
            title="Sched Test Requirement",
            delivery_address="Sched Test Site",
            created_by=user.id,
        )
        db.add(req)
        db.commit()
    rfq = db.query(RFQ).filter(RFQ.id == "rfq_sched_test").first()
    if not rfq:
        rfq = RFQ(
            id="rfq_sched_test",
            org_id=org.id,
            requirement_id=req.id,
            rfq_number="RFQ-SCHED-TEST",
            revision=1,
            title="Sched Test",
            status="open",
        )
        db.add(rfq)
        db.commit()
    intg = db.query(Integration).filter(Integration.id == "intg_sched_test").first()
    if not intg:
        intg = Integration(id="intg_sched_test", org_id=org.id, provider="generic", display_name="Sched", is_enabled=True)
        db.add(intg)
        db.commit()
    ep = db.query(WebhookEndpoint).filter(WebhookEndpoint.id == "whep_sched_test").first()
    if not ep:
        from apps.api.src.core.webhooks import encrypt_webhook_secret
        ep = WebhookEndpoint(
            id="whep_sched_test",
            integration_id=intg.id,
            org_id=org.id,
            url="https://example.com/hook",
            signing_secret_encrypted=encrypt_webhook_secret("secret"),
            secret_prefix="whsec_test",
            subscribed_events=json.dumps(["rfq.comparison_ready"]),
            is_enabled=True,
        )
        db.add(ep)
        db.commit()
    return org, rfq, intg, ep


def test_pg_two_workers_claim_same_scheduled_job_only_one_succeeds():
    engine, Session = _make_pg_sessions()
    s1 = Session()
    s2 = Session()
    job_id = "whj_pg_claim_race_1"
    try:
        _ensure_fixture(s1)
        s1.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).delete()
        s1.commit()
        _seed_job(s1, job_id=job_id, org_id="org_sched_test", intg_id="intg_sched_test", rfq_id="rfq_sched_test")
        c1 = claim_due_jobs(s1, worker_id="w1", batch_size=10, lease_seconds=120, now=datetime.now(timezone.utc))
        c2 = claim_due_jobs(s2, worker_id="w2", batch_size=10, lease_seconds=120, now=datetime.now(timezone.utc))
        ids1 = [c["id"] for c in c1]
        ids2 = [c["id"] for c in c2]
        assert (job_id in ids1) != (job_id in ids2)
        assert (job_id in ids1) or (job_id in ids2)
        row = s1.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        assert row.status == "processing"
        assert row.locked_by in ("w1", "w2")
        assert row.lease_version == 1
    finally:
        try:
            s1.rollback()
        except Exception:
            pass
        try:
            s2.rollback()
        except Exception:
            pass
        s3 = Session()
        _cleanup(s3, job_ids=[job_id])
        s3.close()
        s1.close()
        s2.close()
        engine.dispose()


def test_pg_expired_lease_reclamation():
    engine, Session = _make_pg_sessions()
    s = Session()
    job_id = "whj_pg_reclaim_1"
    try:
        _ensure_fixture(s)
        _cleanup(s, job_ids=[job_id])
        now = datetime.now(timezone.utc)
        job = WebhookScheduledJob(
            id=job_id, org_id="org_sched_test", integration_id="intg_sched_test", rfq_id="rfq_sched_test",
            event_type="rfq.comparison_ready", scheduled_for=now - timedelta(minutes=5),
            status="processing", claim_id="oldclaim", locked_by="crashed-worker",
            locked_at=now - timedelta(minutes=10), lease_expires_at=now - timedelta(minutes=1),
            lease_version=2,
        )
        s.add(job)
        s.commit()
        claimed = claim_due_jobs(s, worker_id="worker-b", batch_size=10, lease_seconds=120, now=now)
        got = [c for c in claimed if c["id"] == job_id]
        assert len(got) == 1
        assert got[0]["lease_version"] == 3
        assert got[0]["claim_id"] != "oldclaim"
        row = s.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        assert row.locked_by == "worker-b"
        assert row.status == "processing"
    finally:
        _cleanup(s, job_ids=[job_id])
        s.close()
        engine.dispose()


def test_pg_stale_worker_completion_rejected_and_current_owner_succeeds():
    engine, Session = _make_pg_sessions()
    s_owner = Session()
    s_stale = Session()
    job_id = "whj_pg_stale_owner_1"
    try:
        _ensure_fixture(s_owner)
        _cleanup(s_owner, job_ids=[job_id])
        now = datetime.now(timezone.utc)
        _seed_job(s_owner, job_id=job_id, org_id="org_sched_test", intg_id="intg_sched_test", rfq_id="rfq_sched_test", due=now - timedelta(minutes=1))
        claimed = claim_due_jobs(s_owner, worker_id="owner", batch_size=10, lease_seconds=120, now=now)
        got = [c for c in claimed if c["id"] == job_id][0]

        stale_ok = guarded_update_scheduled_job(
            s_stale, job_id, claim_id="wrong-claim", lease_version=999,
            values={"status": "dispatched", "dispatched_at": now},
        )
        assert stale_ok is False

        owner_ok = guarded_update_scheduled_job(
            s_owner, job_id, claim_id=got["claim_id"], lease_version=int(got["lease_version"]),
            values={"status": "dispatched", "dispatched_at": now, "delivery_ids_json": "[]"},
        )
        assert owner_ok is True
        row = s_owner.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        assert row.status == "dispatched"
        assert row.delivery_ids_json == "[]"
    finally:
        _cleanup(s_owner, job_ids=[job_id])
        s_owner.close()
        s_stale.close()
        engine.dispose()


def test_stable_event_id_across_retries():
    assert stable_scheduled_event_id("job123") == "evt_job_job123"
    assert stable_scheduled_event_id("job123") == stable_scheduled_event_id("job123")
    assert stable_scheduled_event_id("jobABC") != stable_scheduled_event_id("jobDEF")


def test_dispatch_uses_stable_event_id_and_reuses_existing_matching_delivery(monkeypatch):
    db = SessionLocal()
    job_id = "whj_stable_reuse_1"
    evt = stable_scheduled_event_id(job_id)
    try:
        org, rfq, intg, ep = _ensure_fixture(db)
        _cleanup(db, job_ids=[job_id], event_like=[f"{evt}%"])
        now = datetime.now(timezone.utc)
        _seed_job(db, job_id=job_id, org_id=org.id, intg_id=intg.id, rfq_id=rfq.id, due=now - timedelta(minutes=1))

        calls = []

        def fake_post(url, body, headers, timeout):
            calls.append(json.loads(body.decode("utf-8")))
            return 200, "ok"

        monkeypatch.setattr(wh, "http_post_transport", fake_post)

        res1 = wh.dispatch_due_comparison_jobs(db, org_id=org.id, force=True)
        assert any(r["job_id"] == job_id for r in res1)
        deliveries = db.query(WebhookDelivery).filter(WebhookDelivery.event_id.like(f"{evt}%")).all()
        assert len(deliveries) >= 1
        assert all(d.event_id.startswith(evt) for d in deliveries)
        assert len(calls) >= 1

        for d in deliveries:
            d.status = "delivered"
        db.commit()
        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        row.status = "pending"
        row.scheduled_for = now - timedelta(minutes=1)
        row.dispatched_at = None
        row.claim_id = None
        row.locked_by = None
        row.locked_at = None
        row.lease_expires_at = None
        db.commit()
        calls_before = len(calls)
        res2 = wh.dispatch_due_comparison_jobs(db, org_id=org.id, force=True)
        assert any(r["job_id"] == job_id for r in res2)
        assert len(calls) == calls_before
        rows = db.query(WebhookDelivery).filter(WebhookDelivery.event_id.like(f"{evt}%")).all()
        assert len(rows) == len(deliveries)
    finally:
        try:
            db.rollback()
        except Exception:
            pass
        _cleanup(db, job_ids=[job_id], event_like=[f"{evt}%"])
        db.close()


def test_conflicting_delivery_identity_rejected(monkeypatch):
    db = SessionLocal()
    evt = stable_scheduled_event_id("whj_conflict_1")
    try:
        org, rfq, intg, ep = _ensure_fixture(db)
        event_id = f"{evt}:{ep.id}"
        db.query(WebhookDelivery).filter(WebhookDelivery.event_id == event_id).delete(synchronize_session=False)
        db.commit()

        d = WebhookDelivery(
            webhook_endpoint_id=ep.id,
            integration_id=intg.id,
            org_id=org.id,
            event_id=event_id,
            event_type="rfq.comparison_ready",
            entity_type="rfq",
            entity_id="DIFFERENT_ENTITY",
            payload_json='{"conflict":true}',
            attempt_count=0,
            status="pending",
        )
        db.add(d)
        db.commit()

        monkeypatch.setattr(wh, "http_post_transport", lambda *a, **k: (200, "ok"))
        ids = wh.emit_integration_event_best_effort(
            db,
            org_id=org.id,
            event_type="rfq.comparison_ready",
            entity_type="rfq",
            entity_id=rfq.id,
            rfq=rfq,
            req_obj=None,
            event_id=evt,
            worker_id="test",
            raise_on_error=False,
        )
        assert event_id not in ids
        rows = db.query(WebhookDelivery).filter(WebhookDelivery.event_id == event_id).all()
        assert len(rows) == 1
        assert rows[0].entity_id == "DIFFERENT_ENTITY"
    finally:
        try:
            db.rollback()
        except Exception:
            pass
        db.query(WebhookDelivery).filter(WebhookDelivery.event_id.like(f"{evt}%")).delete(synchronize_session=False)
        db.commit()
        db.close()


def test_dispatch_failure_does_not_mark_job_dispatched(monkeypatch):
    db = SessionLocal()
    job_id = "whj_dispatch_fail_1"
    try:
        org, rfq, intg, ep = _ensure_fixture(db)
        _cleanup(db, job_ids=[job_id], event_like=[f"{stable_scheduled_event_id(job_id)}%"])
        now = datetime.now(timezone.utc)
        _seed_job(db, job_id=job_id, org_id=org.id, intg_id=intg.id, rfq_id=rfq.id, due=now - timedelta(minutes=1))

        def boom(*a, **k):
            raise RuntimeError("boom")

        monkeypatch.setattr(wh, "emit_integration_event_best_effort", boom)
        res = wh.dispatch_due_comparison_jobs(db, org_id=org.id, force=True)
        assert not any(r["job_id"] == job_id for r in res)

        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        assert row.status == "pending"
        assert row.dispatched_at is None
        assert row.claim_id is None
        assert row.locked_by is None
    finally:
        try:
            db.rollback()
        except Exception:
            pass
        _cleanup(db, job_ids=[job_id], event_like=[f"{stable_scheduled_event_id(job_id)}%"])
        db.close()


def test_duplicate_scheduled_dispatch_does_not_create_duplicate_logical_delivery(monkeypatch):
    db = SessionLocal()
    job_id = "whj_dup_dispatch_1"
    evt = stable_scheduled_event_id(job_id)
    try:
        org, rfq, intg, ep = _ensure_fixture(db)
        _cleanup(db, job_ids=[job_id], event_like=[f"{evt}%"])
        now = datetime.now(timezone.utc)
        _seed_job(db, job_id=job_id, org_id=org.id, intg_id=intg.id, rfq_id=rfq.id, due=now - timedelta(minutes=1))

        monkeypatch.setattr(wh, "http_post_transport", lambda *a, **k: (200, "ok"))
        res1 = wh.dispatch_due_comparison_jobs(db, org_id=org.id, force=True)
        assert any(r["job_id"] == job_id for r in res1)
        rows1 = db.query(WebhookDelivery).filter(WebhookDelivery.event_id.like(f"{evt}%")).all()
        assert len(rows1) >= 1

        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
        row.status = "pending"
        row.scheduled_for = now - timedelta(minutes=1)
        row.dispatched_at = None
        row.claim_id = None
        row.locked_by = None
        row.locked_at = None
        row.lease_expires_at = None
        db.commit()

        res2 = wh.dispatch_due_comparison_jobs(db, org_id=org.id, force=True)
        assert any(r["job_id"] == job_id for r in res2)
        rows2 = db.query(WebhookDelivery).filter(WebhookDelivery.event_id.like(f"{evt}%")).all()
        assert len(rows2) == len(rows1)
    finally:
        try:
            db.rollback()
        except Exception:
            pass
        _cleanup(db, job_ids=[job_id], event_like=[f"{evt}%"])
        db.close()
