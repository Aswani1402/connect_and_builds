"""Procurement lifecycle completion: quote revisions/fields, PO snapshots, delivery tracking, GRN idempotency/exception.

Revision ID: 0037_procurement_lifecycle
Revises: 0036_digest_id_lengths
Create Date: 2026-12-21 10:00:00.000000

Additive and idempotent: on a fresh install 0001 ``Base.metadata.create_all``
already materialises the current models, so guarded column/table adds are
skipped; on an incremental 0036 -> 0037 upgrade they are applied.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0037_procurement_lifecycle"
down_revision: Union[str, None] = "0036_digest_id_lengths"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


ADDITIVE_COLUMNS = (
    ("quotes", "other_charges_paise", sa.BigInteger(), {"nullable": False, "server_default": "0"}),
    ("quotes", "delivery_location", sa.String(length=255), {"nullable": True}),
    ("quotes", "delivery_terms", sa.Text(), {"nullable": True}),
    ("quotes", "revision_number", sa.Integer(), {"nullable": False, "server_default": "1"}),
    ("quotes", "previous_quote_id", sa.String(length=32), {"nullable": True}),
    ("quotes", "awarded_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("quotes", "awarded_by", sa.String(length=32), {"nullable": True}),
    ("quotes", "rejected_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("quotes", "rejected_by", sa.String(length=32), {"nullable": True}),
    ("quotes", "rejection_reason", sa.Text(), {"nullable": True}),
    ("quotes", "cancelled_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("quotes", "cancellation_reason", sa.Text(), {"nullable": True}),
    ("quote_line_items", "manufacturer", sa.String(length=255), {"nullable": True}),
    ("quote_line_items", "variant", sa.String(length=255), {"nullable": True}),
    ("quote_line_items", "sku", sa.String(length=100), {"nullable": True}),
    ("quote_line_items", "remarks", sa.Text(), {"nullable": True}),
    ("quote_line_items", "material_id", sa.String(length=32), {"nullable": True}),
    ("quote_line_items", "category_id", sa.String(length=32), {"nullable": True}),
    ("quote_line_items", "subcategory_id", sa.String(length=32), {"nullable": True}),
    ("quote_line_items", "material_code", sa.String(length=64), {"nullable": True}),
    ("purchase_orders", "other_charges_paise", sa.BigInteger(), {"nullable": False, "server_default": "0"}),
    ("purchase_orders", "rfq_number", sa.String(length=100), {"nullable": True}),
    ("purchase_orders", "quote_number", sa.String(length=100), {"nullable": True}),
    ("purchase_orders", "requirement_code", sa.String(length=100), {"nullable": True}),
    ("purchase_orders", "builder_name", sa.String(length=255), {"nullable": True}),
    ("purchase_orders", "builder_contact_person", sa.String(length=255), {"nullable": True}),
    ("purchase_orders", "builder_phone", sa.String(length=100), {"nullable": True}),
    ("purchase_orders", "builder_address", sa.Text(), {"nullable": True}),
    ("purchase_orders", "builder_gstin", sa.String(length=20), {"nullable": True}),
    ("purchase_orders", "vendor_name", sa.String(length=255), {"nullable": True}),
    ("purchase_orders", "vendor_contact_person", sa.String(length=255), {"nullable": True}),
    ("purchase_orders", "vendor_phone", sa.String(length=100), {"nullable": True}),
    ("purchase_orders", "vendor_address", sa.Text(), {"nullable": True}),
    ("purchase_orders", "vendor_town", sa.String(length=100), {"nullable": True}),
    ("purchase_orders", "vendor_gstin", sa.String(length=20), {"nullable": True}),
    ("purchase_orders", "quoted_delivery_location", sa.String(length=255), {"nullable": True}),
    ("purchase_orders", "quoted_delivery_terms", sa.Text(), {"nullable": True}),
    ("purchase_orders", "quoted_delivery_timeline", sa.String(length=255), {"nullable": True}),
    ("purchase_orders", "vendor_accepted_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("purchase_orders", "vendor_rejected_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("purchase_orders", "vendor_rejected_by", sa.String(length=32), {"nullable": True}),
    ("purchase_orders", "vendor_rejection_reason", sa.Text(), {"nullable": True}),
    ("purchase_orders", "delivery_status", sa.String(length=50), {"nullable": False, "server_default": "pending"}),
    ("purchase_orders", "delivery_status_updated_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("purchase_order_items", "requirement_line_item_id", sa.String(length=32), {"nullable": True}),
    ("purchase_order_items", "material_id", sa.String(length=32), {"nullable": True}),
    ("purchase_order_items", "category_id", sa.String(length=32), {"nullable": True}),
    ("purchase_order_items", "subcategory_id", sa.String(length=32), {"nullable": True}),
    ("purchase_order_items", "material_code", sa.String(length=64), {"nullable": True}),
    ("purchase_order_items", "brand", sa.String(length=255), {"nullable": True}),
    ("purchase_order_items", "manufacturer", sa.String(length=255), {"nullable": True}),
    ("purchase_order_items", "variant", sa.String(length=255), {"nullable": True}),
    ("purchase_order_items", "sku", sa.String(length=100), {"nullable": True}),
    ("purchase_order_items", "spec_notes", sa.Text(), {"nullable": True}),
    ("goods_receipt_notes", "received_date", sa.Date(), {"nullable": True}),
    ("goods_receipt_items", "shortage_qty", sa.BigInteger(), {"nullable": False, "server_default": "0"}),
    ("goods_receipt_items", "excess_qty", sa.BigInteger(), {"nullable": False, "server_default": "0"}),
    ("goods_receipt_notes", "idempotency_key", sa.String(length=128), {"nullable": True}),
    ("goods_receipt_notes", "exception_status", sa.String(length=24), {"nullable": False, "server_default": "none"}),
    ("goods_receipt_notes", "exception_reason", sa.Text(), {"nullable": True}),
    ("goods_receipt_notes", "exception_reviewed_by", sa.String(length=32), {"nullable": True}),
    ("goods_receipt_notes", "exception_reviewed_at", sa.DateTime(timezone=True), {"nullable": True}),
    ("goods_receipt_notes", "exception_review_notes", sa.Text(), {"nullable": True}),
)

INDEXES = (
    ("ix_quotes_rfq_vendor_revision", "quotes", ["rfq_id", "vendor_id", "revision_number"], False, None),
    ("ix_quote_line_items_material_id", "quote_line_items", ["material_id"], False, None),
    ("uq_grn_po_idempotency", "goods_receipt_notes", ["purchase_order_id", "idempotency_key"], True,
     "idempotency_key IS NOT NULL"),
)

NEW_TABLES = ("purchase_order_deliveries", "purchase_order_delivery_events", "purchase_order_events")


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def _existing_columns(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    try:
        return {c["name"] for c in insp.get_columns(table)}
    except Exception:
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"

    for table, col_name, col_type, kwargs in ADDITIVE_COLUMNS:
        cols = _existing_columns(insp, table)
        if not cols or col_name in cols:
            continue
        if is_pg:
            op.add_column(table, sa.Column(col_name, col_type, **kwargs))
        else:
            with op.batch_alter_table(table) as batch_op:
                batch_op.add_column(sa.Column(col_name, col_type, **kwargs))
        insp = sa.inspect(bind)

    for index_name, table, cols, unique, where in INDEXES:
        if not _existing_columns(insp, table):
            continue
        existing_indexes = {ix["name"] for ix in insp.get_indexes(table)}
        if index_name in existing_indexes:
            continue
        try:
            idx = sa.Index(index_name, *[sa.text(c) for c in cols], unique=unique)
            if where and is_pg:
                idx = sa.Index(index_name, *cols, unique=unique, postgresql_where=sa.text(where))
            elif where:
                idx = sa.Index(index_name, *cols, unique=unique, sqlite_where=sa.text(where))
            op.create_index(index_name, table, cols, unique=unique,
                            postgresql_where=(sa.text(where) if (where and is_pg) else None),
                            sqlite_where=(sa.text(where) if (where and not is_pg) else None))
        except Exception:
            # Index creation is best-effort for legacy SQLite databases with duplicate NULL semantics.
            pass
        insp = sa.inspect(bind)

    if not all(t in _table_names(insp) for t in NEW_TABLES):
        from packages.db.models.base import Base
        import packages.db.models  # noqa: F401  (register all tables)
        for table_name in NEW_TABLES:
            tbl = Base.metadata.tables.get(table_name)
            if tbl is not None and not insp.has_table(table_name):
                tbl.create(bind=bind, checkfirst=True)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    for table_name in reversed(NEW_TABLES):
        if insp.has_table(table_name):
            op.drop_table(table_name)
    for index_name, table, _cols, _unique, _where in reversed(INDEXES):
        try:
            existing = {ix["name"] for ix in insp.get_indexes(table)}
            if index_name in existing:
                op.drop_index(index_name, table_name=table)
        except Exception:
            pass
    for table, col_name, col_type, kwargs in reversed(ADDITIVE_COLUMNS):
        cols = _existing_columns(insp, table)
        if cols and col_name in cols:
            if bind.dialect.name == "postgresql":
                op.drop_column(table, col_name)
            else:
                with op.batch_alter_table(table) as batch_op:
                    batch_op.drop_column(col_name)
