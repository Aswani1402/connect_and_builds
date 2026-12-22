"""Keep external catalogue links and project resolution in the inbound transaction."""
from alembic import op

revision = "0045_external_lines"
down_revision = "0044_rfq_line_order"
branch_labels = depends_on = None


def upgrade():
    if op.get_bind().dialect.name != "postgresql":
        return
    op.execute("""
    CREATE FUNCTION nanjil_external_lines(req text, items jsonb) RETURNS void
    LANGUAGE sql AS $$
      UPDATE requirement_line_items l SET
        category_id = m.category_id, subcategory_id = m.subcategory_id,
        requirement_kind = CASE WHEN l.service_id IS NULL THEN 'material' ELSE 'service' END,
        brand_id = e->>'brand_id', product_id = e->>'product_id',
        product_variant_id = e->>'product_variant_id',
        orderable_variant_id = e->>'orderable_variant_id'
      FROM jsonb_array_elements(items) e
      LEFT JOIN materials m ON m.id = e->>'material_id'
      WHERE l.requirement_id = req AND l.id = e->>'id'
    $$""")
    op.execute("ALTER FUNCTION nanjil_inbound_create_requirement(jsonb) RENAME TO nanjil_create_before_0045")
    op.execute("""
    CREATE FUNCTION nanjil_inbound_create_requirement(p jsonb) RETURNS jsonb
    LANGUAGE plpgsql AS $$
    DECLARE result jsonb; code text := p #>> '{project,project_code}'; owned text;
    BEGIN
      IF code IS NOT NULL THEN
        PERFORM pg_advisory_xact_lock(hashtext(code));
        SELECT id INTO owned FROM projects WHERE project_code = code AND org_id = p->>'org_id';
        IF FOUND THEN
          p := jsonb_set(p, '{project_id}', to_jsonb(owned));
        ELSIF EXISTS (SELECT 1 FROM projects WHERE project_code = code) THEN
          RETURN jsonb_build_object('outcome', 'project_conflict');
        END IF;
      END IF;
      result := nanjil_create_before_0045(p);
      IF result->>'outcome' = 'created' THEN
        PERFORM nanjil_external_lines(p->>'requirement_id', p->'items');
      END IF;
      RETURN result;
    END $$""")
    op.execute("ALTER FUNCTION nanjil_revise_rfq(jsonb) RENAME TO nanjil_revise_before_0045")
    op.execute("""
    CREATE FUNCTION nanjil_revise_rfq(p jsonb) RETURNS jsonb
    LANGUAGE plpgsql AS $$
    DECLARE result jsonb; previous rfqs%ROWTYPE;
    BEGIN
      SELECT * INTO previous FROM rfqs
      WHERE id = p->>'old_rfq_id' AND org_id = p->>'org_id' FOR UPDATE;
      IF NOT FOUND THEN RETURN jsonb_build_object('outcome','not_found'); END IF;
      IF lower(previous.status) = 'closed' THEN
        RETURN jsonb_build_object('outcome','invalid_status','status',previous.status);
      END IF;
      result := nanjil_revise_before_0045(p);
      IF result->>'outcome' = 'revised' THEN
        PERFORM nanjil_external_lines(previous.requirement_id, p->'items');
        UPDATE rfq_line_items new_line SET issue_order = old_line.issue_order
        FROM rfq_line_items old_line WHERE new_line.rfq_id = p->>'new_rfq_id'
          AND old_line.rfq_id = previous.id
          AND new_line.requirement_line_item_id = old_line.requirement_line_item_id;
      END IF;
      RETURN result;
    END $$""")


def downgrade():
    if op.get_bind().dialect.name != "postgresql":
        return
    op.execute("DROP FUNCTION nanjil_revise_rfq(jsonb)")
    op.execute("ALTER FUNCTION nanjil_revise_before_0045(jsonb) RENAME TO nanjil_revise_rfq")
    op.execute("DROP FUNCTION nanjil_inbound_create_requirement(jsonb)")
    op.execute("ALTER FUNCTION nanjil_create_before_0045(jsonb) RENAME TO nanjil_inbound_create_requirement")
    op.execute("DROP FUNCTION nanjil_external_lines(text,jsonb)")
