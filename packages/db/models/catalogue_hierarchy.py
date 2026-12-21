import sqlalchemy as sa
from sqlalchemy import Boolean, Column, String, Integer, ForeignKey, Text, Index, DateTime, BigInteger
from sqlalchemy.orm import relationship
from packages.db.models.base import Base, TimestampMixin, generate_ulid


class Manufacturer(Base, TimestampMixin):
    __tablename__ = "catalogue_manufacturers"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("mfr"))
    name = Column(String(255), nullable=False, unique=True, index=True)
    normalized_name = Column(String(255), nullable=False, index=True)
    website_url = Column(String(500), nullable=True)
    country = Column(String(100), default="India", nullable=False)
    state = Column(String(100), nullable=True)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)

    brands = relationship("Brand", back_populates="manufacturer", cascade="all, delete-orphan")
    products = relationship("CatalogueProduct", back_populates="manufacturer")


class Brand(Base, TimestampMixin):
    __tablename__ = "catalogue_brands"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("brd"))
    manufacturer_id = Column(String(32), ForeignKey("catalogue_manufacturers.id", ondelete="SET NULL"), nullable=True, index=True)
    name = Column(String(255), nullable=False, index=True)
    normalized_name = Column(String(255), nullable=False, index=True)
    slug = Column(String(255), nullable=False, index=True)
    origin_country = Column(String(100), nullable=True)
    website_url = Column(String(500), nullable=True)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)

    manufacturer = relationship("Manufacturer", back_populates="brands")
    aliases = relationship("BrandAlias", back_populates="brand", cascade="all, delete-orphan")
    products = relationship("CatalogueProduct", back_populates="brand")

    __table_args__ = (
        Index("ix_brand_name_mfr", "normalized_name", "manufacturer_id", unique=True),
    )


class BrandAlias(Base, TimestampMixin):
    __tablename__ = "catalogue_brand_aliases"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("bal"))
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id", ondelete="CASCADE"), nullable=False, index=True)
    alias_name = Column(String(255), nullable=False, index=True)
    normalized_alias = Column(String(255), nullable=False, index=True)
    locale = Column(String(32), default="en", nullable=False)

    brand = relationship("Brand", back_populates="aliases")

    __table_args__ = (
        Index("ix_brand_alias_unique", "brand_id", "normalized_alias", unique=True),
    )


class CatalogueProduct(Base, TimestampMixin):
    __tablename__ = "catalogue_products"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("prd"))
    material_id = Column(String(32), ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False, index=True)
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id", ondelete="SET NULL"), nullable=True, index=True)
    manufacturer_id = Column(String(32), ForeignKey("catalogue_manufacturers.id", ondelete="SET NULL"), nullable=True, index=True)
    name = Column(String(255), nullable=False, index=True)
    normalized_name = Column(String(255), nullable=False, index=True)
    model_name = Column(String(255), nullable=True)
    product_type = Column(String(100), nullable=True)
    description = Column(Text, nullable=True)
    official_url = Column(String(500), nullable=True)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)
    is_orderable = Column(Boolean, default=False, server_default=sa.false(), nullable=False)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)

    material = relationship("Material")
    brand = relationship("Brand", back_populates="products")
    manufacturer = relationship("Manufacturer", back_populates="products")
    specs = relationship("CatalogueProductSpec", back_populates="product", cascade="all, delete-orphan")
    variants = relationship("CatalogueProductVariant", back_populates="product", cascade="all, delete-orphan")
    evidence = relationship("CatalogueProductEvidence", back_populates="product", cascade="all, delete-orphan")
    aliases = relationship("CatalogueProductAlias", back_populates="product", cascade="all, delete-orphan")

    __table_args__ = (
        Index("ix_product_material_brand_name", "material_id", "brand_id", "normalized_name", unique=True),
    )


class CatalogueProductAlias(Base, TimestampMixin):
    __tablename__ = "catalogue_product_aliases"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("pal"))
    product_id = Column(String(32), ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False, index=True)
    alias_name = Column(String(255), nullable=False, index=True)
    normalized_alias = Column(String(255), nullable=False, index=True)
    locale = Column(String(32), default="en", nullable=False)

    product = relationship("CatalogueProduct", back_populates="aliases")

    __table_args__ = (
        Index("ix_product_alias_unique", "product_id", "normalized_alias", unique=True),
    )


class CatalogueProductSpec(Base, TimestampMixin):
    __tablename__ = "catalogue_product_specs"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("psp"))
    product_id = Column(String(32), ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False, index=True)
    spec_key = Column(String(100), nullable=False)
    spec_value = Column(String(255), nullable=False)
    unit = Column(String(50), nullable=True)
    value_type = Column(String(50), default="string", nullable=False)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)
    evidence_id = Column(String(32), ForeignKey("catalogue_product_evidence.id", ondelete="SET NULL"), nullable=True)

    product = relationship("CatalogueProduct", back_populates="specs")

    __table_args__ = (
        Index("ix_product_spec_unique", "product_id", "spec_key", "spec_value", unique=True),
    )


class CatalogueProductVariant(Base, TimestampMixin):
    __tablename__ = "catalogue_product_variants"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("pvr"))
    product_id = Column(String(32), ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False, index=True)
    variant_name = Column(String(255), nullable=False)
    normalized_variant_name = Column(String(255), nullable=False, index=True)
    grade = Column(String(100), nullable=True)
    size_label = Column(String(100), nullable=True)
    thickness = Column(String(100), nullable=True)
    finish = Column(String(100), nullable=True)
    color = Column(String(100), nullable=True)
    pack_size = Column(String(100), nullable=True)
    unit = Column(String(50), nullable=True)
    attributes_json = Column(Text, nullable=True)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)

    product = relationship("CatalogueProduct", back_populates="variants")
    orderable_variants = relationship("CatalogueOrderableVariant", back_populates="variant", cascade="all, delete-orphan")

    __table_args__ = (
        Index("ix_product_variant_unique", "product_id", "normalized_variant_name", unique=True),
    )


class CatalogueOrderableVariant(Base, TimestampMixin):
    __tablename__ = "catalogue_orderable_variants"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("ovr"))
    variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id", ondelete="CASCADE"), nullable=False, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False, index=True)
    material_id = Column(String(32), ForeignKey("materials.id", ondelete="RESTRICT"), nullable=False, index=True)
    sku_code = Column(String(120), nullable=True, index=True)
    display_label = Column(String(500), nullable=False)
    normalized_label = Column(String(500), nullable=False, index=True)
    unit = Column(String(50), nullable=False, default="Unit")
    pack_quantity = Column(String(100), nullable=True)
    min_order_qty = Column(Integer, nullable=True)
    mrp_paise = Column(BigInteger, nullable=True)
    lead_time_days = Column(Integer, nullable=True)
    is_orderable = Column(Boolean, default=False, server_default=sa.false(), nullable=False)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)
    is_active = Column(Boolean, default=True, server_default=sa.true(), nullable=False)

    variant = relationship("CatalogueProductVariant", back_populates="orderable_variants")
    product = relationship("CatalogueProduct")
    material = relationship("Material")

    __table_args__ = (
        Index("ix_orderable_variant_unique", "variant_id", "normalized_label", unique=True),
    )


class CatalogueProductEvidence(Base, TimestampMixin):
    __tablename__ = "catalogue_product_evidence"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("evd"))
    product_id = Column(String(32), ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=True, index=True)
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id", ondelete="SET NULL"), nullable=True, index=True)
    variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id", ondelete="SET NULL"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id", ondelete="SET NULL"), nullable=True, index=True)
    source_type = Column(String(100), nullable=False)
    source_title = Column(String(500), nullable=True)
    source_url = Column(String(1000), nullable=True)
    evidence_note = Column(Text, nullable=True)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)
    verified_by = Column(String(100), nullable=True)
    verified_at = Column(DateTime, nullable=True)

    product = relationship("CatalogueProduct", back_populates="evidence")


class CatalogueMaterialProductLink(Base, TimestampMixin):
    __tablename__ = "catalogue_material_product_links"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("mpl"))
    material_id = Column(String(32), ForeignKey("materials.id", ondelete="CASCADE"), nullable=False, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id", ondelete="CASCADE"), nullable=False, index=True)
    relation_type = Column(String(50), default="primary", nullable=False)
    verification_status = Column(String(50), default="Needs Verification", nullable=False)

    __table_args__ = (
        Index("ix_material_product_link_unique", "material_id", "product_id", "relation_type", unique=True),
    )


class CatalogueSourceMapping(Base, TimestampMixin):
    __tablename__ = "catalogue_source_mappings"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("csm"))
    source_system = Column(String(100), nullable=False)
    source_record_type = Column(String(100), nullable=False)
    source_record_key = Column(String(255), nullable=False)
    canonical_entity_type = Column(String(100), nullable=False)
    canonical_entity_id = Column(String(32), nullable=False, index=True)
    mapping_status = Column(String(50), default="mapped", nullable=False)
    notes = Column(Text, nullable=True)

    __table_args__ = (
        Index("ix_source_mapping_unique", "source_system", "source_record_type", "source_record_key", "canonical_entity_type", "canonical_entity_id", unique=True),
    )
