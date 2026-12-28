from datetime import datetime, timedelta, timezone
import secrets
from sqlalchemy import FetchedValue, Column, String, BigInteger, Integer, ForeignKey, Text, Date, Index, DateTime
from sqlalchemy.orm import relationship
from packages.db.models.base import Base, TimestampMixin, generate_ulid


def _new_invitation_token_nonce() -> str:
    return secrets.token_hex(32)


def _default_invitation_token_expiry() -> datetime:
    return datetime.now(timezone.utc) + timedelta(days=30)

class Project(Base, TimestampMixin):
    __tablename__ = "projects"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("prj"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    name = Column(String(255), nullable=False)
    project_code = Column(String(100), unique=True, nullable=False, index=True)
    site_address = Column(Text, nullable=False)
    town = Column(String(100), default="Nagercoil", nullable=False)
    pincode = Column(String(20), default="629001", nullable=False)
    budget_paise = Column(BigInteger, default=0, nullable=False)
    status = Column(String(50), default="active", nullable=False) # active, completed, on_hold

    organization = relationship("Organization", back_populates="projects")
    requirements = relationship("Requirement", back_populates="project", cascade="all, delete-orphan")

class Requirement(Base, TimestampMixin):
    __tablename__ = "requirements"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("req"))
    requirement_code = Column(String(100), unique=True, nullable=True, index=True)
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    project_id = Column(String(32), ForeignKey("projects.id"), nullable=False, index=True)
    title = Column(String(255), nullable=False)
    requirement_type = Column(String(32), default="material", server_default="material", nullable=False) # material | service | mixed
    source = Column(String(50), default="portal", nullable=False) # portal, amal
    external_id = Column(String(100), nullable=True, index=True) # e.g. Amal indent ID
    integration_id = Column(String(32), ForeignKey("integrations.id"), nullable=True, index=True)
    status = Column(String(50), default="draft", nullable=False) # draft, submitted, rfq_created, quoted, awarded, closed
    delivery_address = Column(Text, nullable=False)
    delivery_date = Column(Date, nullable=True)
    instructions = Column(Text, nullable=True)
    # Internal builder-identification snapshot for this requirement only.
    # Defaulted from the authenticated account at creation, editable per requirement;
    # never written back to users/organizations and never exposed to vendors/public.
    contact_name = Column(String(255), nullable=True)
    contact_phone = Column(String(50), nullable=True)
    created_by = Column(String(32), ForeignKey("users.id"), nullable=False)

    project = relationship("Project", back_populates="requirements")
    line_items = relationship("RequirementLineItem", back_populates="requirement", cascade="all, delete-orphan")
    rfqs = relationship("RFQ", back_populates="requirement", cascade="all, delete-orphan")

class RequirementLineItem(Base):
    __tablename__ = "requirement_line_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rli"))
    requirement_id = Column(String(32), ForeignKey("requirements.id"), nullable=False, index=True)
    external_item_id = Column(String(128), nullable=True)
    material_id = Column(String(32), ForeignKey("materials.id"), nullable=True, index=True)
    service_id = Column(String(32), ForeignKey("services.id"), nullable=True, index=True)
    category_id = Column(String(32), ForeignKey("material_categories.id", name="fk_requirement_category_id"), nullable=True)
    subcategory_id = Column(String(32), ForeignKey("material_subcategories.id", name="fk_requirement_subcategory_id"), nullable=True)
    service_category_id = Column(String(32), nullable=True, index=True)
    requirement_kind = Column(String(32), default="material", server_default="material", nullable=False) # material | service | equipment | labour
    material_name = Column(String(255), nullable=False)
    subcategory_name = Column(String(255), nullable=False)
    quantity = Column(BigInteger, default=1, nullable=False)
    unit = Column(String(50), default="Unit", nullable=False)
    duration_text = Column(String(150), nullable=True)
    capacity_or_workers = Column(String(150), nullable=True)
    target_price_paise = Column(BigInteger, nullable=True)
    spec_notes = Column(Text, nullable=True)

    # Optional catalogue product selection (additive; preserves historical rows)
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id"), nullable=True, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id"), nullable=True, index=True)
    product_variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id"), nullable=True, index=True)
    selected_product_label = Column(String(500), nullable=True)
    selected_variant_label = Column(String(500), nullable=True)

    requirement = relationship("Requirement", back_populates="line_items")

class RFQ(Base, TimestampMixin):
    __tablename__ = "rfqs"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rfq"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    requirement_id = Column(String(32), ForeignKey("requirements.id"), nullable=False, index=True)
    rfq_number = Column(String(100), unique=True, nullable=False, index=True)
    revision = Column(Integer, default=1, server_default="1", nullable=False)
    parent_rfq_id = Column(String(32), nullable=True)
    title = Column(String(255), nullable=True)
    status = Column(String(50), default="open", nullable=False) # open, closed, awarded, cancelled
    submission_deadline = Column(Date, nullable=True)
    submission_closes_at = Column(DateTime(timezone=True), nullable=True)
    delivery_address = Column(Text, nullable=True)
    instructions = Column(Text, nullable=True)
    eligibility_mode = Column(String(32), default="invite_only", server_default="invite_only", nullable=False) # invite_only | all_eligible
    eligibility_location = Column(String(100), nullable=True)
    comparison_window_minutes = Column(Integer, nullable=True)
    collection_generation = Column(Integer, default=1, server_default="1", nullable=False)
    collection_deadline = Column(DateTime(timezone=True), nullable=True)
    collection_original_deadline = Column(DateTime(timezone=True), nullable=True)
    collection_extended_count = Column(Integer, default=0, server_default="0", nullable=False)
    # The share capability itself is never persisted; this indexed digest resolves it.
    share_code_hash = Column(String(64), nullable=True, unique=True, index=True)

    requirement = relationship("Requirement", back_populates="rfqs")
    line_items = relationship("RFQLineItem", back_populates="rfq", cascade="all, delete-orphan",
                              order_by="(RFQLineItem.issue_order, RFQLineItem.id)")
    invitations = relationship("RFQVendorInvitation", back_populates="rfq", cascade="all, delete-orphan")
    quotes = relationship("Quote", back_populates="rfq", cascade="all, delete-orphan")
    digest_checkpoints = relationship("RFQDigestCheckpoint", back_populates="rfq", cascade="all, delete-orphan")

class RFQLineItem(Base):
    __tablename__ = "rfq_line_items"
    issue_order = Column(BigInteger, nullable=True, server_default=FetchedValue())

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rfqi"))
    rfq_id = Column(String(32), ForeignKey("rfqs.id"), nullable=False, index=True)
    requirement_line_item_id = Column(String(32), ForeignKey("requirement_line_items.id"), nullable=False, index=True)

    rfq = relationship("RFQ", back_populates="line_items")
    requirement_line_item = relationship("RequirementLineItem")

    __table_args__ = (
        Index("ix_rfqi_rfq_line_item", "rfq_id", "requirement_line_item_id", unique=True),
        Index("ix_rfqi_line_item", "requirement_line_item_id"),
    )

class RFQVendorInvitation(Base, TimestampMixin):
    __tablename__ = "rfq_vendor_invitations"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rvi"))
    rfq_id = Column(String(32), ForeignKey("rfqs.id"), nullable=False, index=True)
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    status = Column(String(50), default="invited", nullable=False) # invited, viewed, quoted, declined
    first_opened_at = Column(DateTime, nullable=True)
    first_responded_at = Column(DateTime, nullable=True)
    token_nonce = Column(String(128), nullable=False, default=_new_invitation_token_nonce)
    revoked_at = Column(DateTime(timezone=True), nullable=True)
    token_expires_at = Column(DateTime(timezone=True), nullable=False, default=_default_invitation_token_expiry)
    # Per-invitation notification/delivery tracking (additive, Stage 4).
    # Lifecycle is separate from invitation status (invited/viewed/quoted/declined).
    # notify_status: queued | sent | delivered | failed | skipped ; NULL = not dispatched.
    notify_status = Column(String(32), nullable=True)
    notify_attempts = Column(Integer, nullable=False, default=0, server_default="0")
    notified_at = Column(DateTime(timezone=True), nullable=True)
    notify_error = Column(Text, nullable=True)
    notify_message_id = Column(String(64), nullable=True)

    rfq = relationship("RFQ", back_populates="invitations")
    vendor = relationship("Vendor")

    __table_args__ = (
        Index("ix_rvi_rfq_vendor", "rfq_id", "vendor_id", unique=True),
    )


class RFQCollectionExtension(Base):
    __tablename__ = "rfq_collection_extensions"
    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rfx"))
    rfq_id = Column(String(32), ForeignKey("rfqs.id", ondelete="CASCADE"), nullable=False, index=True)
    org_id = Column(String(32), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    request_key = Column(String(128), nullable=False, unique=True)
    generation = Column(Integer, nullable=False)
    previous_deadline = Column(DateTime(timezone=True), nullable=False)
    new_deadline = Column(DateTime(timezone=True), nullable=False)
    created_at = Column(DateTime(timezone=True), nullable=False, default=lambda: datetime.now(timezone.utc))

class ActiveRFQLineItemClaim(Base):
    """
    Durable, database-level atomic claim registry.
    Enforces a strict PRIMARY KEY (unique) constraint on requirement_line_item_id.
    Prevents race conditions across distributed multi-worker processes or serverless functions
    attempting to create simultaneous open RFQs for the same requirement line item.
    """
    __tablename__ = "active_rfq_line_item_claims"

    requirement_line_item_id = Column(
        String(32),
        ForeignKey("requirement_line_items.id", ondelete="CASCADE"),
        primary_key=True,
        index=True
    )
    rfq_id = Column(
        String(32),
        ForeignKey("rfqs.id", ondelete="CASCADE"),
        nullable=False,
        index=True
    )
    created_at = Column(DateTime, default=lambda: datetime.now(timezone.utc), nullable=False)


class RFQDigestCheckpoint(Base, TimestampMixin):
    """Durable digest/final-comparison checkpoint for incremental quotation collection."""
    __tablename__ = "rfq_digest_checkpoints"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rdc"))
    org_id = Column(String(32), ForeignKey("organizations.id", ondelete="CASCADE"), nullable=False, index=True)
    integration_id = Column(String(32), ForeignKey("integrations.id", ondelete="CASCADE"), nullable=True, index=True)
    rfq_id = Column(String(32), ForeignKey("rfqs.id", ondelete="CASCADE"), nullable=False, index=True)
    stage = Column(String(16), nullable=False)  # "15" | "30" | "45" | "final"
    generation = Column(Integer, default=1, server_default="1", nullable=False)
    status = Column(String(24), default="scheduled", server_default="scheduled", nullable=False)  # scheduled | claimed | processing | delivered | failed | superseded
    sequence = Column(Integer, default=0, server_default="0", nullable=False)
    scheduled_for = Column(DateTime(timezone=True), nullable=True)
    event_id = Column(String(64), nullable=True)
    # Deterministic digest job id (whj_digest_<rfq>_g<gen>_<stage>) exceeds 32 chars.
    job_id = Column(String(128), nullable=True)
    last_quote_created_at = Column(DateTime(timezone=True), nullable=True)
    last_quote_id = Column(String(32), nullable=True)
    cumulative_count = Column(Integer, default=0, server_default="0", nullable=False)
    new_count = Column(Integer, default=0, server_default="0", nullable=False)
    revised_count = Column(Integer, nullable=True)
    attempts = Column(Integer, default=0, server_default="0", nullable=False)
    last_error = Column(Text, nullable=True)
    delivered_at = Column(DateTime(timezone=True), nullable=True)

    rfq = relationship("RFQ", back_populates="digest_checkpoints")

    __table_args__ = (
        Index("uq_rfq_digest_stage_gen", "rfq_id", "stage", "generation", unique=True),
        Index("ix_rdc_status_due", "status", "scheduled_for"),
        Index("ix_rdc_rfq_status", "rfq_id", "status"),
        Index("ix_rdc_org", "org_id"),
        Index("ix_rdc_event_id", "event_id"),
    )

