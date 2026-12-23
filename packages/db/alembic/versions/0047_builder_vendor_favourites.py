"""builder vendor favourites and phone confirmations

Revision ID: 0047_builder_vendor_favourites
Revises: 0046_digest_windows
Create Date: 2026-12-23
"""

from alembic import op
import sqlalchemy as sa

revision = "0047_builder_vendor_favourites"
down_revision = "0046_digest_windows"
branch_labels = None
depends_on = None


def _has_column(insp, table, column):
    return any(c["name"] == column for c in insp.get_columns(table))


def upgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    dialect = bind.dialect.name

    if not insp.has_table("builder_vendor_favourites"):
        op.create_table(
            "builder_vendor_favourites",
            sa.Column("id", sa.String(), primary_key=True),
            sa.Column("org_id", sa.String(), sa.ForeignKey("organizations.id"), nullable=False),
            sa.Column("builder_user_id", sa.String(), sa.ForeignKey("users.id"), nullable=False),
            sa.Column("vendor_id", sa.String(), sa.ForeignKey("vendors.id"), nullable=False),
            sa.Column("is_favourite", sa.Boolean(), nullable=False, server_default=sa.text("true")),
            sa.Column("phone_confirmed_status", sa.String(), nullable=False, server_default="unconfirmed"),
            sa.Column("confirmed_phone", sa.String(), nullable=True),
            sa.Column("confirmed_phone_normalized", sa.String(), nullable=True),
            sa.Column("phone_confirmed_at", sa.DateTime(), nullable=True),
            sa.Column("reported_material_ids_json", sa.Text(), nullable=True),
            sa.Column("reported_material_names_json", sa.Text(), nullable=True),
            sa.Column("notes", sa.Text(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
            sa.UniqueConstraint("org_id", "builder_user_id", "vendor_id", name="uq_bvf_org_user_vendor"),
        )
    existing = {ix["name"] for ix in insp.get_indexes("builder_vendor_favourites")} if insp.has_table("builder_vendor_favourites") else set()
    if "ix_bvf_org_user" not in existing:
        op.create_index("ix_bvf_org_user", "builder_vendor_favourites", ["org_id", "builder_user_id"])
    if "ix_bvf_vendor" not in existing:
        op.create_index("ix_bvf_vendor", "builder_vendor_favourites", ["vendor_id"])
    if "ix_bvf_vendor_phone_confirmed" not in existing:
        op.create_index("ix_bvf_vendor_phone_confirmed", "builder_vendor_favourites", ["vendor_id", "phone_confirmed_status"])

    if not insp.has_table("vendor_phone_confirmations"):
        op.create_table(
            "vendor_phone_confirmations",
            sa.Column("id", sa.String(), primary_key=True),
            sa.Column("vendor_id", sa.String(), sa.ForeignKey("vendors.id"), nullable=False),
            sa.Column("builder_user_id", sa.String(), sa.ForeignKey("users.id"), nullable=False),
            sa.Column("org_id", sa.String(), sa.ForeignKey("organizations.id"), nullable=False),
            sa.Column("phone_number", sa.String(), nullable=False),
            sa.Column("phone_normalized", sa.String(), nullable=False),
            sa.Column("status", sa.String(), nullable=False, server_default="confirmed"),
            sa.Column("confirmed_after_call", sa.Boolean(), nullable=False, server_default=sa.text("false")),
            sa.Column("materials_confirmed_json", sa.Text(), nullable=True),
            sa.Column("notes", sa.Text(), nullable=True),
            sa.Column("invalidated_at", sa.DateTime(), nullable=True),
            sa.Column("invalidation_reason", sa.String(), nullable=True),
            sa.Column("created_at", sa.DateTime(), nullable=False),
            sa.Column("updated_at", sa.DateTime(), nullable=False),
        )
    existing2 = {ix["name"] for ix in insp.get_indexes("vendor_phone_confirmations")} if insp.has_table("vendor_phone_confirmations") else set()
    if "ix_vpc_vendor_phone_status" not in existing2:
        op.create_index("ix_vpc_vendor_phone_status", "vendor_phone_confirmations", ["vendor_id", "phone_normalized", "status"])
    if "ix_vpc_vendor_created" not in existing2:
        op.create_index("ix_vpc_vendor_created", "vendor_phone_confirmations", ["vendor_id", "created_at"])
    if "ix_vpc_user_vendor" not in existing2:
        op.create_index("ix_vpc_user_vendor", "vendor_phone_confirmations", ["builder_user_id", "vendor_id"])
    if "uq_vpc_active_builder_vendor_phone" not in existing2:
        if dialect == "postgresql":
            op.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS uq_vpc_active_builder_vendor_phone
            ON vendor_phone_confirmations (builder_user_id, vendor_id, phone_normalized)
            WHERE status = 'confirmed'
            """)
        else:
            op.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS uq_vpc_active_builder_vendor_phone
            ON vendor_phone_confirmations (builder_user_id, vendor_id, phone_normalized)
            WHERE status = 'confirmed'
            """)

    # Evidence/status metadata for vendor business self-verification (additive)
    vv_cols = {c["name"] for c in insp.get_columns("vendor_verifications")}
    def addcol(name, col):
        if name not in vv_cols:
            op.add_column("vendor_verifications", col)
    addcol("business_name", sa.Column("business_name", sa.String(), nullable=True))
    addcol("business_address", sa.Column("business_address", sa.String(), nullable=True))
    addcol("gstin", sa.Column("gstin", sa.String(), nullable=True))
    addcol("evidence_json", sa.Column("evidence_json", sa.Text(), nullable=True))
    addcol("source", sa.Column("source", sa.String(), nullable=True))
    addcol("auto_verified", sa.Column("auto_verified", sa.Boolean(), nullable=False, server_default=sa.text("false")))


def downgrade() -> None:
    bind = op.get_bind()
    insp = sa.inspect(bind)
    vv_cols = {c["name"] for c in insp.get_columns("vendor_verifications")} if insp.has_table("vendor_verifications") else set()
    for name in ["auto_verified", "source", "evidence_json", "gstin", "business_address", "business_name"]:
        if name in vv_cols:
            op.drop_column("vendor_verifications", name)
    if insp.has_table("vendor_phone_confirmations"):
        existing2 = {ix["name"] for ix in insp.get_indexes("vendor_phone_confirmations")}
        for name in ["uq_vpc_active_builder_vendor_phone", "ix_vpc_user_vendor", "ix_vpc_vendor_created", "ix_vpc_vendor_phone_status"]:
            if name in existing2:
                op.drop_index(name, table_name="vendor_phone_confirmations")
        op.drop_table("vendor_phone_confirmations")
    if insp.has_table("builder_vendor_favourites"):
        existing = {ix["name"] for ix in insp.get_indexes("builder_vendor_favourites")}
        for name in ["ix_bvf_vendor_phone_confirmed", "ix_bvf_vendor", "ix_bvf_org_user"]:
            if name in existing:
                op.drop_index(name, table_name="builder_vendor_favourites")
        op.drop_table("builder_vendor_favourites")
