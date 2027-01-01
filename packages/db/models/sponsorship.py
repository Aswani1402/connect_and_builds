"""Independent paid placement records. Payment activation is intentionally not part of this foundation."""
import sqlalchemy as sa
from packages.db.models.base import Base

class PromotionPremiumEntitlement(Base):
    __tablename__ = 'promotion_premium_entitlements'
    id = sa.Column(sa.String(32), primary_key=True)
    vendor_id = sa.Column(sa.String(32), sa.ForeignKey('vendors.id'), nullable=False)
    price_paise = sa.Column(sa.BigInteger, nullable=False)
    state = sa.Column(sa.String(16), nullable=False, server_default='pending')
    payment_ref = sa.Column(sa.String(128), nullable=True, unique=True)
    starts_at = sa.Column(sa.DateTime(timezone=True), nullable=False)
    ends_at = sa.Column(sa.DateTime(timezone=True), nullable=False)
    created_at = sa.Column(sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())
    __table_args__ = (
        sa.CheckConstraint('price_paise >= 10000 and price_paise <= 50000', name='ck_promo_premium_price'),
        sa.CheckConstraint("state in ('pending','confirmed','void')", name='ck_promo_premium_state'),
        sa.CheckConstraint("state <> 'confirmed' or (payment_ref is not null and length(trim(payment_ref)) > 0)", name='ck_promo_premium_confirmed'),
        sa.CheckConstraint('ends_at > starts_at', name='ck_promo_premium_term'),
        sa.Index('ix_promo_premium_vendor_term', 'vendor_id', 'state', 'starts_at', 'ends_at'),
    )

class PromotionBoardCycle(Base):
    __tablename__ = 'promotion_board_cycles'
    id = sa.Column(sa.String(32),primary_key=True)
    scope_kind = sa.Column(sa.String(24),nullable=False)
    scope_id = sa.Column(sa.String(32),nullable=False)
    test_only = sa.Column(sa.Boolean(),nullable=False,server_default=sa.false())
    starts_at = sa.Column(sa.DateTime(timezone=True),nullable=False)
    frozen_at = sa.Column(sa.DateTime(timezone=True))
    ends_at = sa.Column(sa.DateTime(timezone=True))
    __table_args__ = (
        sa.CheckConstraint("scope_kind in ('material_subcategory','service_category')",name='ck_promo_cycle_scope'),
        sa.CheckConstraint("(frozen_at is null and ends_at is null) or (frozen_at is not null and ends_at is not null and frozen_at >= starts_at and ends_at > frozen_at)",name='ck_promo_cycle_term'),
        sa.Index('ix_promo_cycle_scope','scope_kind','scope_id','test_only','starts_at'),
    )

class PromotionDailyBid(Base):
    __tablename__ = 'promotion_daily_bids'
    id = sa.Column(sa.String(32), primary_key=True)
    vendor_id = sa.Column(sa.String(32), sa.ForeignKey('vendors.id'), nullable=False)
    scope_kind = sa.Column(sa.String(24), nullable=False)
    scope_id = sa.Column(sa.String(32), nullable=False)
    bid_day = sa.Column(sa.Date, nullable=False)
    cycle_id = sa.Column(sa.String(32),sa.ForeignKey('promotion_board_cycles.id',name='fk_promo_bid_cycle'))
    frozen_rank = sa.Column(sa.Integer())
    cumulative_amount_paise = sa.Column(sa.BigInteger, nullable=False)
    state = sa.Column(sa.String(16), nullable=False, server_default='pending')
    ledger_ref = sa.Column(sa.String(128), nullable=True, unique=True)
    accepted_at = sa.Column(sa.DateTime(timezone=True), nullable=True)
    created_at = sa.Column(sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())
    __table_args__ = (
        sa.CheckConstraint("scope_kind in ('material_subcategory','service_category')", name='ck_promo_bid_scope'),
        sa.CheckConstraint('cumulative_amount_paise > 0', name='ck_promo_bid_amount'),
        sa.CheckConstraint("state in ('pending','confirmed','void')", name='ck_promo_bid_state'),
        sa.CheckConstraint("state <> 'confirmed' or (accepted_at is not null and ledger_ref is not null and length(trim(ledger_ref)) > 0)", name='ck_promo_bid_confirmed'),
        sa.CheckConstraint('cycle_id is null or (cumulative_amount_paise >= 1000 and cumulative_amount_paise <= 49900)',name='ck_promo_cycle_bid_cap'),
        sa.CheckConstraint('frozen_rank is null or (cycle_id is not null and frozen_rank between 1 and 10)',name='ck_promo_frozen_rank'),
        sa.UniqueConstraint('cycle_id','frozen_rank',name='uq_promo_frozen_rank'),
        sa.Index('ix_promo_cycle_bid','cycle_id','vendor_id','state','cumulative_amount_paise'),
        sa.Index('ix_promo_bid_board', 'scope_kind', 'scope_id', 'bid_day', 'state', 'cumulative_amount_paise'),
        sa.Index('ix_promo_bid_vendor_day', 'vendor_id', 'bid_day'),
    )

class PromotionTestLedger(Base):
    """Simulation only; never a real payment or externally funded balance."""
    __tablename__ = 'promotion_test_ledger'
    id = sa.Column(sa.String(32), primary_key=True)
    vendor_id = sa.Column(sa.String(32), sa.ForeignKey('vendors.id'), nullable=False)
    request_key = sa.Column(sa.String(80), nullable=False)
    request_hash = sa.Column(sa.String(64), nullable=False)
    kind = sa.Column(sa.String(16), nullable=False)
    delta_paise = sa.Column(sa.BigInteger, nullable=False)
    receipt = sa.Column(sa.JSON, nullable=False)
    created_at = sa.Column(sa.DateTime(timezone=True), nullable=False, server_default=sa.func.now())
    __table_args__ = (
        sa.UniqueConstraint('vendor_id','request_key',name='uq_promo_test_request'),
        sa.CheckConstraint("(kind='topup' and delta_paise>0) or (kind in ('bid','diamond') and delta_paise<0)",name='ck_promo_test_delta'),
        sa.Index('ix_promo_test_vendor_created','vendor_id','created_at'),
    )
