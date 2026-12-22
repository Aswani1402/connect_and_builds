"""webhook delivery + scheduled job atomic claim/lease fields (28H-A)

Revision ID: 0026_webhook_claims
Revises: 0025_auth_security
Create Date: 2026-12-16 16:00:00.000000

Additive, nullable/defaulted queue-claim columns so multiple workers / overlapping
scheduled jobs cannot own the same active delivery or job, and expired leases can be
reclaimed. No historical migration is rewritten; safe downgrade drops only the new
columns/indexes.
"""
from alembic import op
import sqlalchemy as sa

revision = "0026_webhook_claims"
down_revision = "0025_auth_security"
branch_labels = None
depends_on = None

DELIVERY_TABLE = "webhook_deliveries"
JOB_TABLE = "webhook_scheduled_jobs"

_CLAIM_COLUMNS = (
    ("claim_id", sa.String(length=64), True, None),
    ("locked_by", sa.String(length=64), True, None),
    ("locked_at", sa.DateTime(), True, None),
    ("lease_expires_at", sa.DateTime(), True, None),
    ("lease_version", sa.Integer(), False, "0"),
)


def _add_claim_columns(table_name: str) -> None:
    for name, col_type, nullable, server_default in _CLAIM_COLUMNS:
        op.add_column(
            table_name,
            sa.Column(name, col_type, nullable=nullable, server_default=server_default),
        )


def _drop_claim_columns(table_name: str) -> None:
    for name, *_ in _CLAIM_COLUMNS:
        op.drop_column(table_name, name)


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def _existing_columns(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    return {c["name"] for c in insp.get_columns(table)}


def _existing_index_names(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    return {i["name"] for i in insp.get_indexes(table)}


def upgrade() -> None:
    # Idempotent on both fresh installs (0001 metadata create_all already includes
    # current columns) and incremental upgrades from 0025 (columns absent). Mirrors
    # the inspector-guard pattern used by migrations 0009 and 0024.
    bind = op.get_bind()
    insp = sa.inspect(bind)
    tables = _table_names(insp)

    for table in (DELIVERY_TABLE, JOB_TABLE):
        if table not in tables:
            continue
        present = _existing_columns(insp, table)
        for name, col_type, nullable, server_default in _CLAIM_COLUMNS:
            if name in present:
                continue
            op.add_column(
                table,
                sa.Column(name, col_type, nullable=nullable, server_default=server_default),
            )

    index_plan = (
        (DELIVERY_TABLE, "ix_whd_claim_id", "claim_id"),
        (DELIVERY_TABLE, "ix_whd_lease_expires_at", "lease_expires_at"),
        (JOB_TABLE, "ix_whj_claim_id", "claim_id"),
        (JOB_TABLE, "ix_whj_lease_expires_at", "lease_expires_at"),
    )
    for table, index_name, column in index_plan:
        if table not in tables:
            continue
        if index_name in _existing_index_names(insp, table):
            continue
        op.create_index(index_name, table, [column])


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    for table, index_name in (
        (JOB_TABLE, "ix_whj_lease_expires_at"),
        (JOB_TABLE, "ix_whj_claim_id"),
        (DELIVERY_TABLE, "ix_whd_lease_expires_at"),
        (DELIVERY_TABLE, "ix_whd_claim_id"),
    ):
        if index_name in _existing_index_names(insp, table):
            op.drop_index(index_name, table_name=table)
    for table in (JOB_TABLE, DELIVERY_TABLE):
        present = _existing_columns(insp, table)
        for name, *_ in _CLAIM_COLUMNS:
            if name in present:
                op.drop_column(table, name)
