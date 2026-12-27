"""Request approval of an immutable quotation before creating a purchase order."""
from alembic import op
import sqlalchemy as sa

revision = "0049_quote_preapproval"
down_revision = "0048_external_item_id"
branch_labels = depends_on = None


def upgrade():
    # The repository's initial migration may create current ORM tables on a
    # fresh database; also support a normal populated 0048 upgrade.
    existing = set(sa.inspect(op.get_bind()).get_table_names())
    if "quote_approval_requests" not in existing:
        op.create_table(
            "quote_approval_requests",
            sa.Column("quote_id", sa.String(32), sa.ForeignKey("quotes.id"), primary_key=True),
            sa.Column("org_id", sa.String(32), sa.ForeignKey("organizations.id"), nullable=False),
            sa.Column("requested_by", sa.String(32), sa.ForeignKey("users.id"), nullable=False),
            sa.Column("quote_revision", sa.Integer(), nullable=False),
            sa.Column("total_paise", sa.BigInteger(), nullable=False),
            sa.Column("reason", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.CheckConstraint("quote_revision > 0", name="ck_quote_approval_revision"),
            sa.CheckConstraint("total_paise >= 0", name="ck_quote_approval_total"),
        )
    if not any(index["name"] == "ix_quote_approval_requests_org" for index in
               sa.inspect(op.get_bind()).get_indexes("quote_approval_requests")):
        op.create_index("ix_quote_approval_requests_org", "quote_approval_requests", ["org_id"])
    if "quote_approval_decisions" not in existing:
        op.create_table(
            "quote_approval_decisions",
            sa.Column("quote_id", sa.String(32), sa.ForeignKey("quote_approval_requests.quote_id", ondelete="CASCADE"), primary_key=True),
            sa.Column("approver_user_id", sa.String(32), sa.ForeignKey("users.id"), primary_key=True),
            sa.Column("reason", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
        )
    if op.get_bind().dialect.name != "postgresql":
        return
    # Policy mirrors the existing tier defaults, including the zero-value fallback.
    op.execute("""
    CREATE FUNCTION cb_quote_required_approvals(p_org text, p_total bigint) RETURNS integer
    LANGUAGE sql STABLE AS $$
      SELECT CASE
        WHEN p_total <= coalesce(nullif(o.auto_approve_under_paise, 0), 5000000) THEN 0
        WHEN p_total <= greatest(coalesce(nullif(o.second_approval_above_paise, 0), 50000000),
                                 coalesce(nullif(o.auto_approve_under_paise, 0), 5000000)) THEN 1
        ELSE 2 END
      FROM organizations o WHERE o.id = p_org
    $$;
    """)
    # VOLATILE: when called after the award's row locks this reads a fresh snapshot,
    # not a pre-lock view of a concurrent submitted/rejected quotation revision.
    op.execute("""
    CREATE FUNCTION cb_quote_approval_eligible(p_org text, p_quote text) RETURNS boolean
    LANGUAGE sql VOLATILE AS $$
      SELECT EXISTS (
        SELECT 1 FROM quotes q
        JOIN rfqs r ON r.id = q.rfq_id
        JOIN requirements req ON req.id = r.requirement_id
        WHERE q.id = p_quote AND r.org_id = p_org
          AND lower(r.status) IN ('open','issued','active','submitted')
          AND lower(req.status) NOT IN ('awarded','closed','cancelled','draft')
          AND lower(q.status) NOT IN ('awarded','rejected','cancelled','withdrawn','draft')
          AND (q.valid_until IS NULL OR q.valid_until >= current_date)
          AND NOT EXISTS (
            SELECT 1 FROM quotes newer
            WHERE newer.rfq_id = q.rfq_id AND newer.vendor_id = q.vendor_id
              AND newer.id <> q.id AND lower(newer.status) <> 'draft'
              AND (coalesce(newer.revision_number, 1), newer.created_at, newer.id)
                > (coalesce(q.revision_number, 1), q.created_at, q.id))
          AND NOT EXISTS (
            SELECT 1 FROM purchase_orders po WHERE po.quote_id = q.id
              OR (po.rfq_id = r.id AND lower(po.status) <> 'cancelled'))
      )
    $$;
    """)
    op.execute("""
    CREATE FUNCTION cb_quote_preapproval_ready(p_org text, p_quote text, p_required integer)
    RETURNS boolean LANGUAGE sql VOLATILE AS $$
      SELECT EXISTS (
        SELECT 1 FROM quote_approval_requests a
        JOIN quotes q ON q.id = a.quote_id
        WHERE a.quote_id = p_quote AND a.org_id = p_org
          AND a.quote_revision = coalesce(q.revision_number, 1)
          AND a.total_paise = q.total_paise
          AND cb_quote_approval_eligible(p_org, p_quote)
          AND cb_quote_required_approvals(p_org, q.total_paise) = p_required
          AND (SELECT count(*) FROM quote_approval_decisions d
                 WHERE d.quote_id = a.quote_id) >= p_required
      )
    $$;
    """)
    op.execute("""
    CREATE FUNCTION cb_quote_legacy_award_allowed(p_org text, p_quote text, p_required integer)
    RETURNS boolean LANGUAGE sql VOLATILE AS $$
      SELECT EXISTS (
        SELECT 1 FROM quotes q WHERE q.id = p_quote
          AND cb_quote_required_approvals(p_org, q.total_paise) = p_required
          AND cb_quote_approval_eligible(p_org, p_quote)
          AND (p_required = 0 OR NOT EXISTS (
            SELECT 1 FROM quote_approval_requests a WHERE a.quote_id = p_quote))
      )
    $$;
    """)
    op.execute("""
    CREATE FUNCTION cb_quote_approval_action(p_org text, p_user text, p_quote text, p_action text, p_reason text)
    RETURNS text LANGUAGE plpgsql VOLATILE AS $$
    DECLARE
      q quotes%ROWTYPE;
      r rfqs%ROWTYPE;
      a quote_approval_requests%ROWTYPE;
      role_name text;
      required_count integer;
      recorded_count integer;
    BEGIN
      SELECT u.role INTO role_name FROM users u JOIN organizations o ON o.id = u.org_id
        WHERE u.id = p_user AND u.org_id = p_org AND u.is_active AND o.is_active AND o.org_type = 'builder';
      IF role_name IS NULL OR (p_action = 'request' AND role_name NOT IN ('buyer','builder'))
           OR (p_action = 'approve' AND role_name <> 'approver')
           OR p_action NOT IN ('request','approve') THEN
        RETURN 'forbidden';
      END IF;
      -- Match the award and submission RFQ lock order. No PO can be created here.
      SELECT rfqs.* INTO r FROM rfqs JOIN quotes ON quotes.rfq_id = rfqs.id
        WHERE quotes.id = p_quote AND rfqs.org_id = p_org FOR UPDATE OF rfqs;
      IF NOT FOUND THEN RETURN 'not_found'; END IF;
      -- Lock the requirement as the award path does, then the immutable quote.
      PERFORM 1 FROM requirements WHERE id = r.requirement_id FOR UPDATE;
      SELECT * INTO q FROM quotes WHERE id = p_quote AND rfq_id = r.id FOR UPDATE;
      IF NOT FOUND THEN RETURN 'not_found'; END IF;
      IF NOT cb_quote_approval_eligible(p_org, p_quote) THEN RETURN 'stale'; END IF;
      required_count := cb_quote_required_approvals(p_org, q.total_paise);
      IF required_count = 0 THEN RETURN 'not_required'; END IF;
      SELECT * INTO a FROM quote_approval_requests WHERE quote_id = p_quote FOR UPDATE;
      IF p_action = 'request' THEN
        IF FOUND THEN RETURN 'existing'; END IF;
        INSERT INTO quote_approval_requests(quote_id, org_id, requested_by, quote_revision, total_paise, reason)
          VALUES(q.id, p_org, p_user, coalesce(q.revision_number, 1), q.total_paise, p_reason);
        RETURN 'requested';
      END IF;
      IF NOT FOUND THEN RETURN 'no_request'; END IF;
      IF a.org_id <> p_org OR a.quote_revision <> coalesce(q.revision_number,1)
          OR a.total_paise <> q.total_paise THEN RETURN 'stale'; END IF;
      IF a.requested_by = p_user THEN RETURN 'forbidden'; END IF;
      IF EXISTS (SELECT 1 FROM quote_approval_decisions WHERE quote_id = p_quote AND approver_user_id = p_user)
        THEN RETURN 'existing'; END IF;
      SELECT count(*) INTO recorded_count FROM quote_approval_decisions WHERE quote_id = p_quote;
      IF recorded_count >= required_count THEN RETURN 'approval_complete'; END IF;
      INSERT INTO quote_approval_decisions(quote_id, approver_user_id, reason)
        VALUES(p_quote, p_user, p_reason);
      RETURN 'approved';
    END
    $$;
    """)


def downgrade():
    if op.get_bind().dialect.name == "postgresql":
        op.execute("DROP FUNCTION cb_quote_approval_action(text,text,text,text,text)")
        op.execute("DROP FUNCTION cb_quote_legacy_award_allowed(text,text,integer)")
        op.execute("DROP FUNCTION cb_quote_preapproval_ready(text,text,integer)")
        op.execute("DROP FUNCTION cb_quote_approval_eligible(text,text)")
        op.execute("DROP FUNCTION cb_quote_required_approvals(text,bigint)")
    op.drop_table("quote_approval_decisions")
    op.drop_index("ix_quote_approval_requests_org", table_name="quote_approval_requests")
    op.drop_table("quote_approval_requests")
