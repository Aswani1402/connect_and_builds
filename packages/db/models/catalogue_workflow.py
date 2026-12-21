"""Catalogue upload, validation, approval and publication workflow models.

These tables are additive to the legacy vendor import tables.  Legacy
VendorImportBatch/VendorImportRow rows remain the source-of-truth for the raw
upload and per-row extracted values; workflow rows attach original extracted
JSON, corrected values, duplicate candidates, hierarchy matches, approval
state and publication references.
"""

from sqlalchemy import (
    BigInteger,
    Boolean,
    Column,
    DateTime,
    ForeignKey,
    Index,
    Integer,
    String,
    Text,
    UniqueConstraint,
)

from packages.db.models.base import Base, TimestampMixin, generate_ulid


class CatalogueSubmission(Base, TimestampMixin):
    __tablename__ = "catalogue_submissions"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("csub"))
    batch_id = Column(
        String(32), ForeignKey("vendor_import_batches.id", ondelete="CASCADE"),
        nullable=False, unique=True, index=True,
    )
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False, index=True)
    org_id = Column(String(32), nullable=True, index=True)
    uploaded_by_user_id = Column(String(32), nullable=True)
    status = Column(String(32), nullable=False, default="draft", index=True)
    idempotency_key = Column(String(128), nullable=True, unique=True)
    source_document_label = Column(String(255), nullable=True)
    # Private source-file copy for serverless deployments where local disk is ephemeral.
    source_content_base64 = Column(Text, nullable=True)
    source_content_type = Column(String(255), nullable=True)
    extraction_summary_json = Column(Text, nullable=True)
    extraction_warnings_json = Column(Text, nullable=True)
    unmatched_categories_json = Column(Text, nullable=True)
    missing_required_json = Column(Text, nullable=True)
    total_rows = Column(Integer, nullable=False, default=0)
    parsed_rows = Column(Integer, nullable=False, default=0)
    invalid_rows = Column(Integer, nullable=False, default=0)
    duplicate_rows = Column(Integer, nullable=False, default=0)
    skipped_rows = Column(Integer, nullable=False, default=0)
    matched_existing_rows = Column(Integer, nullable=False, default=0)
    proposed_new_rows = Column(Integer, nullable=False, default=0)
    submitted_rows = Column(Integer, nullable=False, default=0)
    approved_rows = Column(Integer, nullable=False, default=0)
    rejected_rows = Column(Integer, nullable=False, default=0)
    published_rows = Column(Integer, nullable=False, default=0)
    submitted_at = Column(DateTime, nullable=True)
    reviewed_by = Column(String(32), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    decision_reason = Column(Text, nullable=True)
    rejection_reason = Column(Text, nullable=True)
    correction_notes = Column(Text, nullable=True)
    published_at = Column(DateTime, nullable=True)
    resubmission_count = Column(Integer, nullable=False, default=0)


class CatalogueSubmissionRow(Base, TimestampMixin):
    __tablename__ = "catalogue_submission_rows"
    __table_args__ = (
        UniqueConstraint("source_row_id", name="uq_catalogue_submission_rows_source_row"),
        UniqueConstraint("submission_id", "row_number", name="uq_catalogue_submission_rows_submission_row"),
        Index("ix_catalogue_submission_rows_submission_status", "submission_id", "approval_status"),
    )

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("csr"))
    submission_id = Column(
        String(32), ForeignKey("catalogue_submissions.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    batch_id = Column(
        String(32), ForeignKey("vendor_import_batches.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    source_row_id = Column(
        String(32), ForeignKey("vendor_import_rows.id", ondelete="CASCADE"), nullable=False,
    )
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False, index=True)
    row_number = Column(Integer, nullable=False)

    # Original extracted values are frozen at upload; corrected values live separately.
    original_json = Column(Text, nullable=False, default="{}")
    extracted_json = Column(Text, nullable=False, default="{}")
    corrected_json = Column(Text, nullable=True)
    is_corrected = Column(Boolean, nullable=False, default=False)

    product_name = Column(String(255), nullable=True)
    category_name = Column(String(255), nullable=True)
    subcategory_name = Column(String(255), nullable=True)
    material_type = Column(String(255), nullable=True)
    model_name = Column(String(255), nullable=True)
    sku_code = Column(String(120), nullable=True, index=True)
    description = Column(Text, nullable=True)
    specification = Column(Text, nullable=True)
    specifications_json = Column(Text, nullable=True)
    brand = Column(String(150), nullable=True)
    vendor_name = Column(String(255), nullable=True)
    unit = Column(String(50), nullable=True)
    unit_price_paise = Column(BigInteger, nullable=True)
    gst_rate_bps = Column(Integer, nullable=True)
    gst_included = Column(Boolean, nullable=False, default=False)
    availability_status = Column(String(50), nullable=True)
    min_order_qty = Column(Integer, nullable=True)
    delivery_locations = Column(Text, nullable=True)
    source_document = Column(String(500), nullable=True)
    source_page = Column(Integer, nullable=True)
    source_row_ref = Column(String(100), nullable=True)

    extraction_confidence = Column(String(16), nullable=False, default="high")
    requires_manual_correction = Column(Boolean, nullable=False, default=False)
    extraction_warnings_json = Column(Text, nullable=True)

    # Validation is persisted so correcting/revalidating avoids a re-upload.
    validation_errors_json = Column(Text, nullable=True)
    validation_details_json = Column(Text, nullable=True)

    duplicate_flag = Column(Boolean, nullable=False, default=False)
    duplicate_reason = Column(String(255), nullable=True)
    duplicate_candidates_json = Column(Text, nullable=True)
    duplicate_action = Column(String(32), nullable=False, default="pending")
    duplicate_target_type = Column(String(64), nullable=True)
    duplicate_target_id = Column(String(64), nullable=True)

    matched_category_id = Column(String(32), nullable=True)
    matched_subcategory_id = Column(String(32), nullable=True)
    matched_material_id = Column(String(32), nullable=True)
    matched_brand_id = Column(String(32), nullable=True)
    matched_manufacturer_id = Column(String(32), nullable=True)
    matched_product_id = Column(String(32), nullable=True)
    matched_variant_id = Column(String(32), nullable=True)
    match_confidence = Column(String(16), nullable=True)
    match_details_json = Column(Text, nullable=True)
    category_proposal_id = Column(String(32), nullable=True)

    approval_status = Column(String(32), nullable=False, default="draft", index=True)
    approval_reason = Column(Text, nullable=True)
    reviewed_by = Column(String(32), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    listing_id = Column(String(32), nullable=True, index=True)
    published_at = Column(DateTime, nullable=True)
    published_entity_type = Column(String(64), nullable=True)
    published_entity_id = Column(String(64), nullable=True)


class CatalogueApprovalHistory(Base, TimestampMixin):
    __tablename__ = "catalogue_approval_history"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("cah"))
    submission_id = Column(
        String(32), ForeignKey("catalogue_submissions.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    row_id = Column(String(32), nullable=True, index=True)
    batch_id = Column(String(32), nullable=True, index=True)
    action = Column(String(64), nullable=False, index=True)
    actor_user_id = Column(String(32), nullable=True)
    actor_role = Column(String(50), nullable=True)
    reason = Column(Text, nullable=True)
    details_json = Column(Text, nullable=True)


class CatalogueCategoryProposal(Base, TimestampMixin):
    __tablename__ = "catalogue_category_proposals"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("ccp"))
    submission_id = Column(
        String(32), ForeignKey("catalogue_submissions.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    row_id = Column(String(32), nullable=True, index=True)
    proposed_name = Column(String(255), nullable=False)
    proposed_parent_name = Column(String(255), nullable=True)
    status = Column(String(32), nullable=False, default="pending", index=True)
    mapped_category_id = Column(String(32), nullable=True)
    mapped_subcategory_id = Column(String(32), nullable=True)
    reviewed_by = Column(String(32), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    review_notes = Column(Text, nullable=True)


class CataloguePublicationRecord(Base, TimestampMixin):
    __tablename__ = "catalogue_publication_records"
    __table_args__ = (
        UniqueConstraint("row_id", "entity_type", "entity_id", name="uq_catalogue_publication_entity"),
    )

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("cpb"))
    submission_id = Column(
        String(32), ForeignKey("catalogue_submissions.id", ondelete="CASCADE"),
        nullable=False, index=True,
    )
    row_id = Column(String(32), nullable=False, index=True)
    batch_id = Column(String(32), nullable=True, index=True)
    vendor_id = Column(String(32), nullable=True, index=True)
    action = Column(String(32), nullable=False, default="created")
    entity_type = Column(String(64), nullable=False)
    entity_id = Column(String(64), nullable=False)
    listing_id = Column(String(32), nullable=True)
    details_json = Column(Text, nullable=True)
    published_by = Column(String(32), nullable=True)
    published_at = Column(DateTime, nullable=True)
