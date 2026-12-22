"""Initialize quotation collection at issue for direct SQL and inbound RFQs."""
from alembic import op

revision = "0042_rfq_collection_window"
down_revision = "0041_procurement_catalogue_merge"
branch_labels = None
depends_on = None


def upgrade():
    if op.get_bind().dialect.name != "postgresql":
        return
    # Change only the default for new configurations. Stored values, including
    # explicit 30-minute and immediate comparison settings, remain untouched.
    op.execute("ALTER TABLE integrations ALTER COLUMN comparison_window_minutes SET DEFAULT 60")
    # The Next.js issue statements and both 0024 inbound functions insert an
    # open RFQ using now(). Keep the write atomic, including RETURNING and retries.
    op.execute("""
        CREATE FUNCTION nanjil_start_rfq_collection() RETURNS trigger
        LANGUAGE plpgsql AS $$
        BEGIN
            -- created_at stores naive UTC. A SQL now() assignment to that
            -- column otherwise uses the session time zone.
            IF NEW.created_at = now()::timestamp THEN
                NEW.created_at := now() AT TIME ZONE 'UTC';
            END IF;
            NEW.collection_deadline := coalesce(
                NEW.collection_deadline, NEW.collection_original_deadline,
                (NEW.created_at AT TIME ZONE 'UTC') + make_interval(mins => coalesce(
                    NEW.comparison_window_minutes,
                    (SELECT i.comparison_window_minutes
                     FROM requirements r
                     JOIN integrations i ON i.org_id = r.org_id AND i.is_enabled
                     WHERE r.id = NEW.requirement_id AND r.org_id = NEW.org_id
                       AND (r.integration_id IS NULL OR i.id = r.integration_id)
                     ORDER BY i.created_at, i.id LIMIT 1),
                    60
                ))
            );
            NEW.collection_original_deadline := coalesce(
                NEW.collection_original_deadline, NEW.collection_deadline
            );
            RETURN NEW;
        END;
        $$
    """)
    op.execute("""
        CREATE TRIGGER rfq_collection_on_issue BEFORE INSERT ON rfqs
        FOR EACH ROW WHEN (NEW.status IN ('open', 'issued'))
        EXECUTE FUNCTION nanjil_start_rfq_collection()
    """)


def downgrade():
    if op.get_bind().dialect.name == "postgresql":
        op.execute("ALTER TABLE integrations ALTER COLUMN comparison_window_minutes SET DEFAULT 30")
        op.execute("DROP TRIGGER rfq_collection_on_issue ON rfqs")
        op.execute("DROP FUNCTION nanjil_start_rfq_collection()")
