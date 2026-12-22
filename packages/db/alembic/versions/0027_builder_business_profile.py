"""Builder business profiles (1:1 with builder organizations)

Revision ID: 0027_builder_business_profile
Revises: 0026_webhook_claims
Create Date: 2026-12-18 12:00:00.000000

Adds ``builder_business_profiles``: optional business/contact/address/tax and
WhatsApp-consent details for builder tenants. Authentication identity remains
in ``users``/``organizations``; this does not touch ``vendors``, vendor
verification, WhatsApp delivery or procurement tables.

Idempotent like 0025/0026: on a fresh install 0001 ``Base.metadata.create_all``
already materialises this table (the model is imported in
``packages.db.models``), so the guarded create is skipped; on an incremental
0026 -> 0027 upgrade from an existing database the table is absent and created.
"""
from typing import Sequence, Union

from alembic import op
import sqlalchemy as sa

revision: str = "0027_builder_business_profile"
down_revision: Union[str, None] = "0026_webhook_claims"
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None

TABLE = "builder_business_profiles"


def _table_names(insp) -> set:
    try:
        return set(insp.get_table_names())
    except Exception:
        return set()


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    existing = _table_names(insp)

    if TABLE in existing:
        # Fresh install: 0001 create_all built the table + indexes from metadata.
        return

    op.create_table(
        TABLE,
        sa.Column("id", sa.String(length=32), primary_key=True),
        sa.Column(
            "org_id",
            sa.String(length=32),
            sa.ForeignKey("organizations.id", ondelete="CASCADE"),
            nullable=False,
        ),
        sa.Column("legal_name", sa.String(length=255), nullable=True),
        sa.Column("contact_person", sa.String(length=255), nullable=True),
        sa.Column("business_phone", sa.String(length=50), nullable=True),
        sa.Column("business_email", sa.String(length=255), nullable=True),
        sa.Column("whatsapp_number", sa.String(length=50), nullable=True),
        sa.Column(
            "whatsapp_opt_in",
            sa.Boolean(),
            nullable=False,
            server_default=sa.false(),
        ),
        sa.Column("address", sa.Text(), nullable=True),
        sa.Column("town", sa.String(length=100), nullable=True),
        sa.Column("district", sa.String(length=100), nullable=True),
        sa.Column("state", sa.String(length=100), nullable=True),
        sa.Column("pincode", sa.String(length=20), nullable=True),
        sa.Column("gstin", sa.String(length=20), nullable=True),
        sa.Column("created_at", sa.DateTime(), nullable=False),
        sa.Column("updated_at", sa.DateTime(), nullable=False),
    )
    op.create_index(
        "uq_builder_business_profiles_org_id", TABLE, ["org_id"], unique=True
    )
    op.create_index(
        "ix_builder_business_profiles_gstin", TABLE, ["gstin"], unique=False
    )
    op.create_index(
        "ix_builder_business_profiles_pincode", TABLE, ["pincode"], unique=False
    )


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    if TABLE in _table_names(insp):
        # Dropping the table also removes its indexes and the org FK.
        op.drop_table(TABLE)
