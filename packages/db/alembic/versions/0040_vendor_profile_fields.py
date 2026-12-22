"""Vendor public profile completion: business description, logo and WhatsApp contact.

Revision ID: 0040_vendor_profile_fields
Revises: 0039_quote_revision_lifecycle
Create Date: 2026-12-21 08:30:00.000000

Additive and idempotent: guarded so fresh installs where Base.metadata already
created the columns skip them, while incremental upgrades receive the columns.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0040_vendor_profile_fields"
down_revision: Union[str, None] = "0039_quote_revision_lifecycle"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

VENDOR_COLUMNS = (
    ("description", sa.Text(), {"nullable": True}),
    ("logo_url", sa.Text(), {"nullable": True}),
    ("whatsapp_number", sa.String(length=100), {"nullable": True}),
)


def _existing_vendor_columns(bind) -> set:
    insp = sa.inspect(bind)
    try:
        if not insp.has_table("vendors"):
            return set()
        return {c["name"] for c in insp.get_columns("vendors")}
    except Exception:
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    cols = _existing_vendor_columns(bind)
    if not cols:
        return
    is_pg = bind.dialect.name == "postgresql"
    for col_name, col_type, kwargs in VENDOR_COLUMNS:
        if col_name in cols:
            continue
        if is_pg:
            op.add_column("vendors", sa.Column(col_name, col_type, **kwargs))
        else:
            with op.batch_alter_table("vendors") as batch_op:
                batch_op.add_column(sa.Column(col_name, col_type, **kwargs))
        cols.add(col_name)


def downgrade() -> None:
    bind = op.get_bind()
    cols = _existing_vendor_columns(bind)
    is_pg = bind.dialect.name == "postgresql"
    for col_name, _col_type, _kwargs in reversed(VENDOR_COLUMNS):
        if col_name not in cols:
            continue
        if is_pg:
            op.drop_column("vendors", col_name)
        else:
            with op.batch_alter_table("vendors") as batch_op:
                batch_op.drop_column(col_name)
