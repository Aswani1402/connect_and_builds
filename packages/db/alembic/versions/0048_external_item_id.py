"""Persist immutable partner item identity on each requirement line revision."""
from alembic import op
import sqlalchemy as sa

revision = "0048_external_item_id"
down_revision = "0047_builder_vendor_favourites"
branch_labels = depends_on = None


def _external_lines(include_external: bool):
    # Existing 0045 writer runs inside both inbound create and RFQ revision
    # transactions. Replacing only this helper preserves previous wrappers.
    extra = "external_item_id = e->>'external_item_id'," if include_external else ""
    op.execute(f"""
    CREATE OR REPLACE FUNCTION nanjil_external_lines(req text, items jsonb) RETURNS void
    LANGUAGE sql AS $$
      UPDATE requirement_line_items l SET
        {extra}
        category_id = m.category_id, subcategory_id = m.subcategory_id,
        requirement_kind = CASE WHEN l.service_id IS NULL THEN 'material' ELSE 'service' END,
        brand_id = e->>'brand_id', product_id = e->>'product_id',
        product_variant_id = e->>'product_variant_id',
        orderable_variant_id = e->>'orderable_variant_id'
      FROM jsonb_array_elements(items) e
      LEFT JOIN materials m ON m.id = e->>'material_id'
      WHERE l.requirement_id = req AND l.id = e->>'id'
    $$""")


def upgrade():
    bind = op.get_bind()
    if not any(c["name"] == "external_item_id" for c in sa.inspect(bind).get_columns("requirement_line_items")):
        op.add_column("requirement_line_items", sa.Column("external_item_id", sa.String(128), nullable=True))
    if bind.dialect.name == "postgresql":
        _external_lines(True)


def downgrade():
    if op.get_bind().dialect.name == "postgresql":
        _external_lines(False)
    op.drop_column("requirement_line_items", "external_item_id")
