"""Builder collection-window extension operation and RFQ generation.

Revision ID: 0030_collection_extension
Revises: 0029_quotation_digests
Create Date: 2026-12-19 20:00:00.000000

Adds the durable database operation ``nanjil_extend_collection(jsonb)`` used by
the authenticated builder integration API to extend an RFQ quotation collection
window, and an ``rfqs.collection_generation`` counter so concurrent extensions
are serialised and old-generation digest checkpoints / pending scheduled jobs
can be superseded without deleting delivered history.

Scope (Part A1, Objective B database layer only):
- Enforces builder org ownership and RFQ lifecycle inside the database.
- Preserves the original collection deadline on first extension.
- Bumps deadline, extension count and generation under a row lock.
- Supersedes only non-delivered old-generation checkpoints and pending jobs.
- Writes an audit row and returns the persisted result as jsonb.

It does NOT create new-generation digest checkpoints (that belongs with the
atomic checkpoint-scheduling runtime), and it does not emit webhooks; the
application layer emits ``rfq.collection_extended`` only after commit.

Additive and idempotent like 0024/0026/0029. The PL/pgSQL function is PostgreSQL
only; on other dialects (the isolated SQLite migration test) the column change
still applies and the function creation is skipped.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0030_collection_extension"
down_revision: Union[str, None] = "0029_quotation_digests"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

RFQ_TABLE = "rfqs"
GENERATION_COLUMN = "collection_generation"

EXTEND_FUNCTION_SQL = r"""
CREATE OR REPLACE FUNCTION nanjil_extend_collection(p jsonb)
RETURNS jsonb
LANGUAGE plpgsql
AS $$
DECLARE
  v_org text := p->>'org_id';
  v_rfq_ref text := p->>'rfq_id';
  v_ext integer;
  v_rfq record;
  v_orig timestamptz;
  v_base timestamptz;
  v_new_deadline timestamptz;
  v_new_gen integer;
  v_count integer;
  v_audit_id text;
BEGIN
  IF v_org IS NULL OR v_rfq_ref IS NULL OR v_org = '' OR v_rfq_ref = '' THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- Serialise concurrent extensions for the same RFQ. READ COMMITTED re-reads
  -- the updated row version after the lock wait, so count/generation cannot be
  -- lost by two simultaneous requests.
  SELECT r.* INTO v_rfq
  FROM rfqs r
  WHERE r.org_id = v_org
    AND (r.id = v_rfq_ref OR r.rfq_number = v_rfq_ref)
  FOR UPDATE;

  IF NOT FOUND THEN
    -- Do not reveal whether an RFQ exists in another organisation.
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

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

  -- Snapshot the original deadline once; never overwrite it on later extensions.
  v_orig := COALESCE(
    v_rfq.collection_original_deadline,
    v_rfq.collection_deadline,
    (v_rfq.submission_deadline::timestamp AT TIME ZONE 'UTC'),
    now()
  );

  -- Extend from the current deadline; if the window already elapsed, reopen
  -- relative to now() so a late extension yields a future deadline.
  v_base := COALESCE(
    v_rfq.collection_deadline,
    (v_rfq.submission_deadline::timestamp AT TIME ZONE 'UTC'),
    now()
  );
  IF v_base < now() THEN
    v_base := now();
  END IF;
  v_new_deadline := v_base + (v_ext * interval '1 minute');

  UPDATE rfqs
  SET collection_original_deadline = v_orig,
      collection_deadline = v_new_deadline,
      collection_extended_count = COALESCE(collection_extended_count, 0) + 1,
      collection_generation = COALESCE(collection_generation, 1) + 1,
      updated_at = now()
  WHERE id = v_rfq.id
  RETURNING collection_generation, collection_extended_count
    INTO v_new_gen, v_count;

  -- Supersede only unfinished old-generation digest work. Delivered rows are
  -- intentionally excluded so quotation/digest history is preserved.
  UPDATE rfq_digest_checkpoints
  SET status = 'superseded',
      updated_at = now()
  WHERE rfq_id = v_rfq.id
    AND generation < v_new_gen
    AND status IN ('scheduled', 'claimed', 'processing', 'failed');

  -- Cancel not-yet-claimed scheduled jobs for the old window; dispatched and
  -- delivered jobs are left as historical records.
  UPDATE webhook_scheduled_jobs
  SET status = 'cancelled',
      updated_at = now()
  WHERE rfq_id = v_rfq.id
    AND status = 'pending';

  v_audit_id := NULLIF(p->>'audit_id', '');
  IF v_audit_id IS NULL THEN
    v_audit_id := 'aud_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 24);
  END IF;

  INSERT INTO audit_logs
    (id, org_id, user_id, action, entity_type, entity_id, details, ip_address, created_at)
  VALUES
    (v_audit_id, v_org, NULLIF(p->>'actor_user_id', ''),
     'RFQ_COLLECTION_EXTENDED', 'rfq', v_rfq.id,
     jsonb_build_object(
       'rfq_number', v_rfq.rfq_number,
       'extension_minutes', v_ext,
       'collection_deadline', v_new_deadline,
       'collection_original_deadline', v_orig,
       'generation', v_new_gen,
       'collection_extended_count', v_count
     )::text,
     'server', now());

  RETURN jsonb_build_object(
    'outcome', 'extended',
    'rfq_id', v_rfq.id,
    'rfq_number', v_rfq.rfq_number,
    'status', v_rfq.status,
    'collection_deadline', v_new_deadline,
    'collection_original_deadline', v_orig,
    'collection_extended_count', v_count,
    'generation', v_new_gen
  );
END;
$$;
"""

DROP_FUNCTION_SQL = "DROP FUNCTION IF EXISTS nanjil_extend_collection(jsonb);"


def _columns(insp, table: str) -> set:
    if table not in set(insp.get_table_names()):
        return set()
    return {c["name"] for c in insp.get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"

    rfq_cols = _columns(insp, RFQ_TABLE)
    if rfq_cols and GENERATION_COLUMN not in rfq_cols:
        op.add_column(
            RFQ_TABLE,
            sa.Column(
                GENERATION_COLUMN,
                sa.Integer(),
                nullable=False,
                server_default="1",
            ),
        )

    if is_pg:
        op.execute(EXTEND_FUNCTION_SQL)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"

    if is_pg:
        op.execute(DROP_FUNCTION_SQL)

    rfq_cols = _columns(insp, RFQ_TABLE)
    if GENERATION_COLUMN in rfq_cols:
        if is_pg:
            op.drop_column(RFQ_TABLE, GENERATION_COLUMN)
        else:
            with op.batch_alter_table(RFQ_TABLE) as batch_op:
                batch_op.drop_column(GENERATION_COLUMN)
