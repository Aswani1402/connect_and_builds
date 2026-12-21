"""Quotation revision history: revision number and previous quote link.

Revision ID: 0039_quote_revision_lifecycle
Revises: 0038_catalogue_upload_workflow
Create Date: 2026-12-21 09:30:00.000000

Additive and idempotent: every revision is an immutable Quote row linked to
the quote it supersedes.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0039_quote_revision_lifecycle"
down_revision: Union[str, None] = "0038_catalogue_upload_workflow"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

QUOTE_COLUMNS = (
    ("revision_number", sa.Integer(), {"nullable": False, "server_default": "1"}),
    ("previous_quote_id", sa.String(length=32), {"nullable": True}),
)


def _existing_quote_columns(bind) -> set:
    insp = sa.inspect(bind)
    try:
        if not insp.has_table("quotes"):
            return set()
        return {c["name"] for c in insp.get_columns("quotes")}
    except Exception:
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    cols = _existing_quote_columns(bind)
    if not cols:
        return
    is_pg = bind.dialect.name == "postgresql"
    for col_name, col_type, kwargs in QUOTE_COLUMNS:
        if col_name in cols:
            continue
        if is_pg:
            op.add_column("quotes", sa.Column(col_name, col_type, **kwargs))
        else:
            with op.batch_alter_table("quotes") as batch_op:
                batch_op.add_column(sa.Column(col_name, col_type, **kwargs))
        cols.add(col_name)

    insp = sa.inspect(bind)
    existing_indexes = {ix["name"] for ix in insp.get_indexes("quotes")}
    if "ix_quotes_rfq_vendor_revision" not in existing_indexes:
        op.create_index(
            "ix_quotes_rfq_vendor_revision",
            "quotes",
            ["rfq_id", "vendor_id", "revision_number"],
            unique=False,
        )


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if not insp.has_table("quotes"):
        return
    existing_indexes = {ix["name"] for ix in insp.get_indexes("quotes")}
    if "ix_quotes_rfq_vendor_revision" in existing_indexes:
        op.drop_index("ix_quotes_rfq_vendor_revision", table_name="quotes")
    cols = _existing_quote_columns(bind)
    is_pg = bind.dialect.name == "postgresql"
    for col_name, _col_type, _kwargs in reversed(QUOTE_COLUMNS):
        if col_name not in cols:
            continue
        if is_pg:
            op.drop_column("quotes", col_name)
        else:
            with op.batch_alter_table("quotes") as batch_op:
                batch_op.drop_column(col_name)
