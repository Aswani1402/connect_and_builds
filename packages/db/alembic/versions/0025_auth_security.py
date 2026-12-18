"""Add one-time auth handoffs and persistent hashed OTP state

Revision ID: 0025_auth_security
Revises: 0024_invitation_integrity
Create Date: 2026-12-15 10:00:00.000000

"""
from typing import Sequence, Union
from alembic import op
import sqlalchemy as sa

revision: str = '0025_auth_security'
down_revision: Union[str, None] = '0024_invitation_integrity'
branch_labels: Union[str, Sequence[str], None] = None
depends_on: Union[str, Sequence[str], None] = None


def upgrade() -> None:
    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())

    if 'auth_handoffs' not in existing:
        op.create_table(
            'auth_handoffs',
            sa.Column('id', sa.String(length=32), primary_key=True),
            sa.Column('code_hash', sa.String(length=128), nullable=False),
            sa.Column('payload_ciphertext', sa.Text(), nullable=False),
            sa.Column('expires_at', sa.DateTime(), nullable=False),
            sa.Column('consumed_at', sa.DateTime(), nullable=True),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.Column('updated_at', sa.DateTime(), nullable=False),
        )
        op.create_index('ix_auth_handoffs_code_hash', 'auth_handoffs', ['code_hash'], unique=True)
        op.create_index('ix_auth_handoffs_expires_at', 'auth_handoffs', ['expires_at'])

    if 'auth_otp_codes' not in existing:
        op.create_table(
            'auth_otp_codes',
            sa.Column('id', sa.String(length=32), primary_key=True),
            sa.Column('phone', sa.String(length=20), nullable=False),
            sa.Column('purpose', sa.String(length=50), nullable=False),
            sa.Column('code_hash', sa.String(length=128), nullable=False),
            sa.Column('attempts', sa.Integer(), nullable=False, server_default='0'),
            sa.Column('max_attempts', sa.Integer(), nullable=False, server_default='5'),
            sa.Column('expires_at', sa.DateTime(), nullable=False),
            sa.Column('consumed_at', sa.DateTime(), nullable=True),
            sa.Column('delivery_status', sa.String(length=32), nullable=False),
            sa.Column('requested_ip', sa.String(length=64), nullable=True),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.Column('updated_at', sa.DateTime(), nullable=False),
        )
        op.create_index('ix_auth_otp_codes_phone_purpose', 'auth_otp_codes', ['phone', 'purpose'])
        op.create_index('ix_auth_otp_codes_expires_at', 'auth_otp_codes', ['expires_at'])

    if 'auth_otp_events' not in existing:
        op.create_table(
            'auth_otp_events',
            sa.Column('id', sa.String(length=32), primary_key=True),
            sa.Column('phone', sa.String(length=20), nullable=False),
            sa.Column('purpose', sa.String(length=50), nullable=False),
            sa.Column('ip_address', sa.String(length=64), nullable=True),
            sa.Column('created_at', sa.DateTime(), nullable=False),
            sa.Column('updated_at', sa.DateTime(), nullable=False),
        )
        op.create_index('ix_auth_otp_events_phone_created', 'auth_otp_events', ['phone', 'created_at'])


def downgrade() -> None:
    bind = op.get_bind()
    existing = set(sa.inspect(bind).get_table_names())
    if 'auth_otp_events' in existing:
        op.drop_table('auth_otp_events')
    if 'auth_otp_codes' in existing:
        op.drop_table('auth_otp_codes')
    if 'auth_handoffs' in existing:
        op.drop_table('auth_handoffs')
