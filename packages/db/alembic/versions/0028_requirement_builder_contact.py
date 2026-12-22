"""Builder identification snapshot on requirements

Revision ID: 0028_requirement_builder_contact
Revises: 0027_builder_business_profile
Create Date: 2026-12-19 12:00:00.000000

Adds two nullable, per-requirement snapshot columns used for internal builder
identification: ``contact_name`` and ``contact_phone``. They are defaulted from
the authenticated builder account at creation and may be edited for a single
requirement; they are never written back to ``users``/``organizations`` and are
not exposed on vendor/public serializers. Additive and nullable so legacy
requirements without a snapshot keep working.

Idempotent like 0026/0027: on a fresh install 0001 ``Base.metadata.create_all``
already materialises these columns from the updated model, so the guarded add is
skipped; on an incremental 0027 -> 0028 upgrade the columns are absent and added.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0028_requirement_builder_contact"
down_revision: Union[str, None] = "0027_builder_business_profile"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

TABLE = "requirements"
COLUMNS = (
    ("contact_name", sa.String(length=255)),
    ("contact_phone", sa.String(length=50)),
)


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def _existing_columns(insp, table: str) -> set:
    if table not in _table_names(insp):
        return set()
    return {c["name"] for c in insp.get_columns(table)}


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if TABLE not in _table_names(insp):
        return
    present = _existing_columns(insp, TABLE)
    for name, col_type in COLUMNS:
        if name not in present:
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
