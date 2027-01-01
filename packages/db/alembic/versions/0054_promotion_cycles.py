"""Persistent category boards; old daily bids retained as inactive history."""
import sqlalchemy as sa
from alembic import op
revision = '0054_promotion_cycles'
down_revision = '0053_promotion_test_ledger'
branch_labels = None
depends_on = None

def upgrade():
    bind = op.get_bind()
    if 'promotion_board_cycles' not in sa.inspect(bind).get_table_names():
        op.create_table('promotion_board_cycles',
            sa.Column('id', sa.String(32), primary_key=True),
            sa.Column('scope_kind', sa.String(24), nullable=False),
            sa.Column('scope_id', sa.String(32), nullable=False),
            sa.Column('test_only', sa.Boolean(), nullable=False, server_default=sa.false()),
            sa.Column('starts_at', sa.DateTime(timezone=True), nullable=False),
            sa.Column('frozen_at', sa.DateTime(timezone=True), nullable=True),
            sa.Column('ends_at', sa.DateTime(timezone=True), nullable=True),
            sa.CheckConstraint("scope_kind in ('material_subcategory','service_category')", name='ck_promo_cycle_scope'),
            sa.CheckConstraint("(frozen_at is null and ends_at is null) or (frozen_at is not null and ends_at is not null and frozen_at >= starts_at and ends_at > frozen_at)",name='ck_promo_cycle_term'))
        op.create_index('ix_promo_cycle_scope','promotion_board_cycles',['scope_kind','scope_id','test_only','starts_at'])
    if 'cycle_id' not in {c['name'] for c in sa.inspect(bind).get_columns('promotion_daily_bids')}:
        with op.batch_alter_table('promotion_daily_bids') as b:
            b.add_column(sa.Column('cycle_id',sa.String(32),nullable=True))
            b.add_column(sa.Column('frozen_rank',sa.Integer(),nullable=True))
            b.create_foreign_key('fk_promo_bid_cycle','promotion_board_cycles',['cycle_id'],['id'])
            b.create_check_constraint('ck_promo_cycle_bid_cap','cycle_id is null or (cumulative_amount_paise >= 1000 and cumulative_amount_paise <= 49900)')
            b.create_check_constraint('ck_promo_frozen_rank','frozen_rank is null or (cycle_id is not null and frozen_rank between 1 and 10)')
            b.create_unique_constraint('uq_promo_frozen_rank',['cycle_id','frozen_rank'])
            b.create_index('ix_promo_cycle_bid',['cycle_id','vendor_id','state','cumulative_amount_paise'])

def downgrade():
    with op.batch_alter_table('promotion_daily_bids') as b:
        b.drop_index('ix_promo_cycle_bid')
        b.drop_constraint('uq_promo_frozen_rank',type_='unique')
        b.drop_constraint('ck_promo_frozen_rank',type_='check')
        b.drop_constraint('ck_promo_cycle_bid_cap',type_='check')
        b.drop_constraint('fk_promo_bid_cycle',type_='foreignkey')
        b.drop_column('frozen_rank')
        b.drop_column('cycle_id')
    op.drop_table('promotion_board_cycles')
