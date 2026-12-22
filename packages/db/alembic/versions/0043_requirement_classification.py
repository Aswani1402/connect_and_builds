"""Keep optional catalogue classifications for custom and matched lines."""
from alembic import op
import sqlalchemy as sa

revision = "0043_requirement_classification"
down_revision = "0042_rfq_collection_window"
branch_labels = depends_on = None


def upgrade():
    with op.batch_alter_table("requirement_line_items") as batch:
        for column, target in (("category_id", "material_categories"), ("subcategory_id", "material_subcategories")):
            batch.add_column(sa.Column(column, sa.String(32), nullable=True))
            batch.create_foreign_key("fk_requirement_" + column, target, [column], ["id"])


def downgrade():
    with op.batch_alter_table("requirement_line_items") as batch:
        for column in ("subcategory_id", "category_id"):
            batch.drop_constraint("fk_requirement_" + column, type_="foreignkey")
            batch.drop_column(column)
