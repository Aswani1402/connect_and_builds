"""Widen digest checkpoint/job identifier columns.

Revision ID: 0036_digest_id_lengths
Revises: 0035_scheduled_job_retries
Create Date: 2026-12-20 18:00:00.000000

Deterministic digest identifiers (``whj_digest_<rfq>_g<gen>_<stage>`` and the
linked ``rfq_digest_checkpoints.job_id``) exceed the original varchar(32)
limit (real IDs are 35+ chars; synthetic/test IDs can be longer). PostgreSQL
enforces varchar length and rejected inserts; SQLite did not. Widen the
identifier columns to varchar(128) so deterministic ids remain stable,
idempotent, and backward-compatible. Existing rows are preserved.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0036_digest_id_lengths"
down_revision: Union[str, None] = "0035_scheduled_job_retries"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

# (table, column, new_length, nullable)
TARGETS = (
    ("webhook_scheduled_jobs", "id", 128, False),
    ("rfq_digest_checkpoints", "job_id", 128, True),
)


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def _cols(insp, table: str) -> dict:
    if table not in _table_names(insp):
        return {}
    try:
        return {c["name"]: c for c in insp.get_columns(table)}
    except Exception:
        return {}


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"
    for table, col, length, nullable in TARGETS:
        cols = _cols(insp, table)
        if col not in cols:
            continue
        existing_type = cols[col].get("type")
        existing_len = getattr(existing_type, "length", None)
        if existing_len is not None and existing_len >= length:
            continue
        if is_pg:
            op.alter_column(
                table,
                col,
                existing_type=sa.String(length=existing_len or 32),
                type_=sa.String(length=length),
                existing_nullable=nullable,
            )
        else:
            with op.batch_alter_table(table) as batch_op:
                batch_op.alter_column(
                    col,
                    existing_type=sa.String(length=existing_len or 32),
                    type_=sa.String(length=length),
                    existing_nullable=nullable,
                )
        insp = sa.inspect(bind)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"
    # Narrow back only when safe (no values exceed 32). If unsafe, leave widened.
    for table, col, _length, nullable in reversed(TARGETS):
        cols = _cols(insp, table)
        if col not in cols:
            continue
        max_len = None
        try:
            max_len = bind.execute(sa.text(f"SELECT MAX(LENGTH({col})) FROM {table}")).scalar()
        except Exception:
            max_len = None
        if max_len is not None and int(max_len) > 32:
            continue
        if is_pg:
            op.alter_column(
                table,
                col,
                existing_type=sa.String(length=128),
                type_=sa.String(length=32),
                existing_nullable=nullable,
            )
        else:
            with op.batch_alter_table(table) as batch_op:
                batch_op.alter_column(
                    col,
                    existing_type=sa.String(length=128),
                    type_=sa.String(length=32),
                    existing_nullable=nullable,
                )
        insp = sa.inspect(bind)
