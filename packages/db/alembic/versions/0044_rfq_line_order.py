"""Preserve RFQ line insertion order even for IDs issued in one millisecond."""
from alembic import op
import sqlalchemy as sa

revision = "0044_rfq_line_order"
down_revision = "0043_requirement_classification"
branch_labels = depends_on = None


def upgrade():
    bind = op.get_bind()
    if not any(c["name"] == "issue_order" for c in sa.inspect(bind).get_columns("rfq_line_items")):
        op.add_column("rfq_line_items", sa.Column("issue_order", sa.BigInteger(), nullable=True))
    if bind.dialect.name == "postgresql":
        # Do not invent line positions for historical RFQs.
        op.execute("CREATE SEQUENCE rfq_issue_order_seq OWNED BY rfq_line_items.issue_order")
        op.execute("ALTER TABLE rfq_line_items ALTER COLUMN issue_order SET DEFAULT nextval('rfq_issue_order_seq')")


def downgrade():
    op.drop_column("rfq_line_items", "issue_order")
