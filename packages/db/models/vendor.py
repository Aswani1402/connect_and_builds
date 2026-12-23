import sqlalchemy as sa
from sqlalchemy import Column, String, Boolean, Integer, BigInteger, DateTime, ForeignKey, Text, Index
from sqlalchemy.orm import relationship
from packages.db.models.base import Base, TimestampMixin, generate_ulid

class Vendor(Base, TimestampMixin):
    __tablename__ = "vendors"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vnd"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=True, index=True)
    name = Column(String(255), nullable=False, index=True)
    phone = Column(String(100), nullable=False)
    contact_person = Column(String(255), nullable=True)
    gstin = Column(String(20), nullable=True)
    address = Column(Text, nullable=True)
    raw_town = Column(String(100), nullable=True)
    town = Column(String(100), nullable=False, index=True)
    pincode = Column(String(20), nullable=False, index=True)
    district = Column(String(100), default="Kanyakumari", nullable=False)
    state = Column(String(100), default="Tamil Nadu", nullable=False)
    products_summary = Column(Text, nullable=True)
    description = Column(Text, nullable=True)
    logo_url = Column(Text, nullable=True)
    whatsapp_number = Column(String(100), nullable=True)
    source_url = Column(String(500), nullable=True)
    verification_status = Column(String(50), default="unverified", nullable=False) # unverified, pending, verified, rejected
    trust_level = Column(String(50), default="unverified", server_default="unverified", nullable=False, index=True) # unverified, basic, trusted, preferred
    is_verified = Column(Boolean, default=False, nullable=False)
    whatsapp_opt_in = Column(Boolean, default=False, nullable=False)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    is_public_directory = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    lead_origin = Column(String(100), nullable=True)
    duplicate_review_status = Column(String(50), nullable=True)
    claimed_by_user_id = Column(String(32), nullable=True)
    claimed_at = Column(DateTime, nullable=True)

    categories = relationship("VendorCategoryMapping", back_populates="vendor", cascade="all, delete-orphan")
    aliases = relationship("VendorAlias", back_populates="vendor", cascade="all, delete-orphan")
    verifications = relationship("VendorVerification", back_populates="vendor", cascade="all, delete-orphan")
    material_mappings = relationship("VendorMaterialMapping", back_populates="vendor", cascade="all, delete-orphan")
    service_mappings = relationship("VendorServiceMapping", back_populates="vendor", cascade="all, delete-orphan")
    product_listings = relationship("VendorProductListing", back_populates="vendor", cascade="all, delete-orphan")

    __table_args__ = (
        Index("uq_vendors_org_id", "org_id", unique=True),
    )

class VendorAlias(Base, TimestampMixin):
    __tablename__ = "vendor_aliases"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vna"))
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    vendor_name = Column(String(255), nullable=False, index=True)
    alias_target = Column(String(255), nullable=False) # Cross-reference alias string e.g. "MEP & Building Services / Electrical cables..."
    category_name = Column(String(255), nullable=True) # Source category
    subcategory_name = Column(String(255), nullable=True) # Source subcategory

    vendor = relationship("Vendor", back_populates="aliases")

    __table_args__ = (
        Index("ix_vna_vendor_target", "vendor_id", "alias_target"),
    )

class VendorCategoryMapping(Base):
    __tablename__ = "vendor_categories"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vcm"))
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    category_name = Column(String(255), nullable=False, index=True)
    subcategory_name = Column(String(255), nullable=False, index=True)

    vendor = relationship("Vendor", back_populates="categories")

    __table_args__ = (
        Index("ix_vcm_vendor_subcat", "vendor_id", "subcategory_name", unique=True),
    )

class VendorVerification(Base, TimestampMixin):
    __tablename__ = "vendor_verifications"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vvr"))
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    status = Column(String(50), default="pending", nullable=False) # pending, approved, rejected
    document_type = Column(String(100), nullable=True) # gst_cert, trade_license, electricity_bill
    document_url = Column(String(500), nullable=True)
    requested_by = Column(String(32), nullable=True) # user_id
    reviewed_by = Column(String(32), nullable=True) # user_id
    reviewed_at = Column(DateTime, nullable=True)
    reviewer_notes = Column(Text, nullable=True)
    rejection_reason = Column(Text, nullable=True)
    # Additive self-verification evidence (0047)
    business_name = Column(String, nullable=True)
    business_address = Column(String, nullable=True)
    gstin = Column(String, nullable=True)
    evidence_json = Column(Text, nullable=True)
    source = Column(String, nullable=True)  # admin|vendor_self|system
    auto_verified = Column(Boolean, default=False, nullable=False)

    vendor = relationship("Vendor", back_populates="verifications")


class VendorMaterialMapping(Base, TimestampMixin):
    __tablename__ = "vendor_materials"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vmm"))
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False, index=True)
    material_id = Column(String(32), ForeignKey("materials.id", ondelete="CASCADE"), nullable=False, index=True)
    mapping_status = Column(String(50), default="candidate", nullable=False) # candidate, verified, rejected
    mapping_source = Column(String(100), nullable=True) # directory_import, admin_approved, vendor_declared
    vendor_unit = Column(String(50), nullable=True)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    notes = Column(Text, nullable=True)
    # Review audit trail
    reviewed_by = Column(String(32), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    reviewer_notes = Column(Text, nullable=True)
    rejection_reason = Column(Text, nullable=True) # required when status changes to "rejected"

    vendor = relationship("Vendor", back_populates="material_mappings")

    __table_args__ = (
        Index("ix_vmm_vendor_material", "vendor_id", "material_id", unique=True),
    )


class VendorServiceMapping(Base, TimestampMixin):
    __tablename__ = "vendor_services"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vsm"))
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False, index=True)
    service_id = Column(String(32), ForeignKey("services.id", ondelete="CASCADE"), nullable=False, index=True)
    mapping_status = Column(String(50), default="candidate", nullable=False) # candidate, verified, rejected
    mapping_source = Column(String(100), nullable=True) # directory_import, admin_approved, vendor_declared
    service_unit = Column(String(50), nullable=True)
    service_area = Column(String(255), nullable=True)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    notes = Column(Text, nullable=True)
    # Review audit trail
    reviewed_by = Column(String(32), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    reviewer_notes = Column(Text, nullable=True)
    rejection_reason = Column(Text, nullable=True) # required when status changes to "rejected"

    vendor = relationship("Vendor", back_populates="service_mappings")

    __table_args__ = (
        Index("ix_vsm_vendor_service", "vendor_id", "service_id", unique=True),
    )


class VendorProductListing(Base, TimestampMixin):
    __tablename__ = "vendor_product_listings"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vpl"))
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False, index=True)
    material_id = Column(String(32), ForeignKey("materials.id", ondelete="SET NULL"), nullable=True, index=True)
    product_name = Column(String(255), nullable=False)
    brand = Column(String(150), nullable=True)
    specification = Column(Text, nullable=True)
    unit = Column(String(50), default="Unit", nullable=False)
    unit_price_paise = Column(BigInteger, nullable=True)
    gst_rate_bps = Column(Integer, nullable=True)
    gst_included = Column(Boolean, default=False, server_default=sa.false(), nullable=False)
    availability_status = Column(String(50), default="in_stock", nullable=False) # in_stock, made_to_order, limited, out_of_stock
    min_order_qty = Column(Integer, nullable=True)
    delivery_locations = Column(Text, nullable=True) # JSON array string of towns/areas
    listing_status = Column(String(50), default="pending_review", nullable=False, index=True) # pending_review, approved, rejected
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)
    reviewed_by = Column(String(32), nullable=True)
    reviewed_at = Column(DateTime, nullable=True)
    review_notes = Column(Text, nullable=True)
    import_batch_id = Column(String(32), nullable=True, index=True)

    vendor = relationship("Vendor", back_populates="product_listings")

    __table_args__ = (
        Index("ix_vpl_vendor_active", "vendor_id", "is_active"),
        Index("ix_vpl_material_status", "material_id", "listing_status"),
    )


class VendorImportBatch(Base, TimestampMixin):
    __tablename__ = "vendor_import_batches"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vib"))
    vendor_id = Column(String(32), ForeignKey("vendors.id", ondelete="CASCADE"), nullable=False, index=True)
    uploaded_by_user_id = Column(String(32), nullable=True)
    filename = Column(String(255), nullable=False)
    file_type = Column(String(16), nullable=False) # csv | xlsx | xls | pdf
    file_size_bytes = Column(Integer, nullable=False)
    status = Column(String(32), default="preview", nullable=False, index=True) # preview | confirmed | cancelled | failed
    total_rows = Column(Integer, default=0, nullable=False)
    valid_rows = Column(Integer, default=0, nullable=False)
    invalid_rows = Column(Integer, default=0, nullable=False)
    confirmed_rows = Column(Integer, default=0, nullable=False)
    confirmed_at = Column(DateTime, nullable=True)
    error_summary = Column(Text, nullable=True)
    # Private object-storage metadata.  The object key is never a public URL;
    # access is granted only through an ownership-checked signed-URL endpoint.
    storage_key = Column(String(512), nullable=True, index=True)
    storage_backend = Column(String(32), nullable=True)
    storage_content_type = Column(String(255), nullable=True)
    storage_size_bytes = Column(Integer, nullable=True)

    rows = relationship("VendorImportRow", back_populates="batch", cascade="all, delete-orphan")


class VendorImportRow(Base, TimestampMixin):
    __tablename__ = "vendor_import_rows"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("vir"))
    batch_id = Column(String(32), ForeignKey("vendor_import_batches.id", ondelete="CASCADE"), nullable=False, index=True)
    row_number = Column(Integer, nullable=False)
    raw_json = Column(Text, nullable=False)
    product_name = Column(String(255), nullable=True)
    brand = Column(String(150), nullable=True)
    specification = Column(Text, nullable=True)
    unit = Column(String(50), nullable=True)
    unit_price_paise = Column(BigInteger, nullable=True)
    gst_rate_bps = Column(Integer, nullable=True)
    gst_included = Column(Boolean, default=False, server_default=sa.false(), nullable=False)
    availability_status = Column(String(50), default="in_stock", nullable=False)
    min_order_qty = Column(Integer, nullable=True)
    delivery_locations = Column(Text, nullable=True)
    suggested_material_id = Column(String(32), nullable=True)
    suggested_material_name = Column(String(255), nullable=True)
    match_confidence = Column(String(32), nullable=True) # exact | fuzzy | unmatched
    duplicate_flag = Column(Boolean, default=False, server_default=sa.false(), nullable=False)
    duplicate_reason = Column(String(255), nullable=True)
    validation_errors = Column(Text, nullable=True) # JSON array string
    row_status = Column(String(32), default="pending", nullable=False, index=True) # ready | error | rejected | published

    batch = relationship("VendorImportBatch", back_populates="rows")
