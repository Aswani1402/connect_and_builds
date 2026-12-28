"""Store only the lookup digest of a compact RFQ share capability."""
from alembic import op
import sqlalchemy as sa

revision = "0051_short_rfq_links"
down_revision = "0050_rfq_submission_deadline"
branch_labels = depends_on = None


def upgrade():
    bind = op.get_bind()
    # Older bootstraps may have used the current ORM metadata on a fresh DB.
    # A populated pre-0051 deployment receives only the new nullable column/index.
    if not any(c["name"] == "share_code_hash" for c in sa.inspect(bind).get_columns("rfqs")):
        op.add_column("rfqs", sa.Column("share_code_hash", sa.String(64), nullable=True))
    # Existing RFQs remain unchanged until their owner issues a share link.
    if not any(i["name"] == "ix_rfqs_share_code_hash" for i in sa.inspect(bind).get_indexes("rfqs")):
        op.create_index("ix_rfqs_share_code_hash", "rfqs", ["share_code_hash"], unique=True)


def downgrade():
    op.drop_index("ix_rfqs_share_code_hash", table_name="rfqs")
    op.drop_column("rfqs", "share_code_hash")
