"""Add catalogue upload approval and publishing workflow tables

Revision ID: 0038_catalogue_upload_workflow
Revises: 0037_catalogue_hierarchy
Create Date: 2026-12-21

Additive only. Preserves existing catalogue/vendor IDs and records.
"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = "0038_catalogue_upload_workflow"
down_revision: Union[str, None] = "0037_catalogue_hierarchy"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def _has_table(insp, name: str) -> bool:
    return name in set(insp.get_table_names())


def _idx(insp, table: str) -> set[str]:
    if not _has_table(insp, table):
        return set()
    return {i["name"] for i in insp.get_indexes(table)}


def _create_index(table: str, name: str, cols: list[str], insp, unique: bool = False) -> None:
    if _has_table(insp, table) and name not in _idx(insp, table):
        op.create_index(name, table, cols, unique=unique)


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)

    if not _has_table(insp, "catalogue_submissions"):
        op.create_table(
            "catalogue_submissions",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("batch_id", sa.String(32), sa.ForeignKey("vendor_import_batches.id", ondelete="CASCADE"), nullable=False),
            sa.Column("vendor_id", sa.String(32), sa.ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False),
            sa.Column("org_id", sa.String(32), nullable=True),
            sa.Column("uploaded_by_user_id", sa.String(32), nullable=True),
            sa.Column("status", sa.String(32), nullable=False, server_default="draft"),
            sa.Column("idempotency_key", sa.String(128), nullable=True),
            sa.Column("source_document_label", sa.String(255), nullable=True),
            sa.Column("source_content_base64", sa.Text(), nullable=True),
            sa.Column("source_content_type", sa.String(255), nullable=True),
            sa.Column("extraction_summary_json", sa.Text(), nullable=True),
            sa.Column("extraction_warnings_json", sa.Text(), nullable=True),
            sa.Column("unmatched_categories_json", sa.Text(), nullable=True),
            sa.Column("missing_required_json", sa.Text(), nullable=True),
            sa.Column("total_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("parsed_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("invalid_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("duplicate_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("skipped_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("matched_existing_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("proposed_new_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("submitted_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("approved_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("rejected_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("published_rows", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("submitted_at", sa.DateTime(), nullable=True),
            sa.Column("reviewed_by", sa.String(32), nullable=True),
            sa.Column("reviewed_at", sa.DateTime(), nullable=True),
            sa.Column("decision_reason", sa.Text(), nullable=True),
            sa.Column("rejection_reason", sa.Text(), nullable=True),
            sa.Column("correction_notes", sa.Text(), nullable=True),
            sa.Column("published_at", sa.DateTime(), nullable=True),
            sa.Column("resubmission_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("batch_id", name="uq_catalogue_submissions_batch_id"),
            sa.UniqueConstraint("idempotency_key", name="uq_catalogue_submissions_idempotency_key"),
        )
    insp = sa.inspect(bind)
    if _has_table(insp, "catalogue_submissions"):
        existing_cols = {c["name"] for c in insp.get_columns("catalogue_submissions")}
        if "source_content_base64" not in existing_cols:
            op.add_column("catalogue_submissions", sa.Column("source_content_base64", sa.Text(), nullable=True))
        if "source_content_type" not in existing_cols:
            op.add_column("catalogue_submissions", sa.Column("source_content_type", sa.String(255), nullable=True))
    insp = sa.inspect(bind)
    for name, cols in [
        ("ix_catalogue_submissions_batch_id", ["batch_id"]),
        ("ix_catalogue_submissions_vendor_id", ["vendor_id"]),
        ("ix_catalogue_submissions_org_id", ["org_id"]),
        ("ix_catalogue_submissions_status", ["status"]),
    ]:
        _create_index("catalogue_submissions", name, cols, insp)

    if not _has_table(insp, "catalogue_submission_rows"):
        op.create_table(
            "catalogue_submission_rows",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("submission_id", sa.String(32), sa.ForeignKey("catalogue_submissions.id", ondelete="CASCADE"), nullable=False),
            sa.Column("batch_id", sa.String(32), sa.ForeignKey("vendor_import_batches.id", ondelete="CASCADE"), nullable=False),
            sa.Column("source_row_id", sa.String(32), sa.ForeignKey("vendor_import_rows.id", ondelete="CASCADE"), nullable=False),
            sa.Column("vendor_id", sa.String(32), sa.ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False),
            sa.Column("row_number", sa.Integer(), nullable=False),
            sa.Column("original_json", sa.Text(), nullable=False, server_default="{}"),
            sa.Column("extracted_json", sa.Text(), nullable=False, server_default="{}"),
            sa.Column("corrected_json", sa.Text(), nullable=True),
            sa.Column("is_corrected", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("product_name", sa.String(255), nullable=True),
            sa.Column("category_name", sa.String(255), nullable=True),
            sa.Column("subcategory_name", sa.String(255), nullable=True),
            sa.Column("material_type", sa.String(255), nullable=True),
            sa.Column("model_name", sa.String(255), nullable=True),
            sa.Column("sku_code", sa.String(120), nullable=True),
            sa.Column("description", sa.Text(), nullable=True),
            sa.Column("specification", sa.Text(), nullable=True),
            sa.Column("specifications_json", sa.Text(), nullable=True),
            sa.Column("brand", sa.String(150), nullable=True),
            sa.Column("vendor_name", sa.String(255), nullable=True),
            sa.Column("unit", sa.String(50), nullable=True),
            sa.Column("unit_price_paise", sa.BigInteger(), nullable=True),
            sa.Column("gst_rate_bps", sa.Integer(), nullable=True),
            sa.Column("gst_included", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("availability_status", sa.String(50), nullable=True),
            sa.Column("min_order_qty", sa.Integer(), nullable=True),
            sa.Column("delivery_locations", sa.Text(), nullable=True),
            sa.Column("source_document", sa.String(500), nullable=True),
            sa.Column("source_page", sa.Integer(), nullable=True),
            sa.Column("source_row_ref", sa.String(100), nullable=True),
            sa.Column("extraction_confidence", sa.String(16), nullable=False, server_default="high"),
            sa.Column("requires_manual_correction", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("extraction_warnings_json", sa.Text(), nullable=True),
            sa.Column("validation_errors_json", sa.Text(), nullable=True),
            sa.Column("validation_details_json", sa.Text(), nullable=True),
            sa.Column("duplicate_flag", sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column("duplicate_reason", sa.String(255), nullable=True),
            sa.Column("duplicate_candidates_json", sa.Text(), nullable=True),
            sa.Column("duplicate_action", sa.String(32), nullable=False, server_default="pending"),
            sa.Column("duplicate_target_type", sa.String(64), nullable=True),
            sa.Column("duplicate_target_id", sa.String(64), nullable=True),
            sa.Column("matched_category_id", sa.String(32), nullable=True),
            sa.Column("matched_subcategory_id", sa.String(32), nullable=True),
            sa.Column("matched_material_id", sa.String(32), nullable=True),
            sa.Column("matched_brand_id", sa.String(32), nullable=True),
            sa.Column("matched_manufacturer_id", sa.String(32), nullable=True),
            sa.Column("matched_product_id", sa.String(32), nullable=True),
            sa.Column("matched_variant_id", sa.String(32), nullable=True),
            sa.Column("match_confidence", sa.String(16), nullable=True),
            sa.Column("match_details_json", sa.Text(), nullable=True),
            sa.Column("category_proposal_id", sa.String(32), nullable=True),
            sa.Column("approval_status", sa.String(32), nullable=False, server_default="draft"),
            sa.Column("approval_reason", sa.Text(), nullable=True),
            sa.Column("reviewed_by", sa.String(32), nullable=True),
            sa.Column("reviewed_at", sa.DateTime(), nullable=True),
            sa.Column("listing_id", sa.String(32), nullable=True),
            sa.Column("published_at", sa.DateTime(), nullable=True),
            sa.Column("published_entity_type", sa.String(64), nullable=True),
            sa.Column("published_entity_id", sa.String(64), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("source_row_id", name="uq_catalogue_submission_rows_source_row"),
            sa.UniqueConstraint("submission_id", "row_number", name="uq_catalogue_submission_rows_submission_row"),
        )
    insp = sa.inspect(bind)
    for name, cols in [
        ("ix_catalogue_submission_rows_submission_id", ["submission_id"]),
        ("ix_catalogue_submission_rows_batch_id", ["batch_id"]),
        ("ix_catalogue_submission_rows_vendor_id", ["vendor_id"]),
        ("ix_catalogue_submission_rows_sku_code", ["sku_code"]),
        ("ix_catalogue_submission_rows_approval_status", ["approval_status"]),
        ("ix_catalogue_submission_rows_listing_id", ["listing_id"]),
        ("ix_catalogue_submission_rows_submission_status", ["submission_id", "approval_status"]),
    ]:
        _create_index("catalogue_submission_rows", name, cols, insp)

    if not _has_table(insp, "catalogue_approval_history"):
        op.create_table(
            "catalogue_approval_history",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("submission_id", sa.String(32), sa.ForeignKey("catalogue_submissions.id", ondelete="CASCADE"), nullable=False),
            sa.Column("row_id", sa.String(32), nullable=True),
            sa.Column("batch_id", sa.String(32), nullable=True),
            sa.Column("action", sa.String(64), nullable=False),
            sa.Column("actor_user_id", sa.String(32), nullable=True),
            sa.Column("actor_role", sa.String(50), nullable=True),
            sa.Column("reason", sa.Text(), nullable=True),
            sa.Column("details_json", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
        )
    insp = sa.inspect(bind)
    for name, cols in [
        ("ix_catalogue_approval_history_submission_id", ["submission_id"]),
        ("ix_catalogue_approval_history_row_id", ["row_id"]),
        ("ix_catalogue_approval_history_batch_id", ["batch_id"]),
        ("ix_catalogue_approval_history_action", ["action"]),
    ]:
        _create_index("catalogue_approval_history", name, cols, insp)

    if not _has_table(insp, "catalogue_category_proposals"):
        op.create_table(
            "catalogue_category_proposals",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("submission_id", sa.String(32), sa.ForeignKey("catalogue_submissions.id", ondelete="CASCADE"), nullable=False),
            sa.Column("row_id", sa.String(32), nullable=True),
            sa.Column("proposed_name", sa.String(255), nullable=False),
            sa.Column("proposed_parent_name", sa.String(255), nullable=True),
            sa.Column("status", sa.String(32), nullable=False, server_default="pending"),
            sa.Column("mapped_category_id", sa.String(32), nullable=True),
            sa.Column("mapped_subcategory_id", sa.String(32), nullable=True),
            sa.Column("reviewed_by", sa.String(32), nullable=True),
            sa.Column("reviewed_at", sa.DateTime(), nullable=True),
            sa.Column("review_notes", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
        )
    insp = sa.inspect(bind)
    for name, cols in [
        ("ix_catalogue_category_proposals_submission_id", ["submission_id"]),
        ("ix_catalogue_category_proposals_row_id", ["row_id"]),
        ("ix_catalogue_category_proposals_status", ["status"]),
    ]:
        _create_index("catalogue_category_proposals", name, cols, insp)

    if not _has_table(insp, "catalogue_publication_records"):
        op.create_table(
            "catalogue_publication_records",
            sa.Column("id", sa.String(32), primary_key=True),
            sa.Column("submission_id", sa.String(32), sa.ForeignKey("catalogue_submissions.id", ondelete="CASCADE"), nullable=False),
            sa.Column("row_id", sa.String(32), nullable=False),
            sa.Column("batch_id", sa.String(32), nullable=True),
            sa.Column("vendor_id", sa.String(32), nullable=True),
            sa.Column("action", sa.String(32), nullable=False, server_default="created"),
            sa.Column("entity_type", sa.String(64), nullable=False),
            sa.Column("entity_id", sa.String(64), nullable=False),
            sa.Column("listing_id", sa.String(32), nullable=True),
            sa.Column("details_json", sa.Text(), nullable=True),
            sa.Column("published_by", sa.String(32), nullable=True),
            sa.Column("published_at", sa.DateTime(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("row_id", "entity_type", "entity_id", name="uq_catalogue_publication_entity"),
        )
    insp = sa.inspect(bind)
    for name, cols in [
        ("ix_catalogue_publication_records_submission_id", ["submission_id"]),
        ("ix_catalogue_publication_records_row_id", ["row_id"]),
        ("ix_catalogue_publication_records_batch_id", ["batch_id"]),
        ("ix_catalogue_publication_records_vendor_id", ["vendor_id"]),
    ]:
        _create_index("catalogue_publication_records", name, cols, insp)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    for table in [
        "catalogue_publication_records",
        "catalogue_category_proposals",
        "catalogue_approval_history",
        "catalogue_submission_rows",
        "catalogue_submissions",
    ]:
        if _has_table(insp, table):
            op.drop_table(table)
