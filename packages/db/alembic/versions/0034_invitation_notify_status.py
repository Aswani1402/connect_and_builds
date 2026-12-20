"""RFQ vendor invitation notification/delivery tracking

Revision ID: 0034_invitation_notify_status
Revises: 0033_vendor_gstin
Create Date: 2026-12-20 15:00:00.000000

Adds additive, nullable notification-tracking columns to
``rfq_vendor_invitations`` so builder distribution can report per-vendor
delivery state (queued/sent/delivered/failed/skipped), retry attempts, last
error and the correlated message id. Invitation lifecycle status
(invited/viewed/quoted/declined) is unchanged.

Idempotent like 0028/0033: on a fresh install 0001 ``Base.metadata.create_all``
already materialises the columns from the updated model, so guarded adds are
skipped; on an incremental 0033 -> 0034 upgrade the columns are absent and added.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0034_invitation_notify_status"
down_revision: Union[str, None] = "0033_vendor_gstin"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

TABLE = "rfq_vendor_invitations"
COLUMNS = (
    ("notify_status", sa.String(length=32)),
    ("notify_attempts", sa.Integer()),
    ("notified_at", sa.DateTime(timezone=True)),
    ("notify_error", sa.Text()),
    ("notify_message_id", sa.String(length=64)),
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
        if name == "notify_attempts":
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
