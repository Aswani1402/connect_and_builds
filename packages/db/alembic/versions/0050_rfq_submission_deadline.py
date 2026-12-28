"""Separate the exact quotation submission cutoff from comparison scheduling."""
from alembic import op
import sqlalchemy as sa

revision = "0050_rfq_submission_deadline"
down_revision = "0049_quote_preapproval"
branch_labels = depends_on = None


def upgrade():
    bind = op.get_bind()
    if not any(c["name"] == "submission_closes_at" for c in sa.inspect(bind).get_columns("rfqs")):
        op.add_column("rfqs", sa.Column("submission_closes_at", sa.DateTime(timezone=True), nullable=True))
    if bind.dialect.name != "postgresql":
        # Runtime fallback preserves DATE semantics on existing SQLite rows.
        return
    # Existing dates were inclusive in UTC. Keep them exactly; records without
    # dates get 24 hours from original issue, not 24 hours from migration.
    # Status, invitations, active claims, and comparison schedule are untouched.
    op.execute("""
        UPDATE rfqs SET submission_closes_at =
          COALESCE((submission_deadline + 1)::timestamp AT TIME ZONE 'UTC',
                   (created_at AT TIME ZONE 'UTC') + interval '24 hours')
        WHERE submission_closes_at IS NULL
    """)
    op.execute("""
        CREATE FUNCTION cb_start_rfq_submission() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE delivery date;
        BEGIN
          IF NEW.submission_closes_at IS NULL THEN
            IF NEW.submission_deadline IS NOT NULL THEN
              NEW.submission_closes_at := (NEW.submission_deadline + 1)::timestamp AT TIME ZONE 'UTC';
            ELSE
              SELECT delivery_date INTO delivery FROM requirements
                WHERE id = NEW.requirement_id AND org_id = NEW.org_id;
              NEW.submission_closes_at := least(
                (NEW.created_at AT TIME ZONE 'UTC') + interval '24 hours',
                (delivery + 1)::timestamp AT TIME ZONE 'Asia/Kolkata'
              );
            END IF;
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER rfq_submission_on_issue BEFORE INSERT ON rfqs
          FOR EACH ROW EXECUTE FUNCTION cb_start_rfq_submission()
    """)
    op.execute("""
        CREATE FUNCTION cb_extend_new_default_invitation() RETURNS trigger
        LANGUAGE plpgsql AS $$
        DECLARE close_at timestamptz;
        BEGIN
          IF NEW.token_expires_at = now() + interval '30 days' THEN
            SELECT submission_closes_at INTO close_at FROM rfqs WHERE id = NEW.rfq_id;
            NEW.token_expires_at := greatest(NEW.token_expires_at, close_at);
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER rfq_invitation_default_cutoff BEFORE INSERT ON rfq_vendor_invitations
          FOR EACH ROW EXECUTE FUNCTION cb_extend_new_default_invitation()
    """)
    # Older inbound SQL functions consume JSON and only have a DATE deadline.
    # New wrapper persists the exact timestamp inside the same transaction,
    # without modifying immutable historical migrations or idempotent replays.
    for function, old, outcome in [
        ("nanjil_inbound_create_requirement", "nanjil_create_before_0050", "created"),
        ("nanjil_revise_rfq", "nanjil_revise_before_0050", "revised"),
    ]:
        op.execute(f"ALTER FUNCTION {function}(jsonb) RENAME TO {old}")
        op.execute(f"""
            CREATE FUNCTION {function}(p jsonb) RETURNS jsonb
            LANGUAGE plpgsql AS $$
            DECLARE result jsonb; saved rfqs%ROWTYPE;
            BEGIN
              result := {old}(p);
              IF result->>'outcome' = '{outcome}' AND (nullif(p->>'submission_closes_at', '') IS NOT NULL OR p->>'submission_hours' = '48') THEN
                UPDATE rfqs SET submission_closes_at = CASE
                  WHEN p->>'submission_hours' = '48' THEN (created_at AT TIME ZONE 'UTC') + interval '48 hours'
                  ELSE (p->>'submission_closes_at')::timestamptz END
                WHERE id = result #>> '{{rfq,id}}' AND org_id = p->>'org_id'
                RETURNING * INTO saved;
                UPDATE rfq_vendor_invitations SET token_expires_at = greatest(token_expires_at, saved.submission_closes_at)
                WHERE rfq_id = saved.id AND revoked_at IS NULL;
                result := jsonb_set(result, '{{rfq}}', to_jsonb(saved));
              END IF;
              RETURN result;
            END $$;
        """)


def downgrade():
    bind = op.get_bind()
    if bind.dialect.name == "postgresql":
        for function, old in [
            ("nanjil_inbound_create_requirement", "nanjil_create_before_0050"),
            ("nanjil_revise_rfq", "nanjil_revise_before_0050"),
        ]:
            op.execute(f"DROP FUNCTION {function}(jsonb)")
            op.execute(f"ALTER FUNCTION {old}(jsonb) RENAME TO {function}")
        op.execute("DROP TRIGGER IF EXISTS rfq_invitation_default_cutoff ON rfq_vendor_invitations")
        op.execute("DROP FUNCTION IF EXISTS cb_extend_new_default_invitation()")
        op.execute("DROP TRIGGER rfq_submission_on_issue ON rfqs")
        op.execute("DROP FUNCTION cb_start_rfq_submission()")
    op.drop_column("rfqs", "submission_closes_at")
