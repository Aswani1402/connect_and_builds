"""Atomic idempotent RFQ collection extension (request-key).

Revision ID: 0032_collection_extension_idempotency
Revises: 0031_extension_outcome
Create Date: 2026-12-19 21:30:00.000000

Adds ``nanjil_extend_collection_v2(jsonb)`` which wraps the collection-window
extension business rules established by ``0030_collection_extension`` with a
durable, request-key idempotency guard backed by ``rfq_collection_extensions``
(created by 0031).

Why a new function instead of editing 0030
------------------------------------------
0030 is already applied and must remain immutable. v2 keeps 0030's rules
(ownership, lifecycle, original-deadline preservation, extension-from-now when
elapsed, count/generation increment, supersede only non-delivered old-gen
checkpoints, cancel only pending scheduled jobs, RFQ audit row) and adds the
atomic idempotency contract required for retry-safe API use.

Guarantees
----------
* Same (org, RFQ, request_key) replay  -> returns the original stored result;
  no second extension, no second history row, no counter/generation drift.
* request_key reused for a different RFQ or org -> rejected (no cross-org leak).
* Concurrent same-key requests -> exactly one extension (transaction-scoped
  advisory lock on the request key + UNIQUE(request_key) defense in depth).
* Different request keys -> separate valid extensions (serialized per RFQ by the
  existing FOR UPDATE row lock, so count/generation stay correct).
* RFQ update + extension history row + audit row commit atomically.
* Failed/invalid requests leave no partial extension history row.

Additive and idempotent. PostgreSQL only (the function uses plpgsql/ advisory
locks / gen_random_uuid); SQLite incremental tests skip function creation but
still apply the revision stamp only through normal Alembic flow.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0032_extend_idempotency"
down_revision: Union[str, None] = "0031_extension_outcome"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

EXTEND_V2_FUNCTION_SQL = r"""
CREATE OR REPLACE FUNCTION nanjil_extend_collection_v2(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_org text := btrim(p->>'org_id');
  v_rfq_ref text := btrim(p->>'rfq_id');
  v_req_key text := btrim(p->>'request_key');
  v_ext integer;
  v_rfq record;
  v_existing record;
  v_orig timestamptz;
  v_base timestamptz;
  v_new_deadline timestamptz;
  v_prev_deadline timestamptz;
  v_new_gen integer;
  v_count integer;
  v_audit_id text;
  v_history_id text;
  v_now timestamptz := now();
BEGIN
  IF v_org IS NULL OR v_org = '' OR v_rfq_ref IS NULL OR v_rfq_ref = '' THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF v_req_key IS NULL OR v_req_key = '' THEN
    RAISE EXCEPTION 'request_key is required';
  END IF;

  -- Serialize same-key requests transactionally so only one can perform the
  -- extension. The UNIQUE(request_key) constraint on rfq_collection_extensions
  -- remains the hard backstop.
  PERFORM pg_advisory_xact_lock(hashtext('nanjil_extend_collection:' || v_req_key));

  -- Resolve and lock the target RFQ inside this org. Lock first so concurrent
  -- *different-key* extensions on the same RFQ serialize on the row and cannot
  -- lose count/generation (READ COMMITTED re-reads after lock wait).
  SELECT r.* INTO v_rfq
  FROM rfqs r
  WHERE r.org_id = v_org
    AND (r.id = v_rfq_ref OR r.rfq_number = v_rfq_ref)
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Do not reveal whether an RFQ exists in another organisation.
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- Idempotency replay / conflict detection (atomic w.r.t. the advisory lock).
  SELECT * INTO v_existing
  FROM rfq_collection_extensions
  WHERE request_key = v_req_key
  FOR UPDATE;

  IF FOUND THEN
    IF v_existing.org_id = v_org AND v_existing.rfq_id = v_rfq.id THEN
      -- Same key, same org+RFQ: return the ORIGINAL persisted result.
      RETURN jsonb_build_object(
        'outcome', 'extended',
        'replay', true,
        'request_key', v_req_key,
        'rfq_id', v_rfq.id,
        'rfq_number', v_rfq.rfq_number,
        'status', v_rfq.status,
        'previous_deadline', v_existing.previous_deadline,
        'collection_deadline', v_existing.new_deadline,
        'collection_original_deadline', COALESCE(v_rfq.collection_original_deadline, v_existing.previous_deadline),
        'collection_extended_count', COALESCE(v_rfq.collection_extended_count, 0),
        'generation', v_existing.generation
      );
    END IF;
    -- Key was already used for a different RFQ/org. Do not leak details.
    RETURN jsonb_build_object('outcome', 'request_key_conflict');
  END IF;

  -- ---- 0030 business rules (preserved) ----
  IF lower(coalesce(v_rfq.status, '')) IN ('awarded', 'cancelled', 'closed') THEN
    RETURN jsonb_build_object(
      'outcome', 'invalid_status',
      'status', v_rfq.status,
      'rfq_id', v_rfq.id,
      'rfq_number', v_rfq.rfq_number
    );
  END IF;

  BEGIN
    v_ext := (p->>'extension_minutes')::integer;
  EXCEPTION WHEN others THEN
    RAISE EXCEPTION 'extension_minutes must be an integer between 1 and 1440';
  END;

  IF v_ext IS NULL OR v_ext < 1 OR v_ext > 1440 THEN
    RAISE EXCEPTION 'extension_minutes must be between 1 and 1440';
  END IF;

  v_prev_deadline := COALESCE(
    v_rfq.collection_deadline,
    (v_rfq.submission_deadline::timestamp AT TIME ZONE 'UTC'),
    v_now
  );
  -- Snapshot the original deadline once; never overwrite it on later extensions.
  v_orig := COALESCE(
    v_rfq.collection_original_deadline,
    v_rfq.collection_deadline,
    (v_rfq.submission_deadline::timestamp AT TIME ZONE 'UTC'),
    v_now
  );

  -- Extend from the current deadline; if the window already elapsed, reopen
  -- relative to now() so a late extension yields a future deadline.
  v_base := COALESCE(
    v_rfq.collection_deadline,
    (v_rfq.submission_deadline::timestamp AT TIME ZONE 'UTC'),
    v_now
  );
  IF v_base < v_now THEN
    v_base := v_now;
  END IF;
  v_new_deadline := v_base + (v_ext * interval '1 minute');

  UPDATE rfqs
  SET collection_original_deadline = v_orig,
      collection_deadline = v_new_deadline,
      collection_extended_count = COALESCE(collection_extended_count, 0) + 1,
      collection_generation = COALESCE(collection_generation, 1) + 1,
      updated_at = v_now
  WHERE id = v_rfq.id
  RETURNING collection_generation, collection_extended_count
    INTO v_new_gen, v_count;

  -- Persist idempotency/history atomically with the RFQ mutation.
  v_history_id := COALESCE(NULLIF(btrim(p->>'history_id'), ''), 'rfx_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 24));
  INSERT INTO rfq_collection_extensions
    (id, rfq_id, org_id, request_key, generation, previous_deadline, new_deadline, created_at)
  VALUES
    (v_history_id, v_rfq.id, v_org, v_req_key, v_new_gen, v_prev_deadline, v_new_deadline, v_now);

  -- Supersede only unfinished old-generation digest work. Delivered rows are
  -- intentionally excluded so quotation/digest history is preserved.
  UPDATE rfq_digest_checkpoints
  SET status = 'superseded',
      updated_at = v_now
  WHERE rfq_id = v_rfq.id
    AND generation < v_new_gen
    AND status IN ('scheduled', 'claimed', 'processing', 'failed');

  -- Cancel not-yet-claimed scheduled jobs for the old window; dispatched and
  -- delivered jobs are left as historical records.
  UPDATE webhook_scheduled_jobs
  SET status = 'cancelled',
      updated_at = v_now
  WHERE rfq_id = v_rfq.id
    AND status = 'pending';

  v_audit_id := NULLIF(btrim(p->>'audit_id'), '');
  IF v_audit_id IS NULL THEN
    v_audit_id := 'aud_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 24);
  END IF;

  INSERT INTO audit_logs
    (id, org_id, user_id, action, entity_type, entity_id, details, ip_address, created_at)
  VALUES
    (v_audit_id, v_org, NULLIF(btrim(p->>'actor_user_id'), ''),
     'RFQ_COLLECTION_EXTENDED', 'rfq', v_rfq.id,
     jsonb_build_object(
       'rfq_number', v_rfq.rfq_number,
       'extension_minutes', v_ext,
       'request_key', v_req_key,
       'previous_deadline', v_prev_deadline,
       'collection_deadline', v_new_deadline,
       'collection_original_deadline', v_orig,
       'generation', v_new_gen,
       'collection_extended_count', v_count
     )::text,
     'server', v_now);

  RETURN jsonb_build_object(
    'outcome', 'extended',
    'replay', false,
    'request_key', v_req_key,
    'rfq_id', v_rfq.id,
    'rfq_number', v_rfq.rfq_number,
    'status', v_rfq.status,
    'previous_deadline', v_prev_deadline,
    'collection_deadline', v_new_deadline,
    'collection_original_deadline', v_orig,
    'collection_extended_count', v_count,
    'generation', v_new_gen
  );
END;
$$;
"""

DROP_V2_FUNCTION_SQL = "DROP FUNCTION IF EXISTS nanjil_extend_collection_v2(jsonb);"


def upgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute(EXTEND_V2_FUNCTION_SQL)


def downgrade() -> None:
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        op.execute(DROP_V2_FUNCTION_SQL)
