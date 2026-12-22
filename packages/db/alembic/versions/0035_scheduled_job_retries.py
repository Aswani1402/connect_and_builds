"""Bounded automatic retries for scheduled comparison jobs

Revision ID: 0035_scheduled_job_retries
Revises: 0034_invitation_notify_status
Create Date: 2026-12-20 16:00:00.000000

Adds additive retry metadata to ``webhook_scheduled_jobs``:
``attempts`` (processing-failure counter, default 0) and ``last_error`` (most
recent failure reason). The dispatcher applies bounded backoff by pushing
``scheduled_for`` forward while a failed job stays pending, and transitions a
job to terminal ``failed`` after the maximum number of attempts. Existing rows
are preserved and backfilled to ``attempts = 0``.

Idempotent like 0033/0034: on a fresh install ``0001`` ``Base.metadata.create_all``
already materialises the columns from the updated model, so guarded adds are
skipped; on an incremental 0034 -> 0035 upgrade the columns are absent and added.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0035_scheduled_job_retries"
down_revision: Union[str, None] = "0034_invitation_notify_status"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

TABLE = "webhook_scheduled_jobs"
COLUMNS = (
    ("attempts", sa.Integer()),
    ("last_error", sa.Text()),
)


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
    for name, col_type in COLUMNS:
        if name in present:
            continue
        if name == "attempts":
            op.add_column(
                TABLE,
                sa.Column(name, col_type, nullable=False, server_default="0"),
            )
        else:
            op.add_column(TABLE, sa.Column(name, col_type, nullable=True))


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if TABLE not in _table_names(insp):
        return
    present = _existing_columns(insp, TABLE)
    for name, _ in COLUMNS:
        if name in present:
            op.drop_column(TABLE, name)
