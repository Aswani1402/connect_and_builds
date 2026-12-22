"""Real PostgreSQL verification for Stage 1 collection extension lifecycle.

Runs only against the disposable local PostgreSQL test database when a test DSN
is provided (TEST_POSTGRES_DSN / POSTGRES_TEST_DSN / TEST_DATABASE_URL_PG).
Never uses .env.local or production/Neon credentials.
"""
import json
import os
import sys
import uuid
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException
from sqlalchemy import create_engine, text
from sqlalchemy.orm import sessionmaker

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from apps.api.src.core import webhooks as wh
from apps.api.src.core.webhooks import (
    recover_delivered_digest_checkpoints,
    stable_delivery_event_id,
)
from apps.api.src.modules.integrations import ExtendCollectionRequest, extend_rfq_collection
from packages.db.models import (
    AuditLog,
    Integration,
    Organization,
    Project,
    RFQ,
    RFQCollectionExtension,
    RFQDigestCheckpoint,
    Requirement,
    User,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookScheduledJob,
)


def _pg_url():
    return os.getenv("TEST_POSTGRES_DSN") or os.getenv("POSTGRES_TEST_DSN") or os.getenv("TEST_DATABASE_URL_PG")


def _normalize_pg_url(url: str) -> str:
    if url.startswith("postgres://"):
        return "postgresql+psycopg2://" + url[len("postgres://"):]
    if url.startswith("postgresql://") and not url.startswith("postgresql+"):
        return "postgresql+psycopg2://" + url[len("postgresql://"):]
    if url.startswith("postgresql+psycopg://"):
        return "postgresql+psycopg2://" + url[len("postgresql+psycopg://"):]
    return url


def _make_pg_sessions():
    url = _pg_url()
    if not url:
        pytest.skip("Disposable PostgreSQL DSN not available (TEST_POSTGRES_DSN/POSTGRES_TEST_DSN/TEST_DATABASE_URL_PG); real PG Stage 1 verification not executed")
    engine = create_engine(_normalize_pg_url(url))
    with engine.connect() as conn:
        conn.exec_driver_sql("SELECT 1")
    return engine, sessionmaker(bind=engine, autocommit=False, autoflush=False)


class _FakeRequest:
    def __init__(self, headers=None):
        self.headers = headers or {}


@pytest.fixture
def pg(monkeypatch):
    engine, Session = _make_pg_sessions()
    import packages.db.session as dbsession

    monkeypatch.setattr(dbsession, "SessionLocal", Session)
    monkeypatch.setattr(wh, "validate_outbound_webhook_url", lambda *a, **k: None)
    monkeypatch.setattr(wh, "http_post_transport", lambda *a, **k: (200, "ok"))
    try:
        yield engine, Session
    finally:
        engine.dispose()


def _create_fixture(Session):
    suf = uuid.uuid4().hex[:24]
    org_id = f"org_{suf[:16]}"
    user_id = f"usr_{suf[:16]}"
    project_id = f"prj_{suf[:16]}"
    requirement_id = f"req_{suf[:16]}"
    rfq_id = f"rfq_{suf}"  # 28 chars, same shape as production RFQ ULIDs
    integration_id = f"intg_{suf[:20]}"
    endpoint_id = ("whep_" + suf + "x" * 27)[:32]
    deadline = datetime.now(timezone.utc) + timedelta(days=3)
    db = Session()
    try:
        org = Organization(id=org_id, name="Stage1 PG Org", slug=f"stg1-{suf[:12]}", org_type="buyer", is_active=True)
        db.add(org)
        db.flush()
        user = User(
            id=user_id,
            org_id=org.id,
            email=f"stg1-{suf[:12]}@example.local",
            hashed_password="not-used-in-tests",
            full_name="Stage1 PG User",
            role="buyer",
            is_active=True,
            is_verified=True,
        )
        db.add(user)
        db.flush()
        project = Project(
            id=project_id,
            org_id=org.id,
            name="Stage1 PG Project",
            project_code=f"PRJ-{suf[:10]}",
            site_address="Disposable PG Site",
        )
        db.add(project)
        db.flush()
        req = Requirement(
            id=requirement_id,
            org_id=org.id,
            project_id=project.id,
            title="Stage1 PG Requirement",
            delivery_address="Disposable PG Site",
            created_by=user.id,
        )
        db.add(req)
        db.flush()
        rfq = RFQ(
            id=rfq_id,
            org_id=org.id,
            requirement_id=req.id,
            rfq_number=f"RFQ-STG1-{suf[:10]}",
            revision=1,
            title="Stage1 PG RFQ",
            status="open",
            collection_deadline=deadline,
            collection_generation=1,
            collection_extended_count=0,
        )
        db.add(rfq)
        db.flush()
        intg = Integration(
            id=integration_id,
            org_id=org.id,
            provider="generic",
            display_name="Stage1 PG Integration",
            is_enabled=True,
            comparison_window_minutes=0,
        )
        db.add(intg)
        db.flush()
        ep = WebhookEndpoint(
            id=endpoint_id,
            integration_id=intg.id,
            org_id=org.id,
            url="https://example.test/hook",
            signing_secret_encrypted=wh.encrypt_webhook_secret("pg-test-secret"),
            secret_prefix="whsec_pg",
            subscribed_events=json.dumps(["rfq.collection_extended", "rfq.comparison_ready"]),
            is_enabled=True,
        )
        db.add(ep)
        db.commit()
        return {
            "org_id": org_id,
            "rfq_id": rfq_id,
            "integration_id": integration_id,
            "endpoint_id": endpoint_id,
            "deadline": deadline.isoformat(),
            "suf": suf,
        }
    finally:
        db.close()


def _cleanup_fixture(Session, org_id):
    db = Session()
    try:
        db.rollback()
        for table in (
            "webhook_deliveries",
            "webhook_scheduled_jobs",
            "rfq_digest_checkpoints",
            "rfq_collection_extensions",
            "audit_logs",
            "rfqs",
            "requirements",
            "projects",
            "users",
            "webhook_endpoints",
            "integrations",
            "organizations",
        ):
            col = "id" if table in ("organizations",) else "org_id"
            if table == "webhook_deliveries":
                db.execute(text("delete from webhook_deliveries where org_id = :o"), {"o": org_id})
            elif table in ("webhook_scheduled_jobs", "rfq_digest_checkpoints", "rfq_collection_extensions", "audit_logs"):
                db.execute(text(f"delete from {table} where org_id = :o"), {"o": org_id})
            elif table == "rfqs":
                db.execute(text("delete from rfqs where org_id = :o"), {"o": org_id})
            elif table == "requirements":
                db.execute(text("delete from requirements where org_id = :o"), {"o": org_id})
            elif table == "projects":
                db.execute(text("delete from projects where org_id = :o"), {"o": org_id})
            elif table == "users":
                db.execute(text("delete from users where org_id = :o"), {"o": org_id})
            elif table == "webhook_endpoints":
                db.execute(text("delete from webhook_endpoints where org_id = :o"), {"o": org_id})
            elif table == "integrations":
                db.execute(text("delete from integrations where org_id = :o"), {"o": org_id})
            elif table == "organizations":
                db.execute(text("delete from organizations where id = :o"), {"o": org_id})
        db.commit()
    except Exception:
        db.rollback()
    finally:
        db.close()


def _call_extend(Session, fx, minutes, key, *, key_in_body=False):
    db = Session()
    try:
        intg = db.query(Integration).filter(Integration.id == fx["integration_id"]).first()
        req = ExtendCollectionRequest(extension_minutes=minutes, request_key=key if key_in_body else None)
        headers = {} if key_in_body else {"Idempotency-Key": key}
        result = extend_rfq_collection(
            fx["rfq_id"],
            req,
            _FakeRequest(headers),
            auth=(None, intg, fx["org_id"]),
            db=db,
        )
        return result
    finally:
        db.close()


def _digest_jobs(db, rfq_id):
    return db.query(WebhookScheduledJob).filter(
        WebhookScheduledJob.rfq_id == rfq_id,
        WebhookScheduledJob.id.like(f"whj_digest_{rfq_id}_%"),
    ).all()


def test_pg_issue_window_uses_issue_instant_and_preserves_overrides(pg):
    _, Session = pg
    fx = _create_fixture(Session)
    try:
        with Session() as db:
            db.execute(text("SET LOCAL TIME ZONE 'Asia/Kolkata'"))
            original = db.get(RFQ, fx["rfq_id"])
            assert original.collection_deadline == datetime.fromisoformat(fx["deadline"])
            assert original.collection_original_deadline == original.collection_deadline

            def issue(minutes=None):
                key = "rfq_" + uuid.uuid4().hex[:24]
                start, end, initial, issued = db.execute(text("""
                    INSERT INTO rfqs (id, org_id, requirement_id, rfq_number, status,
                                      created_at, updated_at, comparison_window_minutes)
                    SELECT :key, org_id, requirement_id, :key, 'open', now(), now(), :minutes
                    FROM rfqs WHERE id = :original
                    RETURNING created_at AT TIME ZONE 'UTC', collection_deadline,
                              collection_original_deadline, now()
                """), {"key": key, "original": original.id, "minutes": minutes}).one()
                assert start == issued
                assert end == initial
                return end - start

            config = db.get(Integration, fx["integration_id"])
            assert issue() == timedelta(0)  # Fixture explicitly requests immediate comparison.
            config.comparison_window_minutes = 35
            db.flush()
            assert issue() == timedelta(minutes=35)
            assert issue(45) == timedelta(minutes=45)
            config.is_enabled = False
            db.flush()
            assert issue() == timedelta(hours=1)
            db.refresh(original)
            assert original.collection_deadline == datetime.fromisoformat(fx["deadline"])
    finally:
        _cleanup_fixture(Session, fx["org_id"])


def test_pg_extension_atomic_history_checkpoints_outbox_and_replay(pg):
    _, Session = pg
    fx = _create_fixture(Session)
    try:
        first = _call_extend(Session, fx, 60, f"key-{fx['suf']}-a")
        assert first["replay"] is False
        assert first["generation"] == 2
        assert first["collection_extended_count"] == 1
        assert len(first["scheduled_checkpoints"]) == 4

        db = Session()
        try:
            rfq = db.query(RFQ).filter(RFQ.id == fx["rfq_id"]).first()
            assert rfq.collection_generation == 2
            assert rfq.collection_extended_count == 1
            assert rfq.collection_deadline is not None
            assert rfq.collection_original_deadline is not None

            history = db.query(RFQCollectionExtension).filter(
                RFQCollectionExtension.request_key == f"key-{fx['suf']}-a"
            ).all()
            assert len(history) == 1
            assert history[0].rfq_id == fx["rfq_id"]
            assert history[0].org_id == fx["org_id"]
            assert history[0].generation == 2

            audit = db.query(AuditLog).filter(
                AuditLog.org_id == fx["org_id"],
                AuditLog.action == "RFQ_COLLECTION_EXTENDED",
                AuditLog.entity_id == fx["rfq_id"],
            ).all()
            assert len(audit) == 1
            audit_details = json.loads(audit[0].details)
            assert audit_details["request_key"] == f"key-{fx['suf']}-a"
            assert audit_details["extension_minutes"] == 60

            cps = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"],
                RFQDigestCheckpoint.generation == 2,
            ).order_by(RFQDigestCheckpoint.sequence.asc()).all()
            assert [c.stage for c in cps] == ["15", "30", "45", "final"]
            assert [c.sequence for c in cps] == [1, 2, 3, 4]
            for cp in cps:
                assert cp.status == "scheduled"
                assert cp.job_id == f"whj_digest_{fx['rfq_id']}_g2_{cp.stage}"
                assert cp.event_id == f"evt_digest_{fx['rfq_id']}_g2_{cp.stage}"
                assert len(cp.job_id) <= 128
                assert len(cp.event_id) <= 64

            jobs = _digest_jobs(db, fx["rfq_id"])
            assert len(jobs) == 4
            assert {j.id for j in jobs} == {c.job_id for c in cps}
            assert all(j.status == "pending" and j.integration_id == fx["integration_id"] for j in jobs)

            deliveries = db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.collection_extended",
            ).all()
            assert len(deliveries) == 1
            delivery = deliveries[0]
            assert delivery.status == "delivered"
            assert delivery.event_id.startswith("evt_rfq_ext_")
            assert len(delivery.event_id) <= 64
            payload = json.loads(delivery.payload_json)
            assert payload["event_id"] == delivery.event_id
            assert payload["request_key"] == f"key-{fx['suf']}-a"
            assert payload["extension_minutes"] == 60
            assert payload["generation"] == 2
            assert payload["collection_generation"] == 2
            assert payload["replay"] is False
            first_payload = delivery.payload_json
            delivery_id = delivery.id
        finally:
            db.close()

        # Replay using body request_key (header omitted) must be an idempotent no-op.
        replay = _call_extend(Session, fx, 60, f"key-{fx['suf']}-a", key_in_body=True)
        assert replay["replay"] is True
        assert replay["generation"] == 2
        assert replay["collection_extended_count"] == 1
        assert replay["previous_deadline"] == first["previous_deadline"]
        assert replay["collection_deadline"] == first["collection_deadline"]

        db = Session()
        try:
            assert db.query(RFQ).filter(RFQ.id == fx["rfq_id"]).first().collection_generation == 2
            assert db.query(RFQCollectionExtension).filter(
                RFQCollectionExtension.request_key == f"key-{fx['suf']}-a"
            ).count() == 1
            assert db.query(AuditLog).filter(
                AuditLog.org_id == fx["org_id"],
                AuditLog.action == "RFQ_COLLECTION_EXTENDED",
            ).count() == 1
            cps = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 2
            ).all()
            assert len(cps) == 4
            assert len(_digest_jobs(db, fx["rfq_id"])) == 4
            deliveries = db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.collection_extended",
            ).all()
            assert len(deliveries) == 1
            assert deliveries[0].id == delivery_id
            assert deliveries[0].payload_json == first_payload
        finally:
            db.close()
    finally:
        _cleanup_fixture(Session, fx["org_id"])


def test_pg_replay_returns_original_snapshot_and_repairs_current_generation(pg):
    _, Session = pg
    fx = _create_fixture(Session)
    try:
        first = _call_extend(Session, fx, 30, f"key-{fx['suf']}-1")
        assert first["generation"] == 2
        first_prev = first["previous_deadline"]
        first_deadline = first["collection_deadline"]

        # Protect a delivered old-generation checkpoint and leave a claimed old digest job.
        db = Session()
        try:
            cp15 = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"],
                RFQDigestCheckpoint.generation == 2,
                RFQDigestCheckpoint.stage == "15",
            ).first()
            cp15.status = "delivered"
            cp15.delivered_at = datetime.now(timezone.utc)
            job_final = db.query(WebhookScheduledJob).filter(
                WebhookScheduledJob.id == f"whj_digest_{fx['rfq_id']}_g2_final"
            ).first()
            job_final.status = "processing"
            job_final.claim_id = "old-claim"
            job_final.locked_by = "old-worker"
            job_final.locked_at = datetime.now(timezone.utc)
            job_final.lease_expires_at = datetime.now(timezone.utc) + timedelta(minutes=5)
            job_final.lease_version = 1
            db.commit()
        finally:
            db.close()

        second = _call_extend(Session, fx, 15, f"key-{fx['suf']}-2")
        assert second["generation"] == 3
        assert second["collection_extended_count"] == 2

        db = Session()
        try:
            old_cps = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 2
            ).all()
            assert len(old_cps) == 4
            by_stage = {c.stage: c for c in old_cps}
            assert by_stage["15"].status == "delivered"
            for st in ("30", "45", "final"):
                assert by_stage[st].status == "superseded"

            old_jobs = {j.id: j for j in _digest_jobs(db, fx["rfq_id"]) if f"_g2_" in j.id}
            assert len(old_jobs) == 4
            assert old_jobs[f"whj_digest_{fx['rfq_id']}_g2_final"].status == "cancelled"
            assert old_jobs[f"whj_digest_{fx['rfq_id']}_g2_final"].claim_id is None
            assert old_jobs[f"whj_digest_{fx['rfq_id']}_g2_final"].locked_by is None
            assert old_jobs[f"whj_digest_{fx['rfq_id']}_g2_final"].lease_expires_at is None

            gen3_cps = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 3
            ).all()
            assert len(gen3_cps) == 4
            gen3_jobs = [j for j in _digest_jobs(db, fx["rfq_id"]) if "_g3_" in j.id]
            assert len(gen3_jobs) == 4
        finally:
            db.close()

        # Replaying the first key after a later extension must return the original snapshot
        # and must not resurrect old-generation checkpoints/jobs or emit a new event.
        replay_first = _call_extend(Session, fx, 30, f"key-{fx['suf']}-1")
        assert replay_first["replay"] is True
        assert replay_first["generation"] == 2
        assert replay_first["collection_extended_count"] == 1
        assert replay_first["previous_deadline"] == first_prev
        assert replay_first["collection_deadline"] == first_deadline

        db = Session()
        try:
            assert db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 2
            ).count() == 4
            assert len([j for j in _digest_jobs(db, fx["rfq_id"]) if "_g2_" in j.id]) == 4
            assert len([j for j in _digest_jobs(db, fx["rfq_id"]) if "_g2_" in j.id and j.status == "pending"]) == 0
            assert db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.collection_extended",
            ).count() == 2
            # Delete one current-generation checkpoint/job to simulate partial scheduling loss.
            missing_cp = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"],
                RFQDigestCheckpoint.generation == 3,
                RFQDigestCheckpoint.stage == "45",
            ).first()
            missing_job_id = missing_cp.job_id
            db.delete(missing_cp)
            db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == missing_job_id).delete(
                synchronize_session=False
            )
            db.commit()
        finally:
            db.close()

        repaired = _call_extend(Session, fx, 15, f"key-{fx['suf']}-2")
        assert repaired["replay"] is True
        assert repaired["generation"] == 3
        assert repaired["collection_extended_count"] == 2
        assert len(repaired["scheduled_checkpoints"]) == 4

        db = Session()
        try:
            gen3_cps = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 3
            ).all()
            assert len(gen3_cps) == 4
            assert {c.stage for c in gen3_cps} == {"15", "30", "45", "final"}
            gen3_jobs = [j for j in _digest_jobs(db, fx["rfq_id"]) if "_g3_" in j.id]
            assert len(gen3_jobs) == 4
            assert {j.id for j in gen3_jobs} == {c.job_id for c in gen3_cps}
            assert db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.collection_extended",
            ).count() == 2
            assert db.query(RFQCollectionExtension).filter(
                RFQCollectionExtension.rfq_id == fx["rfq_id"]
            ).count() == 2
        finally:
            db.close()
    finally:
        _cleanup_fixture(Session, fx["org_id"])


def test_pg_concurrent_same_key_and_different_keys_are_atomic(pg):
    _, Session = pg
    fx = _create_fixture(Session)
    try:
        same_key = f"key-{fx['suf']}-same"
        with ThreadPoolExecutor(max_workers=2) as pool:
            results = list(pool.map(lambda _: _call_extend(Session, fx, 40, same_key), range(2)))
        assert all(r["outcome"] == "extended" for r in results)
        assert {r["generation"] for r in results} == {2}
        assert {r["collection_extended_count"] for r in results} == {1}
        assert sorted(bool(r["replay"]) for r in results) == [False, True]

        db = Session()
        try:
            rfq = db.query(RFQ).filter(RFQ.id == fx["rfq_id"]).first()
            assert rfq.collection_generation == 2
            assert rfq.collection_extended_count == 1
            assert db.query(RFQCollectionExtension).filter(
                RFQCollectionExtension.rfq_id == fx["rfq_id"]
            ).count() == 1
            assert db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 2
            ).count() == 4
            assert len(_digest_jobs(db, fx["rfq_id"])) == 4
            assert db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.collection_extended",
            ).count() == 1
        finally:
            db.close()

        # Two different keys concurrently must serialize on the RFQ row lock and
        # produce two generations without lost count/generation updates.
        keys = [f"key-{fx['suf']}-d1", f"key-{fx['suf']}-d2"]
        with ThreadPoolExecutor(max_workers=2) as pool:
            diff_results = list(pool.map(lambda k: _call_extend(Session, fx, 20, k), keys))
        assert sorted(r["generation"] for r in diff_results) == [3, 4]
        assert sorted(r["collection_extended_count"] for r in diff_results) == [2, 3]

        db = Session()
        try:
            rfq = db.query(RFQ).filter(RFQ.id == fx["rfq_id"]).first()
            assert rfq.collection_generation == 4
            assert rfq.collection_extended_count == 3
            assert db.query(RFQCollectionExtension).filter(
                RFQCollectionExtension.rfq_id == fx["rfq_id"]
            ).count() == 3
            assert db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"], RFQDigestCheckpoint.generation == 4
            ).count() == 4
            assert len([j for j in _digest_jobs(db, fx["rfq_id"]) if "_g4_" in j.id]) == 4
            assert len([j for j in _digest_jobs(db, fx["rfq_id"]) if "_g2_" in j.id and j.status == "pending"]) == 0
            assert len([j for j in _digest_jobs(db, fx["rfq_id"]) if "_g3_" in j.id and j.status == "pending"]) == 0
            assert db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.collection_extended",
            ).count() == 3
        finally:
            db.close()
    finally:
        _cleanup_fixture(Session, fx["org_id"])


def test_pg_extension_request_key_conflict_and_cross_org_isolation(pg):
    _, Session = pg
    fx = _create_fixture(Session)
    fx2 = _create_fixture(Session)
    try:
        key = f"key-{fx['suf']}-conflict"
        assert _call_extend(Session, fx, 10, key)["outcome"] == "extended"
        with pytest.raises(HTTPException) as exc:
            _call_extend(Session, fx2, 10, key)
        assert exc.value.status_code == 409
        # Cross-org direct call on fx2 RFQ with fx org_id must be not_found.
        with pytest.raises(HTTPException) as exc2:
            db = Session()
            try:
                intg = db.query(Integration).filter(Integration.id == fx2["integration_id"]).first()
                extend_rfq_collection(
                    fx2["rfq_id"],
                    ExtendCollectionRequest(extension_minutes=10),
                    _FakeRequest({"Idempotency-Key": f"key-{fx2['suf']}-x"}),
                    auth=(None, intg, fx["org_id"]),
                    db=db,
                )
            finally:
                db.close()
        assert exc2.value.status_code == 404
    finally:
        _cleanup_fixture(Session, fx["org_id"])
        _cleanup_fixture(Session, fx2["org_id"])


def test_pg_digest_outbox_delivery_gates_checkpoint_and_dispatch_skips_superseded(pg):
    _, Session = pg
    fx = _create_fixture(Session)
    try:
        res = _call_extend(Session, fx, 30, f"key-{fx['suf']}-digest")
        assert res["generation"] == 2

        db = Session()
        try:
            # Simulate a delivered digest outbox row whose checkpoint advance was lost.
            cp30 = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"],
                RFQDigestCheckpoint.generation == 2,
                RFQDigestCheckpoint.stage == "30",
            ).first()
            logical_id = f"evt_job_{cp30.job_id}"
            stored_id = stable_delivery_event_id(logical_id, fx["endpoint_id"])
            assert len(stored_id) <= 64
            delivery = WebhookDelivery(
                id=f"whd_{fx['suf'][:24]}",
                webhook_endpoint_id=fx["endpoint_id"],
                integration_id=fx["integration_id"],
                org_id=fx["org_id"],
                event_id=stored_id,
                event_type="rfq.comparison_ready",
                entity_type="rfq",
                entity_id=fx["rfq_id"],
                payload_json=json.dumps({"event_id": stored_id, "scheduled_job_id": cp30.job_id}),
                attempt_count=1,
                status="delivered",
                delivered_at=datetime.now(timezone.utc),
            )
            db.add(delivery)
            db.commit()
        finally:
            db.close()

        summary = recover_delivered_digest_checkpoints(batch_size=200)
        assert summary["errors"] == 0
        assert summary["scanned"] >= 1

        db = Session()
        try:
            cp30 = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"],
                RFQDigestCheckpoint.generation == 2,
                RFQDigestCheckpoint.stage == "30",
            ).first()
            assert cp30.status == "delivered"
            assert cp30.delivered_at is not None

            # Make the current-generation stage "15" job due, dispatch it, and verify
            # delivery confirmation advances its checkpoint in the same PG database.
            job15 = db.query(WebhookScheduledJob).filter(
                WebhookScheduledJob.id == f"whj_digest_{fx['rfq_id']}_g2_15"
            ).first()
            job15.scheduled_for = datetime.now(timezone.utc) - timedelta(minutes=1)
            db.commit()
        finally:
            db.close()

        dispatched = wh.dispatch_due_comparison_jobs(
            db := Session(), org_id=fx["org_id"], force=False
        )
        try:
            assert any(d["job_id"] == f"whj_digest_{fx['rfq_id']}_g2_15" for d in dispatched)
        finally:
            db.close()

        db = Session()
        try:
            cp15 = db.query(RFQDigestCheckpoint).filter(
                RFQDigestCheckpoint.rfq_id == fx["rfq_id"],
                RFQDigestCheckpoint.generation == 2,
                RFQDigestCheckpoint.stage == "15",
            ).first()
            assert cp15.status == "delivered"
            job15 = db.query(WebhookScheduledJob).filter(
                WebhookScheduledJob.id == f"whj_digest_{fx['rfq_id']}_g2_15"
            ).first()
            assert job15.status == "dispatched"
            digest_deliveries = db.query(WebhookDelivery).filter(
                WebhookDelivery.org_id == fx["org_id"],
                WebhookDelivery.event_type == "rfq.comparison_ready",
            ).all()
            assert any(d.event_id.startswith("evt_job_whj_digest_") for d in digest_deliveries)
            assert all(len(d.event_id) <= 64 for d in digest_deliveries)
        finally:
            db.close()

        # Supersede gen 2, then ensure a still-pending old-gen digest job is never dispatched.
        third = _call_extend(Session, fx, 10, f"key-{fx['suf']}-next")
        assert third["generation"] == 3
        db = Session()
        try:
            old_job = db.query(WebhookScheduledJob).filter(
                WebhookScheduledJob.id == f"whj_digest_{fx['rfq_id']}_g2_45"
            ).first()
            assert old_job.status == "cancelled"
            old_job.scheduled_for = datetime.now(timezone.utc) - timedelta(minutes=2)
            old_job.status = "pending"
            db.commit()
        finally:
            db.close()
        db = Session()
        try:
            wh.dispatch_due_comparison_jobs(db, org_id=fx["org_id"], force=True)
        finally:
            db.close()
        db = Session()
        try:
            old_job = db.query(WebhookScheduledJob).filter(
                WebhookScheduledJob.id == f"whj_digest_{fx['rfq_id']}_g2_45"
            ).first()
            assert old_job.status == "cancelled"
            old_deliveries = db.query(WebhookDelivery).filter(
                WebhookDelivery.event_id == stable_delivery_event_id(f"evt_job_{old_job.id}", fx["endpoint_id"])
            ).all()
            assert old_deliveries == []
        finally:
            db.close()
    finally:
        _cleanup_fixture(Session, fx["org_id"])


def test_pg_single_alembic_head_and_0036_identifier_lengths_compatible():
    from alembic.config import Config
    from alembic.script import ScriptDirectory

    repo_root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", ".."))
    cfg = Config(os.path.join(repo_root, "packages", "db", "alembic.ini"))
    cfg.set_main_option("script_location", os.path.join(repo_root, "packages", "db", "alembic"))
    script = ScriptDirectory.from_config(cfg)
    heads = script.get_heads()
    assert len(heads) == 1
    assert script.get_revision("0036_digest_id_lengths") is not None

    engine, Session = _make_pg_sessions()
    try:
        with engine.connect() as conn:
            head = conn.execute(text("select version_num from alembic_version")).scalar()
            assert head == heads[0]
            rows = conn.execute(text(
                "select table_name, column_name, character_maximum_length "
                "from information_schema.columns "
                "where table_name in ('webhook_deliveries','webhook_scheduled_jobs','rfq_digest_checkpoints') "
                "and (table_name, column_name) in ("
                "('webhook_deliveries','event_id'),"
                "('webhook_scheduled_jobs','id'),"
                "('rfq_digest_checkpoints','job_id'),"
                "('rfq_digest_checkpoints','event_id'))"
            )).fetchall()
            lengths = {(r[0], r[1]): r[2] for r in rows}
            assert lengths[("webhook_deliveries", "event_id")] == 64
            assert lengths[("webhook_scheduled_jobs", "id")] == 128
            assert lengths[("rfq_digest_checkpoints", "job_id")] == 128
            assert lengths[("rfq_digest_checkpoints", "event_id")] == 64
        from packages.db.models import WebhookDelivery as WD, WebhookScheduledJob as WSJ, RFQDigestCheckpoint as RDC
        assert WD.__table__.c.event_id.type.length == 64
        assert WSJ.__table__.c.id.type.length == 128
        assert RDC.__table__.c.job_id.type.length == 128
        assert RDC.__table__.c.event_id.type.length == 64
    finally:
        engine.dispose()
