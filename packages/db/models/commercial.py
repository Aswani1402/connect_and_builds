import sqlalchemy as sa
from sqlalchemy import Column, String, BigInteger, Integer, ForeignKey, Text, Date, DateTime, Index
from sqlalchemy.orm import relationship
from packages.db.models.base import Base, TimestampMixin, generate_ulid

class Quote(Base, TimestampMixin):
    __tablename__ = "quotes"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("qte"))
    rfq_id = Column(String(32), ForeignKey("rfqs.id"), nullable=False, index=True)
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    quote_number = Column(String(100), unique=True, nullable=False, index=True)
    status = Column(String(50), default="submitted", nullable=False) # draft, submitted, awarded, rejected
    
    # Financial fields in integer paise
    subtotal_paise = Column(BigInteger, default=0, nullable=False)
    tax_paise = Column(BigInteger, default=0, nullable=False)
    delivery_paise = Column(BigInteger, default=0, nullable=False)
    total_paise = Column(BigInteger, default=0, nullable=False)

    valid_until = Column(Date, nullable=True)
    delivery_timeline = Column(String(255), nullable=True)
    payment_terms = Column(String(255), nullable=True)
    notes = Column(Text, nullable=True)
    submission_fingerprint = Column(String(64), nullable=True)
    submission_outcome = Column(String(16), nullable=True)

    revision_number = Column(Integer, default=1, server_default="1", nullable=False)
    previous_quote_id = Column(String(32), nullable=True, index=True)

    __table_args__ = (
        Index(
            "uq_quotes_rfq_vendor_fingerprint",
            "rfq_id",
            "vendor_id",
            "submission_fingerprint",
            unique=True,
            postgresql_where=sa.text(
                "submission_fingerprint IS NOT NULL AND lower(coalesce(status, '')) NOT IN ('rejected', 'cancelled', 'withdrawn')"
            ),
        ),
        Index("ix_quotes_rfq_vendor_revision", "rfq_id", "vendor_id", "revision_number"),
    )

    rfq = relationship("RFQ", back_populates="quotes")
    vendor = relationship("Vendor")
    line_items = relationship("QuoteLineItem", back_populates="quote", cascade="all, delete-orphan")

class QuoteLineItem(Base):
    __tablename__ = "quote_line_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("qli"))
    quote_id = Column(String(32), ForeignKey("quotes.id"), nullable=False, index=True)
    requirement_line_item_id = Column(String(32), ForeignKey("requirement_line_items.id"), nullable=True, index=True)
    material_name = Column(String(255), nullable=False)
    brand = Column(String(255), nullable=True)
    quantity = Column(BigInteger, default=1, nullable=False)
    unit = Column(String(50), default="Unit", nullable=False)
    # Optional catalogue product selection (additive)
    material_id = Column(String(32), ForeignKey("materials.id"), nullable=True, index=True)
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id"), nullable=True, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id"), nullable=True, index=True)
    product_variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id"), nullable=True, index=True)
    selected_product_label = Column(String(500), nullable=True)
    selected_variant_label = Column(String(500), nullable=True)
    
    # Financial calculation fields (Integer paise)
    unit_price_paise = Column(BigInteger, default=0, nullable=False)
    tax_rate_bps = Column(Integer, default=0, nullable=False) # e.g. 0, 500, 1200, 1800, 2800 basis points
    tax_basis_paise = Column(BigInteger, default=0, nullable=False) # Taxable value
    tax_source = Column(String(100), default="vendor_declared", nullable=False) # vendor_declared, exempt, zero_rated, custom
    tax_notes = Column(Text, nullable=True)
    tax_paise = Column(BigInteger, default=0, nullable=False)
    total_paise = Column(BigInteger, default=0, nullable=False)

    quote = relationship("Quote", back_populates="line_items")

    __table_args__ = (
        Index(
            "uq_quote_line_items_quote_rli",
            "quote_id",
            "requirement_line_item_id",
            unique=True,
            postgresql_where=sa.text("requirement_line_item_id IS NOT NULL"),
        ),
    )

class DocumentCounter(Base, TimestampMixin):
    __tablename__ = "document_counters"

    counter_key = Column(String(100), primary_key=True)
    last_value = Column(BigInteger, default=0, nullable=False)

class PurchaseOrder(Base, TimestampMixin):
    __tablename__ = "purchase_orders"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("po"))
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    project_id = Column(String(32), ForeignKey("projects.id"), nullable=False, index=True)
    rfq_id = Column(String(32), ForeignKey("rfqs.id"), nullable=False, index=True)
    quote_id = Column(String(32), ForeignKey("quotes.id"), nullable=False, index=True)
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    po_number = Column(String(100), unique=True, nullable=False, index=True)
    status = Column(String(50), default="issued", nullable=False) # pending_approval, issued, acknowledged, part_delivered, delivered, cancelled
    approval_status = Column(String(32), default="not_required", server_default="not_required", nullable=False) # not_required, pending, approved
    required_approvals = Column(Integer, default=0, server_default="0", nullable=False)
    revision = Column(Integer, default=1, server_default="1", nullable=False)

    # Financial fields in integer paise
    subtotal_paise = Column(BigInteger, default=0, nullable=False)
    tax_paise = Column(BigInteger, default=0, nullable=False)
    delivery_paise = Column(BigInteger, default=0, nullable=False)
    total_paise = Column(BigInteger, default=0, nullable=False)

    delivery_date = Column(Date, nullable=True)
    expected_delivery_date = Column(Date, nullable=True)
    delivery_schedule_notes = Column(Text, nullable=True)
    acknowledged_at = Column(DateTime(timezone=True), nullable=True)
    acknowledged_by = Column(String(32), ForeignKey("users.id"), nullable=True)
    cancelled_at = Column(DateTime(timezone=True), nullable=True)
    cancellation_reason = Column(Text, nullable=True)
    delivery_address = Column(Text, nullable=False)
    payment_terms = Column(String(255), nullable=True)
    notes = Column(Text, nullable=True)
    pdf_url = Column(String(500), nullable=True)
    created_by = Column(String(32), ForeignKey("users.id"), nullable=False)

    vendor = relationship("Vendor")
    items = relationship("PurchaseOrderItem", back_populates="purchase_order", cascade="all, delete-orphan")
    grns = relationship("GoodsReceiptNote", back_populates="purchase_order", cascade="all, delete-orphan")
    invoices = relationship("POInvoice", back_populates="purchase_order", cascade="all, delete-orphan")
    payments = relationship("POPayment", back_populates="purchase_order", cascade="all, delete-orphan")

    __table_args__ = (
        Index("uq_purchase_orders_quote_id", "quote_id", unique=True),
    )

class PurchaseOrderApproval(Base, TimestampMixin):
    __tablename__ = "purchase_order_approvals"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("poa"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id", ondelete="CASCADE"), nullable=False, index=True)
    approver_user_id = Column(String(32), ForeignKey("users.id"), nullable=False, index=True)
    approval_level = Column(Integer, default=1, nullable=False)
    decision = Column(String(20), default="approved", nullable=False)  # approved | rejected
    reason = Column(Text, nullable=True)

    __table_args__ = (
        Index("uq_po_approval_user", "purchase_order_id", "approver_user_id", unique=True),
    )


class PurchaseOrderRevision(Base, TimestampMixin):
    __tablename__ = "purchase_order_revisions"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("por"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id", ondelete="CASCADE"), nullable=False, index=True)
    revision_number = Column(Integer, nullable=False)
    status = Column(String(32), default="approved", nullable=False)  # approved | pending_approval | rejected
    reason = Column(Text, nullable=True)
    snapshot_json = Column(Text, nullable=False)
    created_by = Column(String(32), ForeignKey("users.id"), nullable=True)
    approved_by = Column(String(32), ForeignKey("users.id"), nullable=True)
    approved_at = Column(DateTime(timezone=True), nullable=True)

    __table_args__ = (
        Index("uq_po_revision_number", "purchase_order_id", "revision_number", unique=True),
    )


class PurchaseOrderItem(Base):
    __tablename__ = "purchase_order_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("poi"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id"), nullable=False, index=True)
    quote_line_item_id = Column(String(32), nullable=True)
    material_name = Column(String(255), nullable=False)
    quantity = Column(BigInteger, default=1, nullable=False)
    unit = Column(String(50), default="Unit", nullable=False)
    # Optional catalogue product selection (additive)
    material_id = Column(String(32), ForeignKey("materials.id"), nullable=True, index=True)
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id"), nullable=True, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id"), nullable=True, index=True)
    product_variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id"), nullable=True, index=True)
    selected_product_label = Column(String(500), nullable=True)
    selected_variant_label = Column(String(500), nullable=True)
    unit_price_paise = Column(BigInteger, default=0, nullable=False)
    tax_rate_bps = Column(Integer, default=0, nullable=False)
    tax_basis_paise = Column(BigInteger, default=0, nullable=False)
    tax_source = Column(String(100), default="vendor_declared", nullable=False)
    tax_notes = Column(Text, nullable=True)
    tax_paise = Column(BigInteger, default=0, nullable=False)
    total_paise = Column(BigInteger, default=0, nullable=False)

    purchase_order = relationship("PurchaseOrder", back_populates="items")


class GoodsReceiptNote(Base, TimestampMixin):
    __tablename__ = "goods_receipt_notes"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("grn"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id"), nullable=False, index=True)
    org_id = Column(String(32), ForeignKey("organizations.id"), nullable=False, index=True)
    grn_number = Column(String(100), nullable=False)
    delivery_challan_no = Column(String(100), nullable=True)
    received_by = Column(String(32), ForeignKey("users.id"), nullable=False)
    received_at = Column(DateTime(timezone=True), nullable=False)
    notes = Column(Text, nullable=True)

    purchase_order = relationship("PurchaseOrder", back_populates="grns")
    items = relationship("GoodsReceiptItem", back_populates="grn", cascade="all, delete-orphan")

    __table_args__ = (
        Index("uq_grn_po_number", "purchase_order_id", "grn_number", unique=True),
    )


class GoodsReceiptItem(Base):
    __tablename__ = "goods_receipt_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("gri"))
    grn_id = Column(String(32), ForeignKey("goods_receipt_notes.id"), nullable=False, index=True)
    purchase_order_item_id = Column(String(32), ForeignKey("purchase_order_items.id"), nullable=False, index=True)
    received_qty = Column(BigInteger, nullable=False)
    accepted_qty = Column(BigInteger, nullable=False)
    rejected_qty = Column(BigInteger, default=0, nullable=False)
    damaged_qty = Column(BigInteger, default=0, nullable=False)
    remarks = Column(Text, nullable=True)

    grn = relationship("GoodsReceiptNote", back_populates="items")


class POInvoice(Base, TimestampMixin):
    __tablename__ = "po_invoices"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("inv"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id"), nullable=False, index=True)
    vendor_id = Column(String(32), ForeignKey("vendors.id"), nullable=False, index=True)
    invoice_number = Column(String(100), nullable=False)
    invoice_date = Column(Date, nullable=True)
    amount_paise = Column(BigInteger, nullable=False)
    status = Column(String(50), default="submitted", nullable=False)  # submitted, approved, rejected, paid
    submitted_by = Column(String(32), ForeignKey("users.id"), nullable=False)
    reviewed_by = Column(String(32), ForeignKey("users.id"), nullable=True)
    reviewed_at = Column(DateTime(timezone=True), nullable=True)
    notes = Column(Text, nullable=True)

    purchase_order = relationship("PurchaseOrder", back_populates="invoices")

    __table_args__ = (
        Index("uq_po_invoice_number", "purchase_order_id", "invoice_number", unique=True),
    )


class POPayment(Base, TimestampMixin):
    __tablename__ = "po_payments"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("pay"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id"), nullable=False, index=True)
    invoice_id = Column(String(32), ForeignKey("po_invoices.id"), nullable=True, index=True)
    payment_reference = Column(String(150), nullable=False)
    payment_mode = Column(String(50), default="bank_transfer", nullable=False)
    amount_paise = Column(BigInteger, nullable=False)
    paid_at = Column(DateTime(timezone=True), nullable=False)
    recorded_by = Column(String(32), ForeignKey("users.id"), nullable=False)
    notes = Column(Text, nullable=True)

    purchase_order = relationship("PurchaseOrder", back_populates="payments")

    __table_args__ = (
        Index("uq_po_payment_ref", "purchase_order_id", "payment_reference", unique=True),
    )
