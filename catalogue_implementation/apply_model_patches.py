from pathlib import Path

root = Path(r'C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds_catalogue_implementation')

# __init__.py
p = root / 'packages/db/models/__init__.py'
s = p.read_text(encoding='utf-8')
old = "from packages.db.models.catalogue import Category, Subcategory, Material, MaterialAlias, ServiceCategory, Service"
new = old + """

from packages.db.models.catalogue_hierarchy import (
    Manufacturer, Brand, BrandAlias, CatalogueProduct, CatalogueProductAlias,
    CatalogueProductSpec, CatalogueProductVariant, CatalogueOrderableVariant,
    CatalogueProductEvidence, CatalogueMaterialProductLink, CatalogueSourceMapping,
)"""
if old not in s:
    raise SystemExit('init import not found')
s = s.replace(old, new)
old2 = '    "ServiceCategory",\n    "Service",'
new2 = old2 + '''
    "Manufacturer",
    "Brand",
    "BrandAlias",
    "CatalogueProduct",
    "CatalogueProductAlias",
    "CatalogueProductSpec",
    "CatalogueProductVariant",
    "CatalogueOrderableVariant",
    "CatalogueProductEvidence",
    "CatalogueMaterialProductLink",
    "CatalogueSourceMapping",'''
if old2 not in s:
    raise SystemExit('init all not found')
p.write_text(s.replace(old2, new2), encoding='utf-8')
print('init ok')

# procurement.py
p = root / 'packages/db/models/procurement.py'
s = p.read_text(encoding='utf-8')
old = '''class RequirementLineItem(Base):
    __tablename__ = "requirement_line_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("rli"))
    requirement_id = Column(String(32), ForeignKey("requirements.id"), nullable=False, index=True)
    material_id = Column(String(32), ForeignKey("materials.id"), nullable=True, index=True)
    service_id = Column(String(32), ForeignKey("services.id"), nullable=True, index=True)
    service_category_id = Column(String(32), nullable=True, index=True)
    requirement_kind = Column(String(32), default="material", server_default="material", nullable=False) # material | service | equipment | labour
    material_name = Column(String(255), nullable=False)
    subcategory_name = Column(String(255), nullable=False)
    quantity = Column(BigInteger, default=1, nullable=False)
    unit = Column(String(50), default="Unit", nullable=False)
    duration_text = Column(String(150), nullable=True)
    capacity_or_workers = Column(String(150), nullable=True)
    target_price_paise = Column(BigInteger, nullable=True)
    spec_notes = Column(Text, nullable=True)'''
new = old + '''

    # Optional catalogue product selection (additive; preserves historical rows)
    brand_id = Column(String(32), ForeignKey("catalogue_brands.id"), nullable=True, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id"), nullable=True, index=True)
    product_variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id"), nullable=True, index=True)
    selected_product_label = Column(String(500), nullable=True)
    selected_variant_label = Column(String(500), nullable=True)'''
if old not in s:
    raise SystemExit('rli not found')
p.write_text(s.replace(old, new), encoding='utf-8')
print('procurement ok')

# commercial.py - QuoteLineItem / PurchaseOrderItem additive refs
p = root / 'packages/db/models/commercial.py'
s = p.read_text(encoding='utf-8')
old = '''class QuoteLineItem(Base):
    __tablename__ = "quote_line_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("qli"))
    quote_id = Column(String(32), ForeignKey("quotes.id"), nullable=False, index=True)
    requirement_line_item_id = Column(String(32), ForeignKey("requirement_line_items.id"), nullable=True, index=True)
    material_name = Column(String(255), nullable=False)
    brand = Column(String(255), nullable=True)
    quantity = Column(BigInteger, default=1, nullable=False)
    unit = Column(String(50), default="Unit", nullable=False)'''
new = old + '''
    # Optional catalogue product selection (additive)
    material_id = Column(String(32), ForeignKey("materials.id"), nullable=True, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id"), nullable=True, index=True)
    product_variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id"), nullable=True, index=True)
    selected_product_label = Column(String(500), nullable=True)
    selected_variant_label = Column(String(500), nullable=True)'''
if old not in s:
    raise SystemExit('qli not found')
s = s.replace(old, new)

old = '''class PurchaseOrderItem(Base):
    __tablename__ = "purchase_order_items"

    id = Column(String(32), primary_key=True, default=lambda: generate_ulid("poi"))
    purchase_order_id = Column(String(32), ForeignKey("purchase_orders.id"), nullable=False, index=True)
    quote_line_item_id = Column(String(32), nullable=True)
    material_name = Column(String(255), nullable=False)
    quantity = Column(BigInteger, default=1, nullable=False)
    unit = Column(String(50), default="Unit", nullable=False)'''
new = old + '''
    # Optional catalogue product selection (additive)
    material_id = Column(String(32), ForeignKey("materials.id"), nullable=True, index=True)
    product_id = Column(String(32), ForeignKey("catalogue_products.id"), nullable=True, index=True)
    product_variant_id = Column(String(32), ForeignKey("catalogue_product_variants.id"), nullable=True, index=True)
    orderable_variant_id = Column(String(32), ForeignKey("catalogue_orderable_variants.id"), nullable=True, index=True)
    selected_product_label = Column(String(500), nullable=True)
    selected_variant_label = Column(String(500), nullable=True)'''
if old not in s:
    raise SystemExit('poi not found')
p.write_text(s.replace(old, new), encoding='utf-8')
print('commercial ok')
