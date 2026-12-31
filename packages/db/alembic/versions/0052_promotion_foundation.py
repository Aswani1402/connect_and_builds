"""Add isolated premium entitlements and day-scoped confirmed bid records."""
import sqlalchemy as sa
from alembic import op
revision = '0052_promotion_foundation'
down_revision = '0051_short_rfq_links'
branch_labels = None
depends_on = None

def upgrade():
    # Fresh databases may already contain current ORM metadata from 0001.
    tables = set(sa.inspect(op.get_bind()).get_table_names())
    if 'promotion_premium_entitlements' not in tables:
        op.create_table('promotion_premium_entitlements',
            sa.Column('id', sa.String(32), primary_key=True),
            sa.Column('vendor_id', sa.String(32), sa.ForeignKey('vendors.id'), nullable=False),
            sa.Column('price_paise', sa.BigInteger(), nullable=False),
            sa.Column('state', sa.String(16), server_default='pending', nullable=False),
            sa.Column('payment_ref', sa.String(128), unique=True, nullable=True),
            sa.Column('starts_at', sa.DateTime(timezone=True), nullable=False),
            sa.Column('ends_at', sa.DateTime(timezone=True), nullable=False),
            sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.CheckConstraint('price_paise >= 10000 and price_paise <= 50000', name='ck_promo_premium_price'),
            sa.CheckConstraint("state in ('pending','confirmed','void')", name='ck_promo_premium_state'),
            sa.CheckConstraint("state <> 'confirmed' or (payment_ref is not null and length(trim(payment_ref)) > 0)", name='ck_promo_premium_confirmed'),
            sa.CheckConstraint('ends_at > starts_at', name='ck_promo_premium_term'),
        )
        op.create_index('ix_promo_premium_vendor_term', 'promotion_premium_entitlements', ['vendor_id','state','starts_at','ends_at'])
    if 'promotion_daily_bids' not in tables:
        op.create_table('promotion_daily_bids',
            sa.Column('id', sa.String(32), primary_key=True),
            sa.Column('vendor_id', sa.String(32), sa.ForeignKey('vendors.id'), nullable=False),
            sa.Column('scope_kind', sa.String(24), nullable=False),
            sa.Column('scope_id', sa.String(32), nullable=False),
            sa.Column('bid_day', sa.Date(), nullable=False),
            sa.Column('cumulative_amount_paise', sa.BigInteger(), nullable=False),
            sa.Column('state', sa.String(16), server_default='pending', nullable=False),
            sa.Column('ledger_ref', sa.String(128), unique=True, nullable=True),
            sa.Column('accepted_at', sa.DateTime(timezone=True), nullable=True),
            sa.Column('created_at', sa.DateTime(timezone=True), server_default=sa.func.now(), nullable=False),
            sa.CheckConstraint("scope_kind in ('material_subcategory','service_category')", name='ck_promo_bid_scope'),
            sa.CheckConstraint('cumulative_amount_paise > 0', name='ck_promo_bid_amount'),
            sa.CheckConstraint("state in ('pending','confirmed','void')", name='ck_promo_bid_state'),
            sa.CheckConstraint("state <> 'confirmed' or (accepted_at is not null and ledger_ref is not null and length(trim(ledger_ref)) > 0)", name='ck_promo_bid_confirmed'),
        )
        op.create_index('ix_promo_bid_board','promotion_daily_bids',['scope_kind','scope_id','bid_day','state','cumulative_amount_paise'])
        op.create_index('ix_promo_bid_vendor_day','promotion_daily_bids',['vendor_id','bid_day'])

def downgrade():
    op.drop_table('promotion_daily_bids')
    op.drop_table('promotion_premium_entitlements')
