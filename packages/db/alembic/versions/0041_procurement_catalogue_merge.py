"""Merge procurement lifecycle and catalogue migration branches.

Revision ID: 0041_procurement_catalogue_merge
Revises: 0038_vendor_profile_fields, 0040_vendor_profile_fields
"""
from typing import Sequence, Union

from alembic import op

revision: str = "0041_procurement_catalogue_merge"
down_revision: Union[str, tuple[str, str], None] = (
    "0038_vendor_profile_fields",
    "0040_vendor_profile_fields",
)
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    # Parent migrations are additive and guard existing columns and tables.
    pass


def downgrade() -> None:
    # This merge marker owns no schema objects.
    pass
