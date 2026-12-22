"""Vendor GSTIN self-declaration column

Revision ID: 0033_vendor_gstin
Revises: 0032_extend_idempotency
Create Date: 2026-12-20 14:00:00.000000

Adds a single nullable ``gstin`` column to ``vendors`` so a public quotation
submission can capture the supplier's GST registration number without a
mandatory vendor account. Additive and nullable; legacy vendors keep working.

Idempotent like 0028: on a fresh install 0001 ``Base.metadata.create_all``
already materialises the column from the updated model, so the guarded add is
skipped; on an incremental 0032 -> 0033 upgrade the column is absent and added.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0033_vendor_gstin"
down_revision: Union[str, None] = "0032_extend_idempotency"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

TABLE = "vendors"
COLUMN = ("gstin", sa.String(length=20))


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
    if TABLE not in _table_names(insp):
        return
    present = _existing_columns(insp, TABLE)
    name, col_type = COLUMN
    if name not in present:
        op.add_column(TABLE, sa.Column(name, col_type, nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if TABLE in _table_names(insp) and "gstin" in _existing_columns(insp, TABLE):
        op.drop_column(TABLE, "gstin")
