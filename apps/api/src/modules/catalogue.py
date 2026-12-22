import json
from typing import Optional, List
from fastapi import APIRouter, Depends, Query, HTTPException
from sqlalchemy.orm import Session
from sqlalchemy import or_

from apps.api.src.core.catalogue_search import find_materials
from packages.db.session import get_db
from packages.db.models import (
    Category, Subcategory, Material, MaterialAlias,
    Vendor, VendorCategoryMapping, VendorAlias, VendorMaterialMapping,
    VendorProductListing, ServiceCategory, Service,
)
from apps.api.src.core.units import (
    CANONICAL_UNITS,
    convert_quantity,
    convert_with_material,
    normalize_unit,
    round_quantity,
    unit_dimension,
    units_compatible,
)

router = APIRouter(prefix="/catalogue", tags=["Materials Catalogue"])

@router.get("/categories")
def list_categories(db: Session = Depends(get_db)):
    """List all 10 canonical construction categories with subcategory counts"""
    categories = db.query(Category).order_by(Category.id).all()
    results = []
    for cat in categories:
        sub_count = db.query(Subcategory).filter(Subcategory.category_id == cat.id).count()
        mat_count = db.query(Material).filter(Material.category_id == cat.id).count()
        results.append({
            "id": cat.id,
            "name": cat.name,
            "slug": cat.slug,
            "subcategories_count": sub_count,
            "materials_count": mat_count
        })
    return results

@router.get("/categories/{category_id}/subcategories")
def list_subcategories(category_id: str, db: Session = Depends(get_db)):
    """List subcategories for a given category"""
    subcats = db.query(Subcategory).filter(Subcategory.category_id == category_id).order_by(Subcategory.name).all()
    results = []
    for sub in subcats:
        mat_count = db.query(Material).filter(Material.subcategory_id == sub.id).count()
        results.append({
            "id": sub.id,
            "category_id": sub.category_id,
            "name": sub.name,
            "slug": sub.slug,
            "materials_count": mat_count
        })
    return results

@router.get("/materials")
def search_materials(
    q: Optional[str] = Query(None, description="Search materials, products, brands, specifications and categories"),
    category_id: Optional[str] = Query(None, description="Filter by category ID"),
    subcategory_id: Optional[str] = Query(None, description="Filter by subcategory ID"),
    brand_id: Optional[str] = Query(None, description="Filter by catalogue brand ID"),
    product_id: Optional[str] = Query(None, description="Filter by catalogue product ID"),
    brand: Optional[str] = Query(None, description="Filter by brand name"),
    include_unverified_products: bool = Query(True, description="Include candidate/needs-verification products in brand/product filters"),
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db)
):
    return find_materials(db, q, category_id, subcategory_id, brand_id, product_id, brand,
                          include_unverified_products, page, limit)


@router.get("/materials/search")
def search_materials_ranked(
    q: str = Query("", description="Search query"),
    category_id: Optional[str] = Query(None),
    subcategory_id: Optional[str] = Query(None),
    brand_id: Optional[str] = Query(None),
    product_id: Optional[str] = Query(None),
    brand: Optional[str] = Query(None),
    include_unverified_products: bool = Query(True),
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
):
    return find_materials(db, q, category_id, subcategory_id, brand_id, product_id, brand,
                          include_unverified_products, page, limit, detailed=True)


@router.get("/materials/{material_id}/products")
def list_material_products(material_id: str, include_unverified: bool = Query(True), db: Session = Depends(get_db)):
    material = db.query(Material).filter(or_(Material.id == material_id, Material.material_code == material_id)).first()
    if not material:
        raise HTTPException(status_code=404, detail="Material not found")
    try:
        from packages.db.models.catalogue_hierarchy import Brand, CatalogueProduct, CatalogueProductVariant, CatalogueOrderableVariant, CatalogueProductEvidence
    except Exception:
        return {"material_id": material.id, "material_name": material.name, "products": [], "note": "Catalogue hierarchy not available on this database"}
    try:
        prods = db.query(CatalogueProduct).filter(CatalogueProduct.material_id == material.id, CatalogueProduct.is_active == True).all()
    except Exception:
        return {"material_id": material.id, "material_name": material.name, "products": [], "note": "Catalogue hierarchy tables not present"}
    if not include_unverified:
        prods = [p for p in prods if (p.verification_status or '').lower() == 'verified']
    brand_ids = [p.brand_id for p in prods if p.brand_id]
    brands = {b.id: b for b in db.query(Brand).filter(Brand.id.in_(brand_ids)).all()} if brand_ids else {}
    out = []
    for p in prods:
        variants = db.query(CatalogueProductVariant).filter(CatalogueProductVariant.product_id == p.id, CatalogueProductVariant.is_active == True).all()
        variant_ids = [v.id for v in variants]
        orderables = db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.variant_id.in_(variant_ids), CatalogueOrderableVariant.is_active == True).all() if variant_ids else []
        evidence = db.query(CatalogueProductEvidence).filter(CatalogueProductEvidence.product_id == p.id).all()
        b = brands.get(p.brand_id)
        out.append({
            "id": p.id,
            "name": p.name,
            "model_name": p.model_name,
            "product_type": p.product_type,
            "verification_status": p.verification_status,
            "is_orderable": bool(p.is_orderable),
            "official_url": p.official_url,
            "brand": ({"id": b.id, "name": b.name, "verification_status": b.verification_status} if b else None),
            "evidence_count": len(evidence),
            "variants": [{
                "id": v.id,
                "variant_name": v.variant_name,
                "grade": v.grade,
                "size_label": v.size_label,
                "thickness": v.thickness,
                "finish": v.finish,
                "color": v.color,
                "pack_size": v.pack_size,
                "unit": v.unit,
                "verification_status": v.verification_status,
            } for v in variants],
            "orderable_variants": [{
                "id": ov.id,
                "variant_id": ov.variant_id,
                "display_label": ov.display_label,
                "sku_code": ov.sku_code,
                "unit": ov.unit,
                "pack_quantity": ov.pack_quantity,
                "min_order_qty": ov.min_order_qty,
                "is_orderable": bool(ov.is_orderable),
                "verification_status": ov.verification_status,
            } for ov in orderables],
        })
    return {"material_id": material.id, "material_name": material.name, "products": out}

@router.get("/materials/{material_id}")
def get_material(material_id: str, db: Session = Depends(get_db)):
    m = db.query(Material).filter(or_(Material.id == material_id, Material.material_code == material_id)).first()
    if not m:
        raise HTTPException(status_code=404, detail="Material not found")
    cat = db.query(Category).filter(Category.id == m.category_id).first()
    sub = db.query(Subcategory).filter(Subcategory.id == m.subcategory_id).first()
    aliases = db.query(MaterialAlias).filter(MaterialAlias.material_id == m.id).all()
    return {
        "id": m.id,
        "material_code": m.material_code,
        "name": m.name,
        "spec": m.spec,
        "grade_variant": m.grade_variant,
        "unit": m.unit,
        "is_active": bool(m.is_active),
        "aliases": [{"alias_name": a.alias_name, "locale": a.locale} for a in aliases],
        "category": {"id": cat.id, "name": cat.name} if cat else None,
        "subcategory": {"id": sub.id, "name": sub.name} if sub else None
    }

@router.get("/materials/{material_id}/vendors")
def get_material_vendors(
    material_id: str,
    town: Optional[str] = Query(None),
    verified_only: bool = Query(False),
    db: Session = Depends(get_db),
):
    """
    Retrieve vendors supplying or matching a specific material.
    Supports:
    Only active, public-directory vendors with an admin-verified material mapping
    are returned.  Candidate/category/alias/keyword matches stay in the admin
    review queue and are not builder-facing supplier results.
    """
    material = db.query(Material).filter(or_(Material.id == material_id, Material.material_code == material_id)).first()
    if not material:
        raise HTTPException(status_code=404, detail="Material not found")

    subcategory = db.query(Subcategory).filter(Subcategory.id == material.subcategory_id).first()
    subcat_name = subcategory.name if subcategory else ""

    # Only explicit, admin-verified mappings are builder-visible.
    vmm_rows = (
        db.query(VendorMaterialMapping, Vendor)
        .join(Vendor, Vendor.id == VendorMaterialMapping.vendor_id)
        .filter(
            VendorMaterialMapping.material_id == material.id,
            VendorMaterialMapping.is_active == True,
            VendorMaterialMapping.mapping_status == "verified",
            Vendor.is_active == True,
            Vendor.is_public_directory == True,
            Vendor.is_verified == True,
        )
        .all()
    )
    results = []
    for mapping, v in vmm_rows:
        if town and town.strip() and town.strip().lower() not in (v.town or "").lower():
            continue
        results.append({
            "vendor_id": v.id,
            "name": v.name,
            "town": v.town,
            "district": v.district,
            "state": v.state,
            "pincode": v.pincode,
            "verification_status": v.verification_status,
            "is_verified": v.is_verified,
            "products_summary": v.products_summary,
            "mapping_status": "verified",
            "match_type": "verified_mapping",
            "match_types": ["verified_mapping"],
            "match_explanation": f"Admin-verified supplier for '{material.name}'",
            "phone_masked": v.phone or "",
            "phone": v.phone or ""
        })

    approved_listings = _fetch_approved_material_listings(db, material.id, town=town)

    return {
        "material_id": material.id,
        "material_code": material.material_code,
        "material_name": material.name,
        "subcategory_name": subcat_name,
        "total_matched": len(results),
        "verified_count": len(results),
        "candidate_count": 0,
        "approved_listings": approved_listings,
        "vendors": results
    }


def _fetch_approved_material_listings(db: Session, material_id: str, town: Optional[str] = None) -> list:
    rows = (
        db.query(VendorProductListing, Vendor)
        .join(Vendor, Vendor.id == VendorProductListing.vendor_id)
        .filter(
            VendorProductListing.material_id == material_id,
            VendorProductListing.is_active == True,
            VendorProductListing.listing_status == "approved",
            Vendor.is_active == True,
            Vendor.is_verified == True,
            Vendor.is_public_directory == True,
        )
        .order_by(VendorProductListing.updated_at.desc())
        .all()
    )
    items = []
    for pl, v in rows:
        locs = []
        if pl.delivery_locations:
            try:
                parsed = json.loads(pl.delivery_locations)
                if isinstance(parsed, list):
                    locs = [str(x).strip() for x in parsed if str(x).strip()]
            except Exception:
                locs = [x.strip() for x in str(pl.delivery_locations).split(",") if x.strip()]
        if town and town.strip():
            needle = town.strip().lower()
            if needle not in (v.town or "").lower() and not any(needle in loc.lower() for loc in locs):
                continue
        paise = int(pl.unit_price_paise) if pl.unit_price_paise is not None else None
        items.append({
            "id": pl.id,
            "vendor_id": v.id,
            "vendor_name": v.name,
            "vendor_town": v.town,
            "vendor_is_verified": True,
            "material_id": pl.material_id,
            "product_name": pl.product_name,
            "brand": pl.brand,
            "specification": pl.specification,
            "unit": pl.unit,
            "unit_price_paise": paise,
            "unit_price_inr": f"₹{paise / 100:,.2f}" if paise is not None else None,
            "gst_rate_bps": int(pl.gst_rate_bps) if pl.gst_rate_bps is not None else None,
            "gst_included": bool(pl.gst_included),
            "availability_status": pl.availability_status,
            "min_order_qty": int(pl.min_order_qty) if pl.min_order_qty is not None else None,
            "delivery_locations": locs,
            "updated_at": pl.updated_at.isoformat() if pl.updated_at else None,
        })
    return items


@router.get("/materials/{material_id}/listings")
def get_material_approved_listings(
    material_id: str,
    town: Optional[str] = Query(None),
    db: Session = Depends(get_db),
):
    """Builder-facing approved supplier product listings for a canonical material (strictly verified suppliers)."""
    material = db.query(Material).filter(or_(Material.id == material_id, Material.material_code == material_id)).first()
    if not material:
        raise HTTPException(status_code=404, detail="Material not found")
    listings = _fetch_approved_material_listings(db, material.id, town=town)
    return {
        "material_id": material.id,
        "material_code": material.material_code,
        "material_name": material.name,
        "total": len(listings),
        "listings": listings,
    }

@router.get("/units")
def list_material_units():
    """List canonical units and their measurement dimension."""
    return {
        "units": [
            {"unit": unit, "dimension": meta[0], "base_factor": str(meta[1])}
            for unit, meta in sorted(CANONICAL_UNITS.items())
        ]
    }


@router.get("/units/convert")
def convert_material_unit(
    quantity: float = Query(..., ge=0),
    from_unit: str = Query(..., min_length=1),
    to_unit: str = Query(..., min_length=1),
    material: Optional[str] = Query(None, description="Material name for material-aware conversions, e.g. cement, steel, bricks"),
    confirmed: bool = Query(False, description="Explicitly confirm a material-specific cross-dimension conversion"),
):
    """Convert a quantity between units (e.g. kg -> Tonnes).

    Same-dimension conversions always work. Cross-dimension conversions
    (e.g. cement Bags -> Tonnes) are applied only when an explicit material
    rule exists AND `confirmed=true`; otherwise the original quantity/unit
    is returned untouched with `requires_confirmation=true`. Truly
    incompatible, ambiguous, or unsupported conversions (e.g. invented sand
    'Load' sizes) are rejected with a 400.
    """
    try:
        result = convert_with_material(
            quantity,
            from_unit,
            to_unit,
            material=material,
            confirmed=confirmed,
        )
    except ValueError as exc:
        raise HTTPException(status_code=400, detail=str(exc))
    if not result.get("compatible"):
        raise HTTPException(status_code=400, detail=result.get("detail", "Incompatible unit conversion"))
    return result

@router.get("/service-categories")
def list_service_categories(db: Session = Depends(get_db)):
    """List service categories with their service counts."""
    rows = db.query(ServiceCategory).order_by(ServiceCategory.sort_order, ServiceCategory.name).all()
    return [
        {
            "id": c.id,
            "name": c.name,
            "slug": c.slug,
            "description": c.description,
            "service_count": db.query(Service).filter(Service.service_category_id == c.id).count(),
        }
        for c in rows
    ]


@router.get("/services")
def list_services(
    category_id: Optional[str] = Query(None),
    q: Optional[str] = Query(None, min_length=1),
    db: Session = Depends(get_db),
):
    """List bookable services for vendor service listings and service RFQs."""
    query = db.query(Service).filter(Service.is_active == True)
    if category_id:
        query = query.filter(Service.service_category_id == category_id)
    if q:
        like = f"%{q.strip()}%"
        query = query.filter(or_(Service.name.ilike(like), Service.service_code.ilike(like)))
    rows = query.order_by(Service.name).limit(500).all()
    cats = {c.id: c.name for c in db.query(ServiceCategory).all()}
    return {
        "total": len(rows),
        "services": [
            {
                "id": s.id,
                "service_code": s.service_code,
                "name": s.name,
                "slug": s.slug,
                "service_category_id": s.service_category_id,
                "service_category_name": cats.get(s.service_category_id),
                "provider_type": s.provider_type,
                "pricing_unit": s.pricing_unit,
                "description": s.description,
            }
            for s in rows
        ],
    }
