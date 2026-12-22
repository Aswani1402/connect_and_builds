"""Atomic cross-worker claiming, lease recovery and stale-worker guards for the
outbound webhook delivery queue (TASK 28H-A).

PostgreSQL (production + disposable PG verification) uses ``FOR UPDATE SKIP LOCKED``
so concurrent workers never block on or claim the same active row. SQLite/TestClient
uses a portable atomic compare-and-set (conditional UPDATE + rowcount) fallback; the
SQLite path is NOT evidence of PostgreSQL multi-worker locking.

Delivery is at-least-once, never exactly-once; receivers must deduplicate on the
``X-Nanjil-Event-Id`` header / stable event id.
"""
from __future__ import annotations

import secrets
from datetime import datetime, timedelta, timezone
from typing import Any, Dict, List, Optional

from sqlalchemy import and_, or_

from packages.db.models import WebhookDelivery
from packages.db.models.integrations import WebhookScheduledJob

# Delivery statuses that may be selected for (re)delivery. "processing" is only
# re-eligible once its lease has expired (crash / stale worker recovery).
_RETRYABLE_STATUSES = ("pending", "retrying")
_TERMINAL_STATUSES = ("delivered", "failed", "cancelled")


def _utcnow() -> datetime:
    return datetime.now(timezone.utc)


def stable_scheduled_event_id(scheduled_job_id: str) -> str:
    """Deterministic event identity for scheduled comparison re-dispatch.

    Inline one-off events keep a random ``evt_<hex>`` id at the call site; scheduled
    jobs reuse ``evt_job_<job_id>`` so crash/retry re-drive does not mint unrelated
    delivery identities.
    """
    return f"evt_job_{scheduled_job_id}"


def _delivery_claim_filter(now: datetime):
    lease_free = or_(
        WebhookDelivery.lease_expires_at.is_(None),
        WebhookDelivery.lease_expires_at < now,
    )
    return or_(
        and_(WebhookDelivery.status.in_(_RETRYABLE_STATUSES), lease_free),
        and_(
            WebhookDelivery.status == "processing",
            WebhookDelivery.lease_expires_at < now,
        ),
    )


def claim_deliveries(
    db,
    *,
    worker_id: str,
    batch: int = 10,
    lease_seconds: int = 120,
    now: Optional[datetime] = None,
) -> List[Dict[str, Any]]:
    """Atomically claim due deliveries for ``worker_id`` under a short DB transaction.

    The claim is committed before any outbound HTTP is performed. Returns claim tokens
    (id / claim_id / lease_version) the worker must present when finishing.
    """
    now = now or _utcnow()
    lease_expires = now + timedelta(seconds=lease_seconds)
    claim_id = secrets.token_hex(16)
    is_postgres = db.bind.dialect.name == "postgresql"

    query = (
        db.query(WebhookDelivery)
        .filter(_delivery_claim_filter(now))
        .order_by(WebhookDelivery.created_at.asc())
    )
    if is_postgres:
        query = query.with_for_update(skip_locked=True)
    candidates = query.limit(batch).all()

    claimed: List[Dict[str, Any]] = []

    if is_postgres:
        # Rows are locked FOR UPDATE until commit; SKIP LOCKED makes concurrent workers
        # take disjoint queues. Short transaction: no HTTP while locks are held.
        for row in candidates:
            row.status = "processing"
            row.claim_id = claim_id
            row.locked_by = worker_id
            row.locked_at = now
            row.lease_expires_at = lease_expires
            row.lease_version = (row.lease_version or 0) + 1
            claimed.append({"id": row.id, "claim_id": claim_id, "lease_version": row.lease_version})
        db.commit()
        return claimed

    # Portable atomic compare-and-set for SQLite / single-process TestClient.
    for cand in candidates:
        updated = (
            db.query(WebhookDelivery)
            .filter(
                WebhookDelivery.id == cand.id,
                WebhookDelivery.status.in_(_RETRYABLE_STATUSES + ("processing",)),
                or_(
                    WebhookDelivery.lease_expires_at.is_(None),
                    WebhookDelivery.lease_expires_at < now,
                ),
            )
            .update(
                {
                    "status": "processing",
                    "claim_id": claim_id,
                    "locked_by": worker_id,
                    "locked_at": now,
                    "lease_expires_at": lease_expires,
                    "lease_version": WebhookDelivery.lease_version + 1,
                },
                synchronize_session=False,
            )
        )
        if updated == 1:
            db.commit()
            fresh = db.query(WebhookDelivery).filter(WebhookDelivery.id == cand.id).first()
            claimed.append({
                "id": cand.id,
                "claim_id": claim_id,
                "lease_version": fresh.lease_version if fresh else None,
            })
        else:
            # Lost the row to another worker / no longer eligible; rollback savepoint.
            db.rollback()
    return claimed


def claim_delivery_by_id(
    db,
    delivery_id: str,
    *,
    worker_id: str,
    lease_seconds: int = 120,
    now: Optional[datetime] = None,
) -> Optional[Dict[str, Any]]:
    """Atomically claim exactly ONE delivery by id (inline emit / manual retry).

    Unlike :func:`claim_deliveries` (a due-queue batch), this locks only the requested
    row and never sweeps unrelated deliveries.

    Claimable: ``pending`` / ``retrying`` / ``failed`` (manual user retry of a terminal
    failure is an explicit override) with no active lease, OR an expired ``processing``
    lease (crash/stale recovery). Rejected (returns ``None``): unknown id, ``delivered``,
    ``cancelled``, or a row with an unexpired active lease.

    Returns the granted token ``{id, claim_id, lease_version, ...}`` or ``None``.
    The claim transaction is committed before any outbound HTTP is attempted.
    """
    now = now or _utcnow()
    lease_expires = now + timedelta(seconds=lease_seconds)
    new_claim_id = secrets.token_hex(16)
    is_postgres = db.bind.dialect.name == "postgresql"

    # status allowed at all; and the lease predicate: a free/null lease, or an expired
    # processing lease. An unexpired lease (active worker) makes the row non-claimable.
    status_allowed = WebhookDelivery.status.in_(
        ["pending", "retrying", "processing", "failed"]
    )
    lease_free = or_(
        WebhookDelivery.lease_expires_at.is_(None),
        WebhookDelivery.lease_expires_at < now,
    )
    claimable = and_(
        WebhookDelivery.id == delivery_id,
        status_allowed,
        or_(
            and_(
                WebhookDelivery.status.in_(["pending", "retrying", "failed"]),
                lease_free,
            ),
            and_(
                WebhookDelivery.status == "processing",
                WebhookDelivery.lease_expires_at < now,
            ),
        ),
    )

    query = db.query(WebhookDelivery).filter(claimable)
    if is_postgres:
        # SKIP LOCKED: a concurrent active claim on this row makes the locker skip it,
        # so the loser gets None instead of blocking on the winner's short tx.
        query = query.with_for_update(skip_locked=True)
    row = query.first()

    if row is None:
        if not is_postgres:
            db.rollback()
        return None

    if is_postgres:
        row.status = "processing"
        row.claim_id = new_claim_id
        row.locked_by = worker_id
        row.locked_at = now
        row.lease_expires_at = lease_expires
        row.lease_version = (row.lease_version or 0) + 1
        db.commit()
        return {
            "id": row.id,
            "claim_id": new_claim_id,
            "lease_version": row.lease_version,
            "worker_id": worker_id,
            "lease_expires_at": lease_expires.isoformat(),
        }

    # Portable SQLite / TestClient atomic compare-and-set fallback.
    updated = (
        db.query(WebhookDelivery)
        .filter(
            WebhookDelivery.id == delivery_id,
            WebhookDelivery.status.in_(["pending", "retrying", "processing", "failed"]),
            or_(
                WebhookDelivery.lease_expires_at.is_(None),
                WebhookDelivery.lease_expires_at < now,
            ),
        )
        .update(
            {
                "status": "processing",
                "claim_id": new_claim_id,
                "locked_by": worker_id,
                "locked_at": now,
                "lease_expires_at": lease_expires,
                "lease_version": WebhookDelivery.lease_version + 1,
            },
            synchronize_session=False,
        )
    )
    if updated != 1:
        db.rollback()
        return None
    db.commit()
    fresh = db.query(WebhookDelivery).filter(WebhookDelivery.id == delivery_id).first()
    return {
        "id": delivery_id,
        "claim_id": new_claim_id,
        "lease_version": fresh.lease_version if fresh else None,
        "worker_id": worker_id,
        "lease_expires_at": lease_expires.isoformat(),
    }


def claim_manual_retry(
    db,
    delivery_id: str,
    *,
    worker_id: str,
    lease_seconds: int = 120,
    now: Optional[datetime] = None,
) -> Optional[Dict[str, Any]]:
    """Explicit user-initiated manual-retry claim (TASK 28H-A).

    Unlike the automatic due-queue selector (:func:`claim_deliveries`, which only
    takes ``pending``/``retrying`` and never terminal ``failed``), a user manually
    retrying a previously failed delivery IS allowed to re-drive ``failed`` rows.

    Allowed: ``failed``, ``retrying``, eligible ``pending``, and an expired
    ``processing`` lease (crash recovery). Rejected (returns ``None``): unknown id,
    ``delivered``, ``cancelled``, or a row with an unexpired active lease (an inline
    or scheduled/worker delivery currently owns it). The organization-scoped
    authorization and endpoint validation remain enforced by the API caller; this
    primitive only performs the atomic ownership/lease operation.

    The claim transaction is committed before any outbound HTTP. Returns the granted
    token, or ``None`` when not manually retryable / lost to a concurrent worker.
    """
    now = now or _utcnow()
    lease_expires = now + timedelta(seconds=lease_seconds)
    new_claim_id = secrets.token_hex(16)
    is_postgres = db.bind.dialect.name == "postgresql"

    # Manual retry explicitly includes terminal `failed`; delivered/cancelled are
    # never re-driven. An unexpired lease means an active automatic/inline worker.
    status_allowed = WebhookDelivery.status.in_(
        ["failed", "retrying", "pending", "processing"]
    )
    lease_free = or_(
        WebhookDelivery.lease_expires_at.is_(None),
        WebhookDelivery.lease_expires_at < now,
    )
    claimable = and_(
        WebhookDelivery.id == delivery_id,
        status_allowed,
        or_(
            and_(
                WebhookDelivery.status.in_(["failed", "retrying", "pending"]),
                lease_free,
            ),
            and_(
                WebhookDelivery.status == "processing",
                WebhookDelivery.lease_expires_at < now,
            ),
        ),
    )

    query = db.query(WebhookDelivery).filter(claimable)
    if is_postgres:
        # Concurrent manual retry / inline / scheduled worker: SKIP LOCKED makes the
        # loser miss the row instead of blocking on the winner's short claim tx.
        query = query.with_for_update(skip_locked=True)
    row = query.first()

    if row is None:
        if not is_postgres:
            db.rollback()
        return None

    if is_postgres:
        row.status = "processing"
        row.claim_id = new_claim_id
        row.locked_by = worker_id
        row.locked_at = now
        row.lease_expires_at = lease_expires
        row.lease_version = (row.lease_version or 0) + 1
        db.commit()
        return {
            "id": row.id,
            "claim_id": new_claim_id,
            "lease_version": row.lease_version,
            "worker_id": worker_id,
            "lease_expires_at": lease_expires.isoformat(),
            "manual_retry": True,
        }

    # Portable SQLite / TestClient atomic compare-and-set fallback.
    updated = (
        db.query(WebhookDelivery)
        .filter(
            WebhookDelivery.id == delivery_id,
            WebhookDelivery.status.in_(["failed", "retrying", "pending", "processing"]),
            or_(
                WebhookDelivery.lease_expires_at.is_(None),
                WebhookDelivery.lease_expires_at < now,
            ),
        )
        .update(
            {
                "status": "processing",
                "claim_id": new_claim_id,
                "locked_by": worker_id,
                "locked_at": now,
                "lease_expires_at": lease_expires,
                "lease_version": WebhookDelivery.lease_version + 1,
            },
            synchronize_session=False,
        )
    )
    if updated != 1:
        db.rollback()
        return None
    db.commit()
    fresh = db.query(WebhookDelivery).filter(WebhookDelivery.id == delivery_id).first()
    return {
        "id": delivery_id,
        "claim_id": new_claim_id,
        "lease_version": fresh.lease_version if fresh else None,
        "worker_id": worker_id,
        "lease_expires_at": lease_expires.isoformat(),
        "manual_retry": True,
    }


def guarded_update_delivery(
    db,
    delivery_id: str,
    claim_id: str,
    lease_version: int,
    values: Dict[str, Any],
) -> bool:
    """Apply a delivery result only if the caller still owns the active lease.

    Returns True when the current owner/version matched and the row was updated;
    False when the lease expired and another worker took over (stale completion must
    NOT overwrite the newer worker's state).
    """
    result = (
        db.query(WebhookDelivery)
        .filter(
            WebhookDelivery.id == delivery_id,
            WebhookDelivery.claim_id == claim_id,
            WebhookDelivery.lease_version == lease_version,
        )
        .update(values, synchronize_session=False)
    )
    db.commit()
    return result == 1


# ---------------------------------------------------------------------------
# Scheduled comparison-job queue (webhook_scheduled_jobs)
# pending -> processing -> dispatched ; cancelled is terminal.
# Mirrors the delivery claim/lease protocol so cron workers and overlapping
# dispatchers cannot own or finish the same job, and crashed claims recover.
# ---------------------------------------------------------------------------

_JOB_RETRYABLE_STATUSES = ("pending",)
# Terminal for AUTOMATIC claiming: dispatched/cancelled are never re-run, and
# failed is the dead-letter state after bounded retry exhaustion. An explicit
# admin/manual retry is a separate, deliberate workflow (none exists for jobs yet).
_JOB_TERMINAL_STATUSES = ("dispatched", "cancelled", "failed")

# Bounded retries for scheduled comparison jobs: five total processing attempts
# (initial + up to four automatic retries). Backoff stays under the 15-minute
# digest cadence so a recovered checkpoint still delivers within its window,
# while avoiding a hot retry loop. Delays apply before automatic retries 1..4.
MAX_SCHEDULED_JOB_ATTEMPTS = 5
JOB_RETRY_BACKOFF_SECONDS = (60, 180, 300, 600)  # 1m, 3m, 5m, 10m


def _job_due_filter(now: datetime):
    lease_free = or_(
        WebhookScheduledJob.lease_expires_at.is_(None),
        WebhookScheduledJob.lease_expires_at < now,
    )
    return or_(
        and_(
            WebhookScheduledJob.status.in_(_JOB_RETRYABLE_STATUSES),
            WebhookScheduledJob.scheduled_for <= now,
            lease_free,
        ),
        and_(
            WebhookScheduledJob.status == "processing",
            WebhookScheduledJob.lease_expires_at < now,
        ),
    )


def claim_due_jobs(
    db,
    *,
    worker_id: str,
    batch_size: int = 10,
    lease_seconds: int = 120,
    now: Optional[datetime] = None,
    org_id: Optional[str] = None,
    force: bool = False,
) -> List[Dict[str, Any]]:
    """Atomically claim due scheduled jobs (or recover expired processing leases).

    PG uses ``FOR UPDATE SKIP LOCKED`` so concurrent cron/dispatch workers take
    disjoint jobs and never block on a held row. SQLite/TestClient uses a portable
    compare-and-set fallback. The claim is committed before any event dispatch/HTTP.
    """
    now = now or _utcnow()
    lease_expires = now + timedelta(seconds=lease_seconds)
    claim_id = secrets.token_hex(16)
    is_postgres = db.bind.dialect.name == "postgresql"

    def _eligible_filter(current_now: datetime):
        lease_free = or_(
            WebhookScheduledJob.lease_expires_at.is_(None),
            WebhookScheduledJob.lease_expires_at < current_now,
        )
        pending_due = [WebhookScheduledJob.status.in_(_JOB_RETRYABLE_STATUSES), lease_free]
        if not force:
            pending_due.append(WebhookScheduledJob.scheduled_for <= current_now)
        return or_(
            and_(*pending_due),
            and_(
                WebhookScheduledJob.status == "processing",
                WebhookScheduledJob.lease_expires_at < current_now,
            ),
        )

    query = (
        db.query(WebhookScheduledJob)
        .filter(_eligible_filter(now))
        .order_by(WebhookScheduledJob.scheduled_for.asc())
    )
    if org_id:
        query = query.filter(WebhookScheduledJob.org_id == org_id)
    if is_postgres:
        query = query.with_for_update(skip_locked=True)
    candidates = query.limit(batch_size).all()

    claimed: List[Dict[str, Any]] = []
    if is_postgres:
        for job in candidates:
            job.status = "processing"
            job.claim_id = claim_id
            job.locked_by = worker_id
            job.locked_at = now
            job.lease_expires_at = lease_expires
            job.lease_version = (job.lease_version or 0) + 1
            claimed.append({
                "id": job.id, "claim_id": claim_id, "lease_version": job.lease_version,
                "rfq_id": job.rfq_id, "org_id": job.org_id, "integration_id": job.integration_id,
                "event_type": job.event_type, "scheduled_for": job.scheduled_for.isoformat() if job.scheduled_for else None,
            })
        db.commit()
        return claimed

    for cand in candidates:
        updated = (
            db.query(WebhookScheduledJob)
            .filter(
                WebhookScheduledJob.id == cand.id,
                WebhookScheduledJob.status.in_(["pending", "processing"]),
                or_(
                    WebhookScheduledJob.lease_expires_at.is_(None),
                    WebhookScheduledJob.lease_expires_at < now,
                ),
            )
            .update({
                "status": "processing",
                "claim_id": claim_id,
                "locked_by": worker_id,
                "locked_at": now,
                "lease_expires_at": lease_expires,
                "lease_version": WebhookScheduledJob.lease_version + 1,
            }, synchronize_session=False)
        )
        if updated == 1:
            db.commit()
            fresh = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == cand.id).first()
            claimed.append({
                "id": cand.id, "claim_id": claim_id,
                "lease_version": fresh.lease_version if fresh else None,
                "rfq_id": cand.rfq_id, "org_id": cand.org_id, "integration_id": cand.integration_id,
                "event_type": cand.event_type,
                "scheduled_for": cand.scheduled_for.isoformat() if cand.scheduled_for else None,
            })
        else:
            db.rollback()
    return claimed


def guarded_update_scheduled_job(
    db,
    job_id: str,
    *,
    claim_id: str,
    lease_version: int,
    values: Dict[str, Any],
) -> bool:
    """Apply a job state transition only if the caller owns the active lease.

    Returns True when the current claim_id/lease_version matched and the row updated;
    False when the lease expired and another worker recovered the job (stale worker
    must not overwrite the newer owner's dispatched/processing state).
    """
    result = (
        db.query(WebhookScheduledJob)
        .filter(
            WebhookScheduledJob.id == job_id,
            WebhookScheduledJob.claim_id == claim_id,
            WebhookScheduledJob.lease_version == lease_version,
        )
        .update(values, synchronize_session=False)
    )
    db.commit()
    return result == 1


def release_scheduled_job_after_failure(
    db,
    job_id: str,
    *,
    claim_id: str,
    lease_version: int,
    error: Optional[BaseException] = None,
    now: Optional[datetime] = None,
) -> Optional[Dict[str, Any]]:
    """Ownership-guarded failure transition for a claimed scheduled job.

    Called by the dispatcher when job processing raises. It releases the lease
    and either re-arms the job as ``pending`` with a backoff-pushed
    ``scheduled_for``, or dead-letters it to terminal ``failed`` once
    ``MAX_SCHEDULED_JOB_ATTEMPTS`` is reached.

    The terminal write is a conditional UPDATE on
    ``(id, claim_id, lease_version)`` via :func:`guarded_update_scheduled_job`, so a
    stale worker whose lease expired and was recovered by another worker can never
    overwrite the newer owner's state.

    Returns a status dict on a successful owner transition, or ``None`` when the
    caller is stale/the job is gone (row left untouched).
    """
    now = now or _utcnow()
    try:
        job = db.query(WebhookScheduledJob).filter(WebhookScheduledJob.id == job_id).first()
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
        return None

    if (
        job is None
        or job.claim_id != claim_id
        or int(job.lease_version or 0) != int(lease_version or 0)
    ):
        # Stale owner (lease expired and another worker recovered it) or row gone.
        try:
            db.rollback()
        except Exception:
            pass
        return None

    new_attempts = int(job.attempts or 0) + 1
    err_text = (str(error) if error is not None else "scheduled job dispatch failed")[:500]

    lease_clear = {
        "dispatched_at": None,
        "locked_by": None,
        "locked_at": None,
        "lease_expires_at": None,
        "claim_id": None,
        "attempts": new_attempts,
        "last_error": err_text,
    }

    if new_attempts >= MAX_SCHEDULED_JOB_ATTEMPTS:
        values = {**lease_clear, "status": "failed"}
        next_retry_at = None
        outcome_status = "failed"
    else:
        delay_idx = min(new_attempts - 1, len(JOB_RETRY_BACKOFF_SECONDS) - 1)
        delay_seconds = JOB_RETRY_BACKOFF_SECONDS[delay_idx]
        next_retry_at = now + timedelta(seconds=delay_seconds)
        values = {
            **lease_clear,
            "status": "pending",
            "scheduled_for": next_retry_at,
        }
        outcome_status = "pending"

    updated = guarded_update_scheduled_job(
        db,
        job_id,
        claim_id=claim_id,
        lease_version=lease_version,
        values=values,
    )
    if not updated:
        # Lost ownership between the read and the conditional write; do not mutate.
        return None

    return {
        "job_id": job_id,
        "attempts": new_attempts,
        "status": outcome_status,
        "next_retry_at": next_retry_at.isoformat() if next_retry_at else None,
    }
