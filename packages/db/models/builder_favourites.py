from sqlalchemy import Column, String, DateTime, Boolean, ForeignKey, Text, UniqueConstraint, Index
from sqlalchemy.orm import relationship
from .base import Base, TimestampMixin, generate_ulid


class BuilderVendorFavourite(Base, TimestampMixin):
    """Builder-saved vendor with private notes and phone-confirmation workflow."""
    __tablename__ = "builder_vendor_favourites"

    id = Column(String, primary_key=True, default=lambda: generate_ulid("bvf"))
    org_id = Column(String, ForeignKey("organizations.id"), nullable=False, index=True)
    builder_user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    vendor_id = Column(String, ForeignKey("vendors.id"), nullable=False, index=True)

    is_favourite = Column(Boolean, default=True, nullable=False)
    phone_confirmed_status = Column(String, default="unconfirmed", nullable=False)  # unconfirmed|confirmed|invalid
    confirmed_phone = Column(String, nullable=True)
    confirmed_phone_normalized = Column(String, nullable=True)
    phone_confirmed_at = Column(DateTime, nullable=True)

    reported_material_ids_json = Column(Text, nullable=True)
    reported_material_names_json = Column(Text, nullable=True)
    notes = Column(Text, nullable=True)  # private to builder

    __table_args__ = (
        UniqueConstraint("org_id", "builder_user_id", "vendor_id", name="uq_bvf_org_user_vendor"),
    )


class VendorPhoneConfirmation(Base, TimestampMixin):
    """Builder-reported phone confirmation/invalid report for a vendor phone number."""
    __tablename__ = "vendor_phone_confirmations"

    id = Column(String, primary_key=True, default=lambda: generate_ulid("vpc"))
    vendor_id = Column(String, ForeignKey("vendors.id"), nullable=False, index=True)
    builder_user_id = Column(String, ForeignKey("users.id"), nullable=False, index=True)
    org_id = Column(String, ForeignKey("organizations.id"), nullable=False, index=True)

    phone_number = Column(String, nullable=False)
    phone_normalized = Column(String, nullable=False)
    status = Column(String, default="confirmed", nullable=False)  # confirmed|invalid|reported_incorrect
    confirmed_after_call = Column(Boolean, default=False, nullable=False)
    materials_confirmed_json = Column(Text, nullable=True)
    notes = Column(Text, nullable=True)

    invalidated_at = Column(DateTime, nullable=True)
    invalidation_reason = Column(String, nullable=True)
