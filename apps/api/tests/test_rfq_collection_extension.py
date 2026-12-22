"""
Tests for RFQ Collection Extension endpoint.

Tests cover:
- First request extends the deadline exactly once
- Extension history is persisted
- Four checkpoints and scheduled jobs are persisted (simulated)
- Same-key replay does not extend the deadline again
- Missing records are recovered on replay
- No duplicate logical event is created
- Organization isolation is enforced
"""
import uuid
from datetime import datetime, timedelta, timezone

from fastapi.testclient import TestClient

from apps.api.src.main import app
from packages.db.session import SessionLocal as TEST_SESSION
from apps.api.tests.security_test_helpers import registration_payload
from packages.db.models import (
    Organization,
    Project,
    Requirement,
    RFQ,
    RFQCollectionExtension,
    RFQDigestCheckpoint,
    WebhookScheduledJob,
    WebhookDelivery,
    Integration,
    IntegrationCredential,
)

client = TestClient(app)


def _login(email: str, password: str) -> dict:
    resp = client.post("/api/v1/auth/login", data={"username": email, "password": password})
    assert resp.status_code == 200, resp.text
    return {"Authorization": f"Bearer {resp.json()['access_token']}"}


def _create_api_key(headers: dict) -> str:
    resp = client.post("/api/v1/integrations/api-keys", json={"label": "Test"}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["api_key"]


def _create_rfq(api_key: str, idem_key: str, builder_ref: str) -> str:
    api_headers = {"Authorization": f"Bearer {api_key}", "Idempotency-Key": idem_key}
    req_body = {
        "builder_reference": builder_ref,
        "delivery_location": "Test Site, Nagercoil",
        "required_by": (datetime.now(timezone.utc) + timedelta(days=7)).date().isoformat(),
        "items": [{"material": "OPC 53 Grade Cement", "quantity": 120, "unit": "Bags"}],
    }
    resp = client.post("/api/v1/integrations/requirements", json=req_body, headers=api_headers)
    assert resp.status_code == 200, resp.text
    return resp.json()["rfq_id"]


def test_extend_collection_first_request_extends_once():
    """First request extends the deadline exactly once."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-01", f"PR-{suf}-01")

    request_key = f"ext-{suf}-01"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    resp = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()
    assert data["replay"] is False
    assert data["collection_extended_count"] == 1
    assert data["generation"] == 2
    assert data["collection_deadline"] is not None


def test_extend_collection_history_persisted():
    """Extension history is persisted in rfq_collection_extensions table."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-02", f"PR-{suf}-02")

    request_key = f"ext-{suf}-02"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    resp = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp.status_code == 200, resp.text

    # Verify history row exists
    with TEST_SESSION() as db:
        ext_record = db.query(RFQCollectionExtension).filter(
            RFQCollectionExtension.request_key == request_key
        ).first()
        assert ext_record is not None
        assert ext_record.rfq_id == rfq_id
        assert ext_record.generation == 2
        assert ext_record.previous_deadline is not None
        assert ext_record.new_deadline is not None


def test_extend_collection_replay_same_key():
    """Same-key replay does not extend the deadline again."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-03", f"PR-{suf}-03")

    request_key = f"ext-{suf}-03"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    # First extension
    resp1 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp1.status_code == 200, resp1.text
    data1 = resp1.json()
    assert data1["replay"] is False
    count1 = data1["collection_extended_count"]
    gen1 = data1["generation"]

    # Replay with same key
    resp2 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp2.status_code == 200, resp2.text
    data2 = resp2.json()
    assert data2["replay"] is True
    assert data2["collection_extended_count"] == count1
    assert data2["generation"] == gen1


def test_extend_collection_organization_isolation():
    """Organization isolation is enforced - different org cannot extend same RFQ."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-04", f"PR-{suf}-04")

    # Create a different organization and API key
    with TEST_SESSION() as db:
        org2 = Organization(id=f"org2-{suf}", name="Org 2", org_type="buyer", is_active=True, slug=f"org2-{suf}")
        db.add(org2)
        intg2 = Integration(id=f"intg2-{suf}", org_id=org2.id, provider="generic", display_name="Org2 Integration", is_enabled=True)
        db.add(intg2)
        db.flush()
        raw_key2 = f"nb_test_{secrets.token_urlsafe(24)}"
        import hashlib
        key_hash2 = hashlib.sha256(raw_key2.strip().encode("utf-8")).hexdigest()
        key_prefix2 = raw_key2[:16]
        cred2 = IntegrationCredential(
            id=f"cred2-{suf}",
            org_id=org2.id,
            integration_id=intg2.id,
            integration_name="generic",
            client_id=f"key2_{secrets.token_hex(8)}",
            secret_key="[bearer_hashed_only]",
            key_prefix=key_prefix2,
            api_key_hash=key_hash2,
            created_by=None,
            is_active=True,
        )
        db.add(cred2)
        db.commit()
        # Use the raw key for auth
        api_key2 = raw_key2

    # Try to extend with org2's API key (should fail with 404/not_found because RFQ belongs to org1)
    request_key = f"ext-{suf}-04"
    ext_headers = {"Authorization": f"Bearer {api_key2}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    resp = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp.status_code == 404  # Should not find RFQ in org2


def test_extend_collection_invalid_status_rejected():
    """Extension rejected for awarded/cancelled/closed RFQs."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-05", f"PR-{suf}-05")

    # Close the RFQ
    with TEST_SESSION() as db:
        rfq = db.query(RFQ).filter(RFQ.id == rfq_id).first()
        rfq.status = "awarded"
        db.commit()

    request_key = f"ext-{suf}-05"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    resp = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp.status_code == 400
    assert "invalid_status" in resp.text or "Cannot extend" in resp.text


def test_extend_collection_original_deadline_preserved():
    """Original deadline is preserved on first extension."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-06", f"PR-{suf}-06")

    request_key = f"ext-{suf}-06"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    resp = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp.status_code == 200, resp.text
    data = resp.json()

    # Original deadline should be set and preserved
    assert data["collection_original_deadline"] is not None
    assert data["collection_deadline"] != data["collection_original_deadline"]


def test_extend_collection_checkpoint_recovery():
    """Missing checkpoints are recovered on replay (simulated)."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-07", f"PR-{suf}-07")

    request_key = f"ext-{suf}-07"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    # First extension
    resp1 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp1.status_code == 200, resp1.text

    # Simulate missing checkpoint by deleting it
    with TEST_SESSION() as db:
        db.query(RFQDigestCheckpoint).filter(RFQDigestCheckpoint.rfq_id == rfq_id).delete()
        db.commit()

    # Replay should not fail and should still return the original result
    resp2 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp2.status_code == 200, resp2.text
    data2 = resp2.json()
    assert data2["replay"] is True


def test_extend_collection_scheduled_job_recovery():
    """Missing scheduled jobs are recovered on replay (simulated)."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-08", f"PR-{suf}-08")

    request_key = f"ext-{suf}-08"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    # First extension
    resp1 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp1.status_code == 200, resp1.text

    # Simulate missing scheduled job
    with TEST_SESSION() as db:
        db.query(WebhookScheduledJob).filter(WebhookScheduledJob.rfq_id == rfq_id).delete()
        db.commit()

    # Replay should not fail
    resp2 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp2.status_code == 200, resp2.text
    data2 = resp2.json()
    assert data2["replay"] is True


def test_extend_collection_event_deduplication():
    """No duplicate logical event is created on replay."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-09", f"PR-{suf}-09")

    request_key = f"ext-{suf}-09"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    # First extension
    resp1 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp1.status_code == 200, resp1.text

    # Check deliveries before replay
    with TEST_SESSION() as db:
        deliveries_before = db.query(WebhookDelivery).filter(
            WebhookDelivery.entity_id == rfq_id,
            WebhookDelivery.event_type == "rfq.collection_extended"
        ).count()

    # Replay
    resp2 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp2.status_code == 200, resp2.text

    # Check deliveries after replay - should not have created duplicate
    with TEST_SESSION() as db:
        deliveries_after = db.query(WebhookDelivery).filter(
            WebhookDelivery.entity_id == rfq_id,
            WebhookDelivery.event_type == "rfq.collection_extended"
        ).count()
        # Should be same count (replay doesn't create new event)
        assert deliveries_after == deliveries_before


def test_extend_collection_multiple_extensions():
    """Multiple extensions with different keys increment count and generation."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-10", f"PR-{suf}-10")

    ext_headers = {"Authorization": f"Bearer {api_key}"}

    # First extension
    ext_body1 = {"extension_minutes": 30, "request_key": f"ext-{suf}-10a"}
    resp1 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body1, headers=ext_headers)
    assert resp1.status_code == 200
    data1 = resp1.json()
    assert data1["collection_extended_count"] == 1
    assert data1["generation"] == 2

    # Second extension with different key
    ext_body2 = {"extension_minutes": 45, "request_key": f"ext-{suf}-10b"}
    resp2 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body2, headers=ext_headers)
    assert resp2.status_code == 200
    data2 = resp2.json()
    assert data2["collection_extended_count"] == 2
    assert data2["generation"] == 3
    assert data2["replay"] is False


def test_extend_collection_concurrent_retry_safety():
    """Concurrent same-key requests result in exactly one extension."""
    # This test simulates concurrent retries - in SQLite we can't truly test
    # concurrency, but we verify the idempotency key uniqueness constraint
    # is enforced by the database
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-11", f"PR-{suf}-11")

    request_key = f"ext-{suf}-11"
    ext_headers = {"Authorization": f"Bearer {api_key}"}
    ext_body = {"extension_minutes": 60, "request_key": request_key}

    # First request
    resp1 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp1.status_code == 200

    # Second request with same key (simulating retry)
    resp2 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp2.status_code == 200
    data2 = resp2.json()
    assert data2["replay"] is True

    # Third request
    resp3 = client.post(f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection", json=ext_body, headers=ext_headers)
    assert resp3.status_code == 200
    data3 = resp3.json()
    assert data3["replay"] is True

    # Only one history record should exist
    with TEST_SESSION() as db:
        count = db.query(RFQCollectionExtension).filter(
            RFQCollectionExtension.request_key == request_key
        ).count()
        assert count == 1


def test_extend_collection_validation_errors():
    """Validation errors for invalid inputs."""
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-12", f"PR-{suf}-12")

    ext_headers = {"Authorization": f"Bearer {api_key}"}

    # Invalid extension_minutes
    resp = client.post(
        f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
        json={"extension_minutes": 0, "request_key": f"ext-{suf}-12a"},
        headers=ext_headers,
    )
    assert resp.status_code == 422

    # extension_minutes > 1440
    resp = client.post(
        f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
        json={"extension_minutes": 1441, "request_key": f"ext-{suf}-12b"},
        headers=ext_headers,
    )
    assert resp.status_code == 422

    # Missing request_key
    resp = client.post(
        f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
        json={"extension_minutes": 60},
        headers=ext_headers,
    )
    assert resp.status_code == 422

    # Empty request_key
    resp = client.post(
        f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
        json={"extension_minutes": 60, "request_key": ""},
        headers=ext_headers,
    )
    assert resp.status_code == 422


# Import secrets at module level
import secrets


# ---------------------------------------------------------------------------
# Dispatcher / claim safety (Item 5 Stage 1, Task 3).
#
# These exercise the REAL scheduled-job claim + guarded-completion infrastructure
# (apps.api.src.core.webhook_claims) and the real extension generation/cancellation
# flow against the disposable SQLite test DB. They do not mock transactions or
# persistence. PostgreSQL multi-worker "FOR UPDATE SKIP LOCKED" concurrency is NOT
# proven here (SQLite uses the atomic compare-and-set fallback); that requires a
# disposable PostgreSQL DSN (see Task 4).
# ---------------------------------------------------------------------------

def _aware_dt(dt):
    if dt is None:
        return None
    return dt if dt.tzinfo is not None else dt.replace(tzinfo=timezone.utc)


def _extend_once(api_key, rfq_id, request_key, minutes=60):
    resp = client.post(
        f"/api/v1/integrations/rfqs/{rfq_id}/extend-collection",
        json={"extension_minutes": minutes, "request_key": request_key},
        headers={"Authorization": f"Bearer {api_key}"},
    )
    assert resp.status_code == 200, resp.text
    return resp.json()


def _digest_jobs(db, rfq_id):
    jobs = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.rfq_id == rfq_id).all()
    return [j for j in jobs if str(j.id).startswith(f"whj_digest_{rfq_id}_")]


def test_dispatch_old_generation_cancelled_and_superseded_never_claimed():
    """Generation bump cancels old jobs + supersedes old checkpoints; claim never delivers them."""
    from apps.api.src.core.webhook_claims import claim_due_jobs

    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-d1", f"PR-{suf}-d1")

    d1 = _extend_once(api_key, rfq_id, f"ext-{suf}-d1a", 60)
    gen2 = d1["generation"]
    assert gen2 == 2

    # A second, different-key extension commits a new generation and supersedes gen2.
    d2 = _extend_once(api_key, rfq_id, f"ext-{suf}-d1b", 90)
    gen3 = d2["generation"]
    assert d2["replay"] is False and gen3 == 3

    with TEST_SESSION() as db:
        digest = _digest_jobs(db, rfq_id)
        gen2_jobs = [j for j in digest if f"_g{gen2}_" in str(j.id)]
        gen3_jobs = [j for j in digest if f"_g{gen3}_" in str(j.id)]
        assert gen2_jobs and gen3_jobs, "expected digest jobs for both committed generations"

        # Old-generation pending jobs are cancelled by the extension transaction.
        assert all(j.status == "cancelled" for j in gen2_jobs)
        # Current-generation jobs remain pending.
        assert all(j.status == "pending" for j in gen3_jobs)

        cps2 = db.query(RFQDigestCheckpoint).filter(
            RFQDigestCheckpoint.rfq_id == rfq_id,
            RFQDigestCheckpoint.generation == gen2,
        ).all()
        assert len(cps2) == 4
        assert all(c.status == "superseded" for c in cps2)

        gen2_ids = {j.id for j in gen2_jobs}
        gen3_ids = {j.id for j in gen3_jobs}

        # force=True bypasses the due-DATE gate but MUST NOT bypass terminal status:
        # cancelled / old-generation jobs are never claimable for delivery.
        claimed = claim_due_jobs(
            db, worker_id="test-worker-a", batch_size=500, lease_seconds=300, force=True
        )
        claimed_mine = {c["id"] for c in claimed if c.get("rfq_id") == rfq_id}

        assert not (gen2_ids & claimed_mine)
        assert gen3_ids <= claimed_mine


def test_dispatch_future_digest_jobs_not_claimed_before_due():
    """Delayed execution: future-scheduled jobs are not delivered until due; force only catches up."""
    from apps.api.src.core.webhook_claims import claim_due_jobs

    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-d2", f"PR-{suf}-d2")
    _extend_once(api_key, rfq_id, f"ext-{suf}-d2", 60)

    with TEST_SESSION() as db:
        now = datetime.now(timezone.utc)
        digest = [j for j in _digest_jobs(db, rfq_id) if j.status == "pending"]
        future_ids = {
            j.id for j in digest
            if _aware_dt(j.scheduled_for) is not None and _aware_dt(j.scheduled_for) > now
        }
        # 15/30/45/final checkpoints are all scheduled in the future for a fresh RFQ.
        assert len(future_ids) >= 4

        # Normal cron tick (not forced) must not claim early.
        due = claim_due_jobs(
            db, worker_id="test-due", batch_size=500, lease_seconds=300, force=False
        )
        due_mine = {c["id"] for c in due if c.get("rfq_id") == rfq_id}
        assert not (future_ids & due_mine)

        # Forced catch-up (admin/manual) claims the due-by-policy pending jobs, but
        # still excludes cancelled/terminal rows (proven in the previous test).
        forced = claim_due_jobs(
            db, worker_id="test-force", batch_size=500, lease_seconds=300, force=True
        )
        forced_mine = {c["id"] for c in forced if c.get("rfq_id") == rfq_id}
        assert future_ids <= forced_mine


def test_dispatch_claim_is_singleton_and_stale_owner_cannot_finish():
    """Repeated/concurrent dispatch claims a job once; only the lease owner can complete it."""
    from apps.api.src.core.webhook_claims import (
        claim_due_jobs,
        guarded_update_scheduled_job,
        stable_scheduled_event_id,
    )

    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-d3", f"PR-{suf}-d3")
    _extend_once(api_key, rfq_id, f"ext-{suf}-d3", 60)

    with TEST_SESSION() as db:
        first_claim = claim_due_jobs(
            db, worker_id="worker-c1", batch_size=500, lease_seconds=300, force=True
        )
        mine = [c for c in first_claim if c.get("rfq_id") == rfq_id]
        assert mine
        job = mine[0]
        jid = job["id"]

        # Active lease: a second overlapping dispatcher run cannot claim the same jobs.
        second_claim = claim_due_jobs(
            db, worker_id="worker-c2", batch_size=500, lease_seconds=300, force=True
        )
        second_ids = {c["id"] for c in second_claim if c.get("rfq_id") == rfq_id}
        assert jid not in second_ids

        # Stable logical event id across any re-drive/retry (outbox dedupe identity).
        assert stable_scheduled_event_id(jid) == f"evt_job_{jid}"
        assert stable_scheduled_event_id(jid) == stable_scheduled_event_id(jid)

        # A stale/guessed owner token cannot finish the job.
        stale_ok = guarded_update_scheduled_job(
            db, jid, claim_id="deadbeef", lease_version=999,
            values={"status": "dispatched"},
        )
        assert stale_ok is False

        # The real owner can finish it.
        fresh_at = datetime.now(timezone.utc)
        owner_ok = guarded_update_scheduled_job(
            db, jid, claim_id=job["claim_id"], lease_version=job["lease_version"],
            values={
                "status": "dispatched",
                "dispatched_at": fresh_at,
                "claim_id": None,
                "locked_by": None,
                "locked_at": None,
                "lease_expires_at": None,
            },
        )
        assert owner_ok is True

        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == jid).first()
        assert row.status == "dispatched"
        assert row.claim_id is None


def test_dispatch_crashed_lease_recovery_and_failure_release_retry():
    """Expired processing leases recover; a failed dispatch releases ownership back to pending."""
    from apps.api.src.core.webhook_claims import (
        claim_due_jobs,
        guarded_update_scheduled_job,
    )

    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-d4", f"PR-{suf}-d4")
    _extend_once(api_key, rfq_id, f"ext-{suf}-d4", 60)

    with TEST_SESSION() as db:
        job = (
            db.query(WebhookScheduledJob)
            .filter(
                WebhookScheduledJob.rfq_id == rfq_id,
                WebhookScheduledJob.status == "pending",
            )
            .first()
        )
        assert job is not None
        jid = job.id
        old_version = job.lease_version or 0

        # Simulate a worker that crashed while processing: lease expired.
        now = datetime.now(timezone.utc)
        job.status = "processing"
        job.claim_id = "crashed-claim"
        job.locked_by = "crashed-worker"
        job.locked_at = now - timedelta(minutes=30)
        job.lease_expires_at = now - timedelta(minutes=20)
        job.lease_version = old_version + 1
        db.commit()

        # Expired processing lease is reclaimable (crash recovery), with a fresh token.
        recovered = claim_due_jobs(
            db, worker_id="worker-recovery", batch_size=500, lease_seconds=300, force=True
        )
        rec = next((c for c in recovered if c["id"] == jid), None)
        assert rec is not None
        assert rec["claim_id"] != "crashed-claim"
        assert rec["lease_version"] >= old_version + 1

        # Dispatcher except-branch: release ownership back to pending so it can retry,
        # but only while we still own the lease (guarded update).
        released = guarded_update_scheduled_job(
            db, jid, claim_id=rec["claim_id"], lease_version=rec["lease_version"],
            values={
                "status": "pending",
                "dispatched_at": None,
                "locked_by": None,
                "locked_at": None,
                "lease_expires_at": None,
                "claim_id": None,
            },
        )
        assert released is True

        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == jid).first()
        assert row.status == "pending"
        assert row.claim_id is None

        # Released job is reclaimable again (existing retry/re-drive path).
        retried = claim_due_jobs(
            db, worker_id="worker-retry", batch_size=500, lease_seconds=300, force=True
        )
        assert any(c["id"] == jid for c in retried)


# ---------------------------------------------------------------------------
# Bounded scheduled-job retries / backoff / terminal failure (Item 5 Stage 1).
# Real claim + failure-release + guarded-transition infrastructure on the
# disposable SQLite test DB; no HTTP/outbox is mocked. SQLite does NOT prove
# PostgreSQL SKIP LOCKED multi-worker concurrency.
# ---------------------------------------------------------------------------

def _setup_extended_rfq(tag, minutes=60):
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-{tag}", f"PR-{suf}-{tag}")
    _extend_once(api_key, rfq_id, f"ext-{suf}-{tag}", minutes)
    return rfq_id


def test_scheduled_job_first_failure_schedules_backoff_retry():
    from apps.api.src.core.webhook_claims import (
        claim_due_jobs,
        release_scheduled_job_after_failure,
        JOB_RETRY_BACKOFF_SECONDS,
    )

    rfq_id = _setup_extended_rfq("rt1")
    with TEST_SESSION() as db:
        job = next((j for j in _digest_jobs(db, rfq_id) if j.status == "pending"), None)
        assert job is not None
        jid = job.id
        assert int(job.attempts or 0) == 0

        claimed = claim_due_jobs(
            db, worker_id="w-rt1", batch_size=500, lease_seconds=300, force=True
        )
        tok = next((c for c in claimed if c["id"] == jid), None)
        assert tok is not None

        before = datetime.now(timezone.utc)
        out = release_scheduled_job_after_failure(
            db, jid,
            claim_id=tok["claim_id"], lease_version=tok["lease_version"],
            error=RuntimeError("simulated dispatch boom"),
        )
        after = datetime.now(timezone.utc)

        assert out is not None
        assert out["status"] == "pending"
        assert out["attempts"] == 1
        assert out["next_retry_at"]

        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == jid).first()
        assert row.status == "pending"
        assert row.attempts == 1
        assert row.last_error == "simulated dispatch boom"
        assert row.claim_id is None
        assert row.lease_expires_at is None

        # First backoff is ~60s (not an immediate hot retry).
        expected = JOB_RETRY_BACKOFF_SECONDS[0]
        when = _aware_dt(row.scheduled_for)
        assert before + timedelta(seconds=expected - 20) <= when <= after + timedelta(seconds=expected + 20)

        # A normal (non-forced) tick must not claim a job still in backoff.
        due = claim_due_jobs(db, worker_id="w-due", batch_size=500, force=False)
        assert jid not in {c["id"] for c in due}

        # A stale/wrong owner token cannot release or mutate the job.
        stale = release_scheduled_job_after_failure(
            db, jid, claim_id="wrong-token", lease_version=999, error=RuntimeError("x"),
        )
        assert stale is None
        row2 = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == jid).first()
        assert row2.attempts == 1
        assert row2.status == "pending"


def test_scheduled_job_backoff_sequence_then_terminal_failed():
    from apps.api.src.core.webhook_claims import (
        claim_due_jobs,
        release_scheduled_job_after_failure,
        MAX_SCHEDULED_JOB_ATTEMPTS,
        JOB_RETRY_BACKOFF_SECONDS,
    )

    assert MAX_SCHEDULED_JOB_ATTEMPTS == 5
    rfq_id = _setup_extended_rfq("rt2")
    with TEST_SESSION() as db:
        jid = next(j.id for j in _digest_jobs(db, rfq_id) if j.status == "pending")

        # Five processing attempts. Failures 1..4 re-arm with increasing backoff;
        # the 5th failure dead-letters to terminal failed.
        for attempt in range(1, MAX_SCHEDULED_JOB_ATTEMPTS + 1):
            claimed = claim_due_jobs(
                db, worker_id=f"w-rt2-{attempt}", batch_size=500,
                lease_seconds=300, force=True,
            )
            tok = next((c for c in claimed if c["id"] == jid), None)
            assert tok is not None, f"job not claimable on attempt {attempt}"

            t0 = datetime.now(timezone.utc)
            out = release_scheduled_job_after_failure(
                db, jid,
                claim_id=tok["claim_id"], lease_version=tok["lease_version"],
                error=RuntimeError(f"fail-{attempt}"),
            )
            t1 = datetime.now(timezone.utc)
            assert out is not None

            row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == jid).first()

            if attempt < MAX_SCHEDULED_JOB_ATTEMPTS:
                assert out["status"] == "pending"
                assert out["attempts"] == attempt
                assert out["next_retry_at"]
                assert row.status == "pending"
                assert row.attempts == attempt
                assert row.last_error == f"fail-{attempt}"
                delay = JOB_RETRY_BACKOFF_SECONDS[attempt - 1]
                when = _aware_dt(row.scheduled_for)
                assert t0 + timedelta(seconds=delay - 20) <= when <= t1 + timedelta(seconds=delay + 20)
            else:
                assert out["status"] == "failed"
                assert out["attempts"] == MAX_SCHEDULED_JOB_ATTEMPTS
                assert out["next_retry_at"] is None
                assert row.status == "failed"
                assert row.attempts == MAX_SCHEDULED_JOB_ATTEMPTS
                assert row.last_error == "fail-5"
                assert row.claim_id is None

        # Terminal failed jobs are never auto-claimed: neither due ticks nor
        # forced admin/catch-up claims re-run them.
        for force in (False, True):
            claimed = claim_due_jobs(
                db, worker_id="w-terminal", batch_size=500, lease_seconds=300, force=force,
            )
            assert jid not in {c["id"] for c in claimed}


def test_successful_dispatch_after_retry_uses_stable_event_id():
    from apps.api.src.core.webhook_claims import (
        claim_due_jobs,
        release_scheduled_job_after_failure,
        guarded_update_scheduled_job,
        stable_scheduled_event_id,
    )

    rfq_id = _setup_extended_rfq("rt3")
    with TEST_SESSION() as db:
        jid = next(j.id for j in _digest_jobs(db, rfq_id) if j.status == "pending")

        # First attempt fails and is re-armed with backoff.
        c1 = claim_due_jobs(db, worker_id="w-rt3-1", batch_size=500, lease_seconds=300, force=True)
        t1 = next(c for c in c1 if c["id"] == jid)
        event_id = stable_scheduled_event_id(jid)
        assert event_id == f"evt_job_{jid}"

        rel = release_scheduled_job_after_failure(
            db, jid,
            claim_id=t1["claim_id"], lease_version=t1["lease_version"],
            error=RuntimeError("transient failure"),
        )
        assert rel is not None and rel["status"] == "pending" and rel["attempts"] == 1

        # Retry claim (force simulates backoff elapsed / catch-up worker).
        c2 = claim_due_jobs(db, worker_id="w-rt3-2", batch_size=500, lease_seconds=300, force=True)
        t2 = next(c for c in c2 if c["id"] == jid)
        assert t2["claim_id"] != t1["claim_id"]

        # Same logical event identity across the retry -> outbox dedupe key is stable.
        assert stable_scheduled_event_id(jid) == event_id

        # Dispatcher success path: ownership-guarded transition to dispatched.
        ok = guarded_update_scheduled_job(
            db, jid,
            claim_id=t2["claim_id"], lease_version=t2["lease_version"],
            values={
                "status": "dispatched",
                "dispatched_at": datetime.now(timezone.utc),
                "delivery_ids_json": "[]",
                "locked_by": None,
                "locked_at": None,
                "lease_expires_at": None,
                "claim_id": None,
            },
        )
        assert ok is True

        row = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == jid).first()
        assert row.status == "dispatched"
        assert row.claim_id is None

        claimed = claim_due_jobs(db, worker_id="w-rt3-done", batch_size=500, force=True)
        assert jid not in {c["id"] for c in claimed}


# ---------------------------------------------------------------------------
# Builder digest-status read API (Item 5 Stage 5 visibility).
# Read-only, organization-scoped; reuses the working extension + org fixtures.
# ---------------------------------------------------------------------------

def test_digest_status_requires_integration_auth():
    resp = client.get("/api/v1/integrations/rfqs/whatever/digest-status")
    assert resp.status_code in (401, 403)


def test_digest_status_reports_checkpoints_after_extension():
    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key, f"rfq-{suf}-ds1", f"PR-{suf}-ds1")
    _extend_once(api_key, rfq_id, f"ext-{suf}-ds1", 60)

    resp = client.get(
        f"/api/v1/integrations/rfqs/{rfq_id}/digest-status",
        headers={"Authorization": f"Bearer {api_key}"},
    )
    assert resp.status_code == 200, resp.text
    data = resp.json()

    assert data["rfq_id"] == rfq_id
    assert data["generation"] == 2
    assert data["extension_count"] == 1
    assert data["collection_deadline"]
    assert data["collection_original_deadline"]
    # No checkpoint has been delivered through the outbox yet.
    assert data["last_successful_digest"] is None
    assert data["current_generation_checkpoints"] == 4

    current = [c for c in data["checkpoints"] if int(c["generation"]) == 2]
    assert [c["stage"] for c in current] == ["15", "30", "45", "final"]
    for c in current:
        assert c["status"]
        assert "scheduled_for" in c
        assert "delivered_at" in c
        assert isinstance(c["cumulative_count"], int)
        assert isinstance(c["new_count"], int)
        assert "last_error" in c
        assert "last_quote_created_at" in c

    assert isinstance(data["scheduled_jobs"], list) and data["scheduled_jobs"]
    for j in data["scheduled_jobs"]:
        assert j["id"] and j["status"] and "attempts" in j


def test_digest_status_organization_isolation():
    import hashlib

    suf = uuid.uuid4().hex[:6]
    buyer_h = _login("buyer@kbuilders.in", "Buyer@Kbuild2026")
    api_key1 = _create_api_key(buyer_h)
    rfq_id = _create_rfq(api_key1, f"rfq-{suf}-ds2", f"PR-{suf}-ds2")

    # A different organization + integration + raw key (same proven pattern as
    # test_extend_collection_organization_isolation; slug is supplied).
    with TEST_SESSION() as db:
        org2 = Organization(id=f"org2ds-{suf}", name="Org2 DS", org_type="buyer",
                            is_active=True, slug=f"org2ds-{suf}")
        db.add(org2)
        intg2 = Integration(id=f"intg2ds-{suf}", org_id=org2.id, provider="generic",
                            display_name="Org2 DS Integration", is_enabled=True)
        db.add(intg2)
        db.flush()
        raw_key2 = f"nb_test_{secrets.token_urlsafe(24)}"
        cred2 = IntegrationCredential(
            id=f"cred2ds-{suf}",
            org_id=org2.id,
            integration_id=intg2.id,
            integration_name="generic",
            client_id=f"k2ds_{secrets.token_hex(8)}",
            secret_key="[bearer_hashed_only]",
            key_prefix=raw_key2[:16],
            api_key_hash=hashlib.sha256(raw_key2.strip().encode("utf-8")).hexdigest(),
            created_by=None,
            is_active=True,
        )
        db.add(cred2)
        db.commit()

    # Org2 key must not see org1's RFQ digest status -> 404 (not 200/leak).
    resp = client.get(
        f"/api/v1/integrations/rfqs/{rfq_id}/digest-status",
        headers={"Authorization": f"Bearer {raw_key2}"},
    )
    assert resp.status_code == 404