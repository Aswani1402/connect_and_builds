"""Add normalized catalogue hierarchy and additive procurement references

Revision ID: 0037_catalogue_hierarchy
Revises: 0023_api_key_encrypted
Create Date: 2026-12-17

Additive only. Preserves existing material/vendor/procurement IDs and FKs.
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = '0037_catalogue_hierarchy'
down_revision: Union[str, None] = "0036_digest_id_lengths"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_table(insp, name: str) -> bool:
    return name in set(insp.get_table_names())


def _cols(insp, table: str) -> set[str]:
    if not _has_table(insp, table):
        return set()
    return {c["name"] for c in insp.get_columns(table)}


def _idx(insp, table: str) -> set[str]:
    if not _has_table(insp, table):
        return set()
    return {i["name"] for i in insp.get_indexes(table)}


def _add_col(table: str, col: sa.Column, existing: set[str]) -> None:
    if col.name not in existing:
        op.add_column(table, col)


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if not _has_table(insp, "catalogue_manufacturers"):
        op.create_table(
            "catalogue_manufacturers",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("name", sa.String(255), nullable=False),
            sa.Column("normalized_name", sa.String(255), nullable=False),
            sa.Column("website_url", sa.String(500), nullable=True),
            sa.Column("country", sa.String(100), nullable=False, server_default="India"),
            sa.Column("state", sa.String(100), nullable=True),
            sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("name", name="uq_catalogue_manufacturers_name"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_manufacturers") and "ix_catalogue_manufacturers_normalized_name" not in _idx(insp, "catalogue_manufacturers"):
        op.create_index("ix_catalogue_manufacturers_normalized_name", "catalogue_manufacturers", ["normalized_name"], unique=False)


    # Legacy root DB may not have material_aliases table (model exists). Create additively.
    if not _has_table(insp, "material_aliases"):
        op.create_table(
            "material_aliases",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("material_id", sa.String(32), sa.ForeignKey("materials.id", ondelete="CASCADE"), nullable=False),
            sa.Column("alias_name", sa.String(255), nullable=False),
            sa.Column("locale", sa.String(16), nullable=False, server_default="en"),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("material_id", "alias_name", name="ix_material_aliases_mat_alias"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "material_aliases"):
        for name, cols in [("ix_material_aliases_material_id", ["material_id"]), ("ix_material_aliases_alias_name", ["alias_name"])]:
            if name not in _idx(insp, "material_aliases"):
                op.create_index(name, "material_aliases", cols, unique=False)

    if not _has_table(insp, "catalogue_brands"):
        op.create_table(
            "catalogue_brands",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("manufacturer_id", sa.String(32), sa.ForeignKey("catalogue_manufacturers.id", ondelete="SET NULL"), nullable=True),
            sa.Column("name", sa.String(255), nullable=False),
            sa.Column("normalized_name", sa.String(255), nullable=False),
            sa.Column("slug", sa.String(255), nullable=False),
            sa.Column("origin_country", sa.String(100), nullable=True),
            sa.Column("website_url", sa.String(500), nullable=True),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("normalized_name", "manufacturer_id", name="ix_brand_name_mfr"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_brands"):
        for name, cols in [("ix_catalogue_brands_manufacturer_id", ["manufacturer_id"]), ("ix_catalogue_brands_name", ["name"]), ("ix_catalogue_brands_normalized_name", ["normalized_name"]), ("ix_catalogue_brands_slug", ["slug"])]:
            if name not in _idx(insp, "catalogue_brands"):
                op.create_index(name, "catalogue_brands", cols, unique=False)

    if not _has_table(insp, "catalogue_brand_aliases"):
        op.create_table(
            "catalogue_brand_aliases",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("brand_id", sa.String(32), sa.ForeignKey("catalogue_brands.id", ondelete="CASCADE"), nullable=False),
            sa.Column("alias_name", sa.String(255), nullable=False),
            sa.Column("normalized_alias", sa.String(255), nullable=False),
            sa.Column("locale", sa.String(32), nullable=False, server_default="en"),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("brand_id", "normalized_alias", name="ix_brand_alias_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_brand_aliases"):
        for name, cols in [("ix_catalogue_brand_aliases_brand_id", ["brand_id"]), ("ix_catalogue_brand_aliases_alias_name", ["alias_name"]), ("ix_catalogue_brand_aliases_normalized_alias", ["normalized_alias"])]:
            if name not in _idx(insp, "catalogue_brand_aliases"):
                op.create_index(name, "catalogue_brand_aliases", cols, unique=False)

    if not _has_table(insp, "catalogue_products"):
        op.create_table(
            "catalogue_products",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("material_id", sa.String(32), sa.ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False),
            sa.Column("brand_id", sa.String(32), sa.ForeignKey("catalogue_brands.id", ondelete="SET NULL"), nullable=True),
            sa.Column("manufacturer_id", sa.String(32), sa.ForeignKey("catalogue_manufacturers.id", ondelete="SET NULL"), nullable=True),
            sa.Column("name", sa.String(255), nullable=False),
            sa.Column("normalized_name", sa.String(255), nullable=False),
            sa.Column("model_name", sa.String(255), nullable=True),
            sa.Column("product_type", sa.String(100), nullable=True),
            sa.Column("description", sa.Text(), nullable=True),
            sa.Column("official_url", sa.String(500), nullable=True),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("is_orderable", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("material_id", "brand_id", "normalized_name", name="ix_product_material_brand_name"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_products"):
        for name, cols in [("ix_catalogue_products_material_id", ["material_id"]), ("ix_catalogue_products_brand_id", ["brand_id"]), ("ix_catalogue_products_manufacturer_id", ["manufacturer_id"]), ("ix_catalogue_products_name", ["name"]), ("ix_catalogue_products_normalized_name", ["normalized_name"])]:
            if name not in _idx(insp, "catalogue_products"):
                op.create_index(name, "catalogue_products", cols, unique=False)

    if not _has_table(insp, "catalogue_product_aliases"):
        op.create_table(
            "catalogue_product_aliases",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("product_id", sa.String(32), sa.ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False),
            sa.Column("alias_name", sa.String(255), nullable=False),
            sa.Column("normalized_alias", sa.String(255), nullable=False),
            sa.Column("locale", sa.String(32), nullable=False, server_default="en"),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("product_id", "normalized_alias", name="ix_product_alias_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_product_aliases"):
        for name, cols in [("ix_catalogue_product_aliases_product_id", ["product_id"]), ("ix_catalogue_product_aliases_alias_name", ["alias_name"]), ("ix_catalogue_product_aliases_normalized_alias", ["normalized_alias"])]:
            if name not in _idx(insp, "catalogue_product_aliases"):
                op.create_index(name, "catalogue_product_aliases", cols, unique=False)

    if not _has_table(insp, "catalogue_product_evidence"):
        op.create_table(
            "catalogue_product_evidence",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("product_id", sa.String(32), sa.ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=True),
            sa.Column("brand_id", sa.String(32), sa.ForeignKey("catalogue_brands.id", ondelete="SET NULL"), nullable=True),
            sa.Column("variant_id", sa.String(32), nullable=True),
            sa.Column("orderable_variant_id", sa.String(32), nullable=True),
            sa.Column("source_type", sa.String(100), nullable=False),
            sa.Column("source_title", sa.String(500), nullable=True),
            sa.Column("source_url", sa.String(1000), nullable=True),
            sa.Column("evidence_note", sa.Text(), nullable=True),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("verified_by", sa.String(100), nullable=True),
            sa.Column("verified_at", sa.DateTime(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_product_evidence"):
        for name, cols in [("ix_catalogue_product_evidence_product_id", ["product_id"]), ("ix_catalogue_product_evidence_brand_id", ["brand_id"]), ("ix_catalogue_product_evidence_variant_id", ["variant_id"]), ("ix_catalogue_product_evidence_orderable_variant_id", ["orderable_variant_id"])]:
            if name not in _idx(insp, "catalogue_product_evidence"):
                op.create_index(name, "catalogue_product_evidence", cols, unique=False)

    if not _has_table(insp, "catalogue_product_specs"):
        op.create_table(
            "catalogue_product_specs",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("product_id", sa.String(32), sa.ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False),
            sa.Column("spec_key", sa.String(100), nullable=False),
            sa.Column("spec_value", sa.String(255), nullable=False),
            sa.Column("unit", sa.String(50), nullable=True),
            sa.Column("value_type", sa.String(50), nullable=False, server_default="string"),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("evidence_id", sa.String(32), sa.ForeignKey("catalogue_product_evidence.id", ondelete="SET NULL"), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("product_id", "spec_key", "spec_value", name="ix_product_spec_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_product_specs") and "ix_catalogue_product_specs_product_id" not in _idx(insp, "catalogue_product_specs"):
        op.create_index("ix_catalogue_product_specs_product_id", "catalogue_product_specs", ["product_id"], unique=False)

    if not _has_table(insp, "catalogue_product_variants"):
        op.create_table(
            "catalogue_product_variants",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("product_id", sa.String(32), sa.ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False),
            sa.Column("variant_name", sa.String(255), nullable=False),
            sa.Column("normalized_variant_name", sa.String(255), nullable=False),
            sa.Column("grade", sa.String(100), nullable=True),
            sa.Column("size_label", sa.String(100), nullable=True),
            sa.Column("thickness", sa.String(100), nullable=True),
            sa.Column("finish", sa.String(100), nullable=True),
            sa.Column("color", sa.String(100), nullable=True),
            sa.Column("pack_size", sa.String(100), nullable=True),
            sa.Column("unit", sa.String(50), nullable=True),
            sa.Column("attributes_json", sa.Text(), nullable=True),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("product_id", "normalized_variant_name", name="ix_product_variant_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_product_variants"):
        for name, cols in [("ix_catalogue_product_variants_product_id", ["product_id"]), ("ix_catalogue_product_variants_normalized_variant_name", ["normalized_variant_name"])]:
            if name not in _idx(insp, "catalogue_product_variants"):
                op.create_index(name, "catalogue_product_variants", cols, unique=False)

    if not _has_table(insp, "catalogue_orderable_variants"):
        op.create_table(
            "catalogue_orderable_variants",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("variant_id", sa.String(32), sa.ForeignKey("catalogue_product_variants.id", ondelete="CASCADE"), nullable=False),
            sa.Column("product_id", sa.String(32), sa.ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False),
            sa.Column("material_id", sa.String(32), sa.ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False),
            sa.Column("sku_code", sa.String(120), nullable=True),
            sa.Column("display_label", sa.String(500), nullable=False),
            sa.Column("normalized_label", sa.String(500), nullable=False),
            sa.Column("unit", sa.String(50), nullable=False, server_default="Unit"),
            sa.Column("pack_quantity", sa.String(100), nullable=True),
            sa.Column("min_order_qty", sa.Integer(), nullable=True),
            sa.Column("mrp_paise", sa.BigInteger(), nullable=True),
            sa.Column("lead_time_days", sa.Integer(), nullable=True),
            sa.Column("is_orderable", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("is_active", sa.Boolean(), nullable=False, server_default=sa.true()),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("variant_id", "normalized_label", name="ix_orderable_variant_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_orderable_variants"):
        for name, cols in [("ix_catalogue_orderable_variants_variant_id", ["variant_id"]), ("ix_catalogue_orderable_variants_product_id", ["product_id"]), ("ix_catalogue_orderable_variants_material_id", ["material_id"]), ("ix_catalogue_orderable_variants_sku_code", ["sku_code"]), ("ix_catalogue_orderable_variants_normalized_label", ["normalized_label"])]:
            if name not in _idx(insp, "catalogue_orderable_variants"):
                op.create_index(name, "catalogue_orderable_variants", cols, unique=False)

    if not _has_table(insp, "catalogue_material_product_links"):
        op.create_table(
            "catalogue_material_product_links",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("material_id", sa.String(32), sa.ForeignKey("materials.id", ondelete="CASCADE"), nullable=False),
            sa.Column("product_id", sa.String(32), sa.ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False),
            sa.Column("relation_type", sa.String(50), nullable=False, server_default="primary"),
            sa.Column("verification_status", sa.String(50), nullable=False, server_default="Needs Verification"),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("material_id", "product_id", "relation_type", name="ix_material_product_link_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_material_product_links"):
        for name, cols in [("ix_catalogue_material_product_links_material_id", ["material_id"]), ("ix_catalogue_material_product_links_product_id", ["product_id"])]:
            if name not in _idx(insp, "catalogue_material_product_links"):
                op.create_index(name, "catalogue_material_product_links", cols, unique=False)

    if not _has_table(insp, "catalogue_source_mappings"):
        op.create_table(
            "catalogue_source_mappings",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("source_system", sa.String(100), nullable=False),
            sa.Column("source_record_type", sa.String(100), nullable=False),
            sa.Column("source_record_key", sa.String(255), nullable=False),
            sa.Column("canonical_entity_type", sa.String(100), nullable=False),
            sa.Column("canonical_entity_id", sa.String(32), nullable=False),
            sa.Column("mapping_status", sa.String(50), nullable=False, server_default="mapped"),
            sa.Column("notes", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("source_system", "source_record_type", "source_record_key", "canonical_entity_type", "canonical_entity_id", name="ix_source_mapping_unique"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_source_mappings") and "ix_catalogue_source_mappings_canonical_entity_id" not in _idx(insp, "catalogue_source_mappings"):
        op.create_index("ix_catalogue_source_mappings_canonical_entity_id", "catalogue_source_mappings", ["canonical_entity_id"], unique=False)

    # Additive procurement references (batch mode for SQLite FK/index safety)
    insp = sa.inspect(bind)
    for table in ("requirement_line_items", "quote_line_items", "purchase_order_items"):
        cols = _cols(insp, table)
        if not cols:
            continue
        to_add = []
        # brand_id is carried on all procurement lines for selection provenance.
        to_add.append(("brand_id", sa.Column("brand_id", sa.String(32), nullable=True), "catalogue_brands"))
        # material_id already exists on requirement_line_items; additive on quote/PO lines.
        if table != "requirement_line_items":
            to_add.append(("material_id", sa.Column("material_id", sa.String(32), nullable=True), "materials"))
        to_add.extend([
            ("product_id", sa.Column("product_id", sa.String(32), nullable=True), "catalogue_products"),
            ("product_variant_id", sa.Column("product_variant_id", sa.String(32), nullable=True), "catalogue_product_variants"),
            ("orderable_variant_id", sa.Column("orderable_variant_id", sa.String(32), nullable=True), "catalogue_orderable_variants"),
            ("selected_product_label", sa.Column("selected_product_label", sa.String(500), nullable=True), None),
            ("selected_variant_label", sa.Column("selected_variant_label", sa.String(500), nullable=True), None),
        ])
        idx = _idx(insp, table)
        with op.batch_alter_table(table) as batch_op:
            for colname, col, fk_table in to_add:
                if colname not in cols:
                    batch_op.add_column(col)
                    if fk_table:
                        batch_op.create_foreign_key(
                            f"fk_{table}_{colname}",
                            fk_table,
                            [colname],
                            ["id"],
                        )
            cols_after = set(cols) | {cname for cname, _, _ in to_add}
            for colname in ["material_id", "brand_id", "product_id", "product_variant_id", "orderable_variant_id"]:
                if colname in cols_after:
                    iname = f"ix_{table}_{colname}"
                    if iname not in idx:
                        batch_op.create_index(iname, [colname], unique=False)
        insp = sa.inspect(bind)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    # Remove additive procurement selection columns/indexes. Use batch mode for SQLite
    # so FK/index dependencies are recreated correctly when columns are dropped.
    for table, cols in {
        "purchase_order_items": ["material_id", "brand_id", "product_id", "product_variant_id", "orderable_variant_id", "selected_product_label", "selected_variant_label"],
        "quote_line_items": ["material_id", "brand_id", "product_id", "product_variant_id", "orderable_variant_id", "selected_product_label", "selected_variant_label"],
        "requirement_line_items": ["brand_id", "product_id", "product_variant_id", "orderable_variant_id", "selected_product_label", "selected_variant_label"],
    }.items():
        existing = _cols(insp, table)
        if not existing:
            insp = sa.inspect(bind)
            continue
        idx = _idx(insp, table)
        with op.batch_alter_table(table) as batch_op:
            for col in cols:
                iname = f"ix_{table}_{col}"
                if iname in idx:
                    try:
                        batch_op.drop_index(iname)
                    except Exception:
                        pass
            for col in cols:
                if col in existing:
                    batch_op.drop_column(col)
        insp = sa.inspect(bind)
    for table in [
        "catalogue_source_mappings",
        "catalogue_material_product_links",
        "catalogue_orderable_variants",
        "catalogue_product_specs",
        "catalogue_product_evidence",
        "catalogue_product_variants",
        "catalogue_product_aliases",
        "catalogue_products",
        "catalogue_brand_aliases",
        "catalogue_brands",
        "catalogue_manufacturers",
    ]:
        if _has_table(insp, table):
            op.drop_table(table)
        insp = sa.inspect(bind)
