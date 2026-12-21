"""Add vendor business profile display fields after procurement lifecycle columns.

Revision ID: 0038_vendor_profile_fields
Revises: 0037_procurement_lifecycle
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0038_vendor_profile_fields"
down_revision: Union[str, None] = "0037_procurement_lifecycle"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

VENDOR_COLUMNS = (
    ("description", sa.Text(), {"nullable": True}),
    ("logo_url", sa.Text(), {"nullable": True}),
    ("whatsapp_number", sa.String(length=100), {"nullable": True}),
)


def _existing_columns(bind) -> set[str]:
    inspector = sa.inspect(bind)
    if not inspector.has_table("vendors"):
        return set()
    return {column["name"] for column in inspector.get_columns("vendors")}


def upgrade() -> None:
    bind = op.get_bind()
    columns = _existing_columns(bind)
    for name, column_type, kwargs in VENDOR_COLUMNS:
        if name in columns:
            continue
        if bind.dialect.name == "postgresql":
            op.add_column("vendors", sa.Column(name, column_type, **kwargs))
        else:
            with op.batch_alter_table("vendors") as batch_op:
                batch_op.add_column(sa.Column(name, column_type, **kwargs))
        columns.add(name)


def downgrade() -> None:
    bind = op.get_bind()
    columns = _existing_columns(bind)
    for name, _column_type, _kwargs in reversed(VENDOR_COLUMNS):
        if name not in columns:
            continue
        if bind.dialect.name == "postgresql":
            op.drop_column("vendors", name)
        else:
            with op.batch_alter_table("vendors") as batch_op:
                batch_op.drop_column(name)
