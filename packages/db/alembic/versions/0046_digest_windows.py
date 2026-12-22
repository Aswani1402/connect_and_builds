"""Schedule collection on issue and select ordered, generation-local digest windows."""
from alembic import op
import sqlalchemy as sa

revision = "0046_digest_windows"
down_revision = "0045_external_lines"
branch_labels = depends_on = None


def upgrade():
    bind = op.get_bind()
    if not any(c["name"] == "revised_count" for c in sa.inspect(bind).get_columns("rfq_digest_checkpoints")):
        op.add_column("rfq_digest_checkpoints", sa.Column("revised_count", sa.Integer(), nullable=True))
    if bind.dialect.name != "postgresql":
        return
    op.execute("""
    CREATE OR REPLACE FUNCTION cb_initial_digests() RETURNS trigger LANGUAGE plpgsql AS $$
    DECLARE integration text; stage_name text; seq int := 0; job text; due timestamptz; target timestamptz;
            issued timestamptz := NEW.created_at AT TIME ZONE 'UTC';
            deadline timestamptz := NEW.collection_deadline;
    BEGIN
      IF deadline IS NULL OR issued IS NULL OR deadline <= issued OR
         lower(coalesce(NEW.status, '')) NOT IN ('open','active','issued','submitted') THEN RETURN NEW; END IF;
      SELECT i.id INTO integration FROM integrations i JOIN requirements r ON r.org_id=i.org_id
       WHERE r.id=NEW.requirement_id AND i.org_id=NEW.org_id AND i.is_enabled
         AND (r.integration_id IS NULL OR i.id=r.integration_id)
       ORDER BY i.created_at,i.id LIMIT 1;
      IF integration IS NULL THEN RETURN NEW; END IF;
      FOREACH stage_name IN ARRAY ARRAY['15','30','45','final'] LOOP
        seq := seq + 1;
        IF stage_name = 'final' THEN
          target := deadline;
        ELSE
          target := issued + make_interval(mins => seq * 15);
        END IF;
        due := target;
        IF due > deadline THEN due := deadline; END IF;
        IF due < issued THEN due := issued; END IF;
        job := 'whj_digest_' || NEW.id || '_g' || coalesce(NEW.collection_generation, 1) || '_' || stage_name;
        INSERT INTO webhook_scheduled_jobs
          (id,org_id,integration_id,rfq_id,event_type,scheduled_for,status,created_at,updated_at)
          VALUES(job,NEW.org_id,integration,NEW.id,'rfq.comparison_ready',due,'pending',now(),now())
          ON CONFLICT (id) DO NOTHING;
        INSERT INTO rfq_digest_checkpoints
          (id,org_id,integration_id,rfq_id,generation,stage,sequence,status,scheduled_for,job_id,event_id,created_at,updated_at)
          VALUES(replace(gen_random_uuid()::text,'-',''),NEW.org_id,integration,NEW.id,
                 coalesce(NEW.collection_generation, 1),stage_name,seq,'scheduled',due,job,
                 'evt_digest_'||NEW.id||'_g'||coalesce(NEW.collection_generation, 1)||'_'||stage_name,now(),now())
          ON CONFLICT (rfq_id, stage, generation) DO NOTHING;
      END LOOP;
      RETURN NEW;
    END $$""")
    op.execute("DROP TRIGGER IF EXISTS cb_issue_digests ON rfqs")
    op.execute("CREATE TRIGGER cb_issue_digests AFTER INSERT ON rfqs FOR EACH ROW EXECUTE FUNCTION cb_initial_digests()")
    op.execute("""
    CREATE OR REPLACE FUNCTION cb_digest_window(job text) RETURNS jsonb LANGUAGE sql STABLE AS $$
      WITH checkpoint AS (
        SELECT c.* FROM rfq_digest_checkpoints c JOIN rfqs r ON r.id=c.rfq_id
        WHERE c.job_id=job AND c.generation=r.collection_generation
          AND c.status NOT IN ('superseded','cancelled','delivered')
          AND NOT EXISTS (SELECT 1 FROM rfq_digest_checkpoints earlier
            WHERE earlier.rfq_id=c.rfq_id AND earlier.generation=c.generation
              AND earlier.sequence<c.sequence AND earlier.status NOT IN ('delivered','cancelled'))
      ), previous AS (
        SELECT p.* FROM rfq_digest_checkpoints p JOIN checkpoint c
          ON c.rfq_id=p.rfq_id AND c.generation=p.generation
        WHERE p.sequence<c.sequence AND p.status='delivered' ORDER BY p.sequence DESC LIMIT 1
      ), delta AS (
        SELECT q.id,q.created_at,coalesce(q.revision_number,1)>1 AS revised
        FROM quotes q JOIN checkpoint c ON q.rfq_id=c.rfq_id LEFT JOIN previous p ON true
        WHERE (p.last_quote_created_at IS NULL OR
          (q.created_at,q.id)>(p.last_quote_created_at AT TIME ZONE 'UTC',p.last_quote_id))
          AND q.created_at <= c.scheduled_for AT TIME ZONE 'UTC'
          AND lower(coalesce(q.status,'')) NOT IN ('draft','cancelled','rejected','withdrawn','invalid')
          AND coalesce(q.submission_outcome,'') <> 'unchanged'
      ), newest AS (SELECT * FROM delta ORDER BY created_at DESC,id DESC LIMIT 1)
      SELECT jsonb_build_object(
        'stage',c.stage,'generation',c.generation,
        'quote_ids',coalesce((SELECT jsonb_agg(id ORDER BY created_at,id) FROM delta),'[]'::jsonb),
        'new_count',(SELECT count(*) FROM delta WHERE NOT revised),
        'revised_count',(SELECT count(*) FROM delta WHERE revised),
        'cumulative_count',coalesce(p.cumulative_count,0)+(SELECT count(*) FROM delta),
        'cursor',jsonb_build_object('created_at',coalesce(n.created_at AT TIME ZONE 'UTC',p.last_quote_created_at),
                                   'quote_id',coalesce(n.id,p.last_quote_id)))
      FROM checkpoint c LEFT JOIN previous p ON true LEFT JOIN newest n ON true
    $$""")


def downgrade():
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP TRIGGER IF EXISTS cb_issue_digests ON rfqs")
        op.execute("DROP FUNCTION IF EXISTS cb_initial_digests()")
        op.execute("DROP FUNCTION IF EXISTS cb_digest_window(text)")
    op.drop_column("rfq_digest_checkpoints", "revised_count")
