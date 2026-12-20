"""Extension idempotency/history table and persisted quote outcome.

Revision ID: 0031_extension_idempotency_outcome
Revises: 0030_collection_extension
Create Date: 2026-12-19 21:00:00.000000

ORM models (added independently in packages/db/models) introduced two objects
that the incremental Alembic chain did not yet create:

* ``rfq_collection_extensions`` -- per-generation collection-extension history
  and idempotency. ``request_key`` is unique so a retried extension request
  cannot create a second generation/deadline record; each row snapshots the
  previous and new deadline for a generation.
* ``quotes.submission_outcome`` -- persisted quotation submission result
  (``created`` / ``revised`` / ``unchanged``) used by the integration event
  layer instead of inferring the outcome from request payload fields.

This migration is the additive Alembic counterpart to those ORM changes so an
incremental PostgreSQL upgrade (0021 -> head) produces the same schema that a
fresh ``Base.metadata.create_all`` install already materialises. It does not
modify the ORM models, the 0030 extension function, or any existing row.

Idempotent like 0026/0027/0029/0030: on a fresh install the objects already
exist from metadata create_all and the guarded creates are skipped; on an
incremental upgrade they are added. Downgrade drops only what this migration
introduces.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0031_extension_outcome"
down_revision: Union[str, None] = "0030_collection_extension"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

EXT_TABLE = "rfq_collection_extensions"
QUOTES_TABLE = "quotes"
OUTCOME_COLUMN = "submission_outcome"


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def _columns(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    return {c["name"] for c in insp.get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"
    tables = _table_names(insp)

    # 1. Persisted quotation outcome column (Objective A). Additive/nullable.
    quote_cols = _columns(insp, QUOTES_TABLE)
    if quote_cols and OUTCOME_COLUMN not in quote_cols:
        op.add_column(
            QUOTES_TABLE,
            sa.Column(OUTCOME_COLUMN, sa.String(length=16), nullable=True),
        )

    # 2. Extension idempotency + per-generation deadline history.
    if EXT_TABLE not in tables:
        op.create_table(
            EXT_TABLE,
            sa.Column("id", sa.String(length=32), primary_key=True),
            sa.Column(
                "rfq_id",
                sa.String(length=32),
                sa.ForeignKey("rfqs.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column(
                "org_id",
                sa.String(length=32),
                sa.ForeignKey("organizations.id", ondelete="CASCADE"),
                nullable=False,
            ),
            sa.Column("request_key", sa.String(length=128), nullable=False),
            sa.Column("generation", sa.Integer(), nullable=False),
            sa.Column("previous_deadline", sa.DateTime(timezone=True), nullable=False),
            sa.Column("new_deadline", sa.DateTime(timezone=True), nullable=False),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False),
        )
        # Follow the 0027 convention: explicit named indexes rather than inline
        # unique/index flags, so incremental PG and fresh create_all both work.
        op.create_index(
            "ix_rfq_collection_extensions_rfq_id", EXT_TABLE, ["rfq_id"], unique=False
        )
        op.create_index(
            "ix_rfq_collection_extensions_org_id", EXT_TABLE, ["org_id"], unique=False
        )
        op.create_index(
            "uq_rfq_collection_extensions_request_key",
            EXT_TABLE,
            ["request_key"],
            unique=True,
        )


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"
    tables = _table_names(insp)

    if EXT_TABLE in tables:
        # Dropping the table also removes its indexes, unique constraint and FKs.
        op.drop_table(EXT_TABLE)

    quote_cols = _columns(insp, QUOTES_TABLE)
    if OUTCOME_COLUMN in quote_cols:
        if is_pg:
            op.drop_column(QUOTES_TABLE, OUTCOME_COLUMN)
        else:
            with op.batch_alter_table(QUOTES_TABLE) as batch_op:
                batch_op.drop_column(OUTCOME_COLUMN)
