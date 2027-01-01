"""Add an append-only test sponsorship wallet ledger (no payment provider)."""
import sqlalchemy as sa
from alembic import op

revision = '0053_promotion_test_ledger'
down_revision = '0052_promotion_foundation'
branch_labels = None
depends_on = None

def upgrade():
    if 'promotion_test_ledger' not in sa.inspect(op.get_bind()).get_table_names():
        op.create_table('promotion_test_ledger',
            sa.Column('id', sa.String(32), primary_key=True),
            sa.Column('vendor_id', sa.String(32), sa.ForeignKey('vendors.id'), nullable=False),
            sa.Column('request_key', sa.String(80), nullable=False),
            sa.Column('request_hash', sa.String(64), nullable=False),
            sa.Column('kind', sa.String(16), nullable=False),
            sa.Column('delta_paise', sa.BigInteger(), nullable=False),
            sa.Column('receipt', sa.JSON(), nullable=False),
            sa.Column('created_at', sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now()),
            sa.UniqueConstraint('vendor_id','request_key',name='uq_promo_test_request'),
            sa.CheckConstraint("(kind='topup' and delta_paise>0) or (kind in ('bid','diamond') and delta_paise<0)",name='ck_promo_test_delta'),
        )
        op.create_index('ix_promo_test_vendor_created','promotion_test_ledger',['vendor_id','created_at'])

def downgrade():
    op.drop_table('promotion_test_ledger')
