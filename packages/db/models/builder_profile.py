"""BuilderBusinessProfile — 1:1 business profile for builder organizations.

Authentication/identity stays in ``users`` / ``organizations``. This table holds
the optional business, contact, address, tax and WhatsApp-consent details that
builder onboarding/profile flows manage. It is intentionally separate from
``vendors`` (supplier directory, catalogue and procurement fulfilment) so
existing vendor functionality is neither duplicated nor weakened.
"""
import sqlalchemy as sa
from sqlalchemy import Column, String, Boolean, ForeignKey, Text, Index
from sqlalchemy.orm import relationship

from packages.db.models.base import Base, TimestampMixin, generate_ulid


class BuilderBusinessProfile(Base, TimestampMixin):
    __tablename__ = "builder_business_profiles"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("bbp"))

    # One profile per builder organization; required and unique.
    org_id = Column(
        String(32),
        ForeignKey("organizations.id", ondelete="CASCADE"),
        nullable=False,
    )

    # Business identity and primary contact.
    legal_name = Column(String(255), nullable=True)
    contact_person = Column(String(255), nullable=True)

    # Contact channels. Business phone/email are the public business contacts;
    # WhatsApp number + explicit opt-in/consent are kept separate.
    business_phone = Column(String(50), nullable=True)
    business_email = Column(String(255), nullable=True)
    whatsapp_number = Column(String(50), nullable=True)
    whatsapp_opt_in = Column(
        Boolean, default=False, server_default=sa.false(), nullable=False
    )

    # Business / registered address.
    address = Column(Text, nullable=True)
    town = Column(String(100), nullable=True)
    district = Column(String(100), nullable=True)
    state = Column(String(100), nullable=True)
    pincode = Column(String(20), nullable=True)

    # Tax identifier (GSTIN). Stored as supplied; format/verification is an
    # application concern, not enforced by the foundation migration.
    gstin = Column(String(20), nullable=True)

    # Many-to-one to the builder tenant. No reverse collection is added to
    # Organization, so the existing auth_org model is left untouched.
    organization = relationship("Organization")

    __table_args__ = (
        Index("uq_builder_business_profiles_org_id", "org_id", unique=True),
        Index("ix_builder_business_profiles_gstin", "gstin"),
        Index("ix_builder_business_profiles_pincode", "pincode"),
    )
