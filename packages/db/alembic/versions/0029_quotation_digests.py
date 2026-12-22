"""Incremental quotation digest checkpoints, collection deadlines and extensions.

Revision ID: 0029_quotation_digests
Revises: 0028_requirement_builder_contact
Create Date: 2026-12-19 18:00:00.000000

Adds durable state for the API-created RFQ quotation collection lifecycle:

* ``rfq_digest_checkpoints`` -- one row per (rfq, stage) tracking scheduled /
  claimed / processing / delivered / failed / superseded digest and final
  comparison jobs, the stable webhook event id, the successful-delivery
  high-water cursor (``last_quote_created_at`` / ``last_quote_id``) and
  cumulative / new quotation counts. The cursor only advances after a
  digest is successfully delivered, so a failed or retried delivery never
  silently skips quotations.
* ``rfqs.collection_deadline`` / ``collection_original_deadline`` /
  ``collection_extended_count`` -- the builder-extendable quotation
  collection window (default 60 minutes), preserving the original deadline
  and extension history count.

Additive and idempotent like 0026/0027/0028: on a fresh install the guarded
adds are skipped if already materialised, otherwise they are applied; on an
incremental 0028 -> 0029 upgrade they are added. Downgrade removes only the
objects introduced by this migration and uses SQLite batch rebuild for
column drops so indexed-column drops do not fail.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0029_quotation_digests"
down_revision: Union[str, None] = "0028_requirement_builder_contact"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

RFQ_TABLE = "rfqs"
CHECKPOINT_TABLE = "rfq_digest_checkpoints"

RFQ_COLUMNS = (
    ("collection_deadline", sa.DateTime(timezone=True), True),
    ("collection_original_deadline", sa.DateTime(timezone=True), True),
    ("collection_extended_count", sa.Integer(), False),
)


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def _columns(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    return {c["name"] for c in insp.get_columns(table)}


def _index_names(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    try:
        return {i["name"] for i in insp.get_indexes(table)}
    except Exception:
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"
    tables = _table_names(insp)

    # 1. RFQ collection-window deadline / extension snapshot columns.
    if RFQ_TABLE in tables:
        present = _columns(insp, RFQ_TABLE)
        for name, col_type, nullable in RFQ_COLUMNS:
            if name in present:
                continue
            if name == "collection_extended_count":
                op.add_column(
                    RFQ_TABLE,
                    sa.Column(
                        name,
                        col_type,
                        nullable=False,
                        server_default="0",
                    ),
                )
            else:
                op.add_column(RFQ_TABLE, sa.Column(name, col_type, nullable=nullable))

    # 2. Durable digest / final-comparison checkpoint + cursor table.
    if CHECKPOINT_TABLE not in tables:
        op.create_table(
            CHECKPOINT_TABLE,
            sa.Column("id", sa.String(length=32), primary_key=True),
            sa.Column("org_id", sa.String(length=32), nullable=False),
            sa.Column("integration_id", sa.String(length=32), nullable=True),
            sa.Column("rfq_id", sa.String(length=32), nullable=False),
            # stage: "15" | "30" | "45" | "final"
            sa.Column("stage", sa.String(length=16), nullable=False),
            # Extension generation. Bumped when the collection window is
            # extended so a superseded scheduled final job/checkpoint from an
            # earlier generation cannot finalize an extended RFQ. Each
            # generation keeps its own (rfq, stage) checkpoint rows.
            sa.Column("generation", sa.Integer(), nullable=False, server_default="1"),
            # status: scheduled | claimed | processing | delivered |
            #         failed | superseded
            sa.Column(
                "status",
                sa.String(length=24),
                nullable=False,
                server_default="scheduled",
            ),
            sa.Column("sequence", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("scheduled_for", sa.DateTime(timezone=True), nullable=True),
            sa.Column("event_id", sa.String(length=64), nullable=True),
            sa.Column("job_id", sa.String(length=32), nullable=True),
            # Successful-delivery high-water cursor. NULL until the first
            # digest for this stage is delivered.
            sa.Column("last_quote_created_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("last_quote_id", sa.String(length=32), nullable=True),
            sa.Column("cumulative_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("new_count", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("attempts", sa.Integer(), nullable=False, server_default="0"),
            sa.Column("last_error", sa.Text(), nullable=True),
            sa.Column("delivered_at", sa.DateTime(timezone=True), nullable=True),
            sa.Column("created_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.Column("updated_at", sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.ForeignKeyConstraint(["rfq_id"], ["rfqs.id"], name="fk_rdc_rfq_id", ondelete="CASCADE"),
            sa.ForeignKeyConstraint(["org_id"], ["organizations.id"], name="fk_rdc_org_id", ondelete="CASCADE"),
            sa.ForeignKeyConstraint(
                ["integration_id"], ["integrations.id"], name="fk_rdc_integration_id", ondelete="CASCADE"
            ),
        )

    # Idempotent indexes / unique constraint.
    if CHECKPOINT_TABLE in _table_names(sa.inspect(bind)):
        existing_idx = _index_names(sa.inspect(bind), CHECKPOINT_TABLE)
        index_plan = (
            ("uq_rfq_digest_stage_gen", ["rfq_id", "stage", "generation"], True),
            ("ix_rdc_status_due", ["status", "scheduled_for"], False),
            ("ix_rdc_rfq_status", ["rfq_id", "status"], False),
            ("ix_rdc_org", ["org_id"], False),
            ("ix_rdc_event_id", ["event_id"], False),
        )
        for index_name, columns, unique in index_plan:
            if index_name in existing_idx:
                continue
            op.create_index(index_name, CHECKPOINT_TABLE, columns, unique=unique)


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    is_pg = bind.dialect.name == "postgresql"
    tables = _table_names(insp)

    # Drop checkpoint table (its indexes go with it).
    if CHECKPOINT_TABLE in tables:
        existing_idx = _index_names(insp, CHECKPOINT_TABLE)
        for index_name in (
            "ix_rdc_event_id",
            "ix_rdc_org",
            "ix_rdc_rfq_status",
            "ix_rdc_status_due",
            "uq_rfq_digest_stage_gen",
        ):
            if index_name in existing_idx:
                op.drop_index(index_name, table_name=CHECKPOINT_TABLE)
        op.drop_table(CHECKPOINT_TABLE)

    # Remove the RFQ collection-window columns. On SQLite use the batch
    # table rebuild so dropping an indexed/constrained column cannot fail
    # the way a bare ALTER TABLE DROP COLUMN does.
    if RFQ_TABLE in _table_names(sa.inspect(bind)):
        present = _columns(sa.inspect(bind), RFQ_TABLE)
        drop_names = [name for name, _t, _n in RFQ_COLUMNS if name in present]
        if drop_names:
            if is_pg:
                for name in drop_names:
                    op.drop_column(RFQ_TABLE, name)
            else:
                with op.batch_alter_table(RFQ_TABLE) as batch_op:
                    for name in drop_names:
                        batch_op.drop_column(name)
