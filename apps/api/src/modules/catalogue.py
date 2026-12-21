import json
from typing import Optional, List
from fastapi import APIRouter, Depends, Query, HTTPException
from sqlalchemy.orm import Session
from sqlalchemy import or_, func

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
    q: Optional[str] = Query(None, description="Search query across material name and specs"),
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
    """Search and paginate across canonical material items and aliases"""
    query = db.query(Material).filter(Material.is_active == True)

    if category_id:
        query = query.filter(Material.category_id == category_id)
    if subcategory_id:
        query = query.filter(Material.subcategory_id == subcategory_id)
    if q and q.strip():
        search_pattern = f"%{q.strip()}%"
        alias_mat_ids = [
            r[0] for r in db.query(MaterialAlias.material_id).filter(MaterialAlias.alias_name.ilike(search_pattern)).all()
        ]
        conds = [
            Material.name.ilike(search_pattern),
            Material.spec.ilike(search_pattern),
            Material.material_code.ilike(search_pattern),
        ]
        if alias_mat_ids:
            conds.append(Material.id.in_(alias_mat_ids))
        query = query.filter(or_(*conds))

    if brand_id or product_id or (brand and brand.strip()):
        from packages.db.models.catalogue_hierarchy import Brand as CatalogueBrand, CatalogueProduct as CatalogueProductModel
        hierarchy_query = (
            db.query(CatalogueProductModel.material_id)
            .outerjoin(CatalogueBrand, CatalogueBrand.id == CatalogueProductModel.brand_id)
            .filter(CatalogueProductModel.is_active == True)
        )
        if brand_id:
            hierarchy_query = hierarchy_query.filter(CatalogueProductModel.brand_id == brand_id)
        if product_id:
            hierarchy_query = hierarchy_query.filter(CatalogueProductModel.id == product_id)
        if brand and brand.strip():
            hierarchy_query = hierarchy_query.filter(CatalogueBrand.name.ilike(f"%{brand.strip()}%"))
        if not include_unverified_products:
            hierarchy_query = hierarchy_query.filter(func.lower(CatalogueProductModel.verification_status) == "verified")
        hierarchy_mat_ids = [row[0] for row in hierarchy_query.distinct().all()]
        query = query.filter(Material.id.in_(hierarchy_mat_ids or ["__no_catalogue_product_match__"]))

    total = query.count()
    items = query.order_by(Material.id).offset((page - 1) * limit).limit(limit).all()

    subcat_ids = list({m.subcategory_id for m in items if m.subcategory_id})
    subcats = {s.id: s.name for s in db.query(Subcategory.id, Subcategory.name).filter(Subcategory.id.in_(subcat_ids)).all()} if subcat_ids else {}
    cat_ids = list({m.category_id for m in items if m.category_id})
    cats = {c.id: c.name for c in db.query(Category.id, Category.name).filter(Category.id.in_(cat_ids)).all()} if cat_ids else {}

    return {
        "total": total,
        "page": page,
        "limit": limit,
        "pages": (total + limit - 1) // limit,
        "items": [
            {
                "id": m.id,
                "material_code": m.material_code,
                "category_id": m.category_id,
                "category_name": cats.get(m.category_id, "General"),
                "subcategory_id": m.subcategory_id,
                "subcategory_name": subcats.get(m.subcategory_id, "General"),
                "name": m.name,
                "spec": m.spec,
                "grade_variant": m.grade_variant,
                "unit": m.unit
            } for m in items
        ]
    }


def _norm_text(v: str) -> str:
    import re
    v = (v or "").strip().lower()
    v = re.sub(r"[^a-z0-9]+", " ", v)
    return re.sub(r"\s+", " ", v).strip()


def _score_match(q: str, *fields: str) -> tuple[int, str]:
    nq = _norm_text(q)
    if not nq:
        return (0, "")
    best = (0, "")
    labels = ["name","spec","grade","code","alias","brand","product","variant"]
    for label, f in zip(labels, fields):
        nf = _norm_text(f)
        if not nf:
            continue
        if nf == nq:
            return (100, f"exact_{label}")
        if nf.startswith(nq) or any(part.startswith(nq) for part in nf.split()):
            if best[0] < 80: best = (80, f"prefix_{label}")
        if nq in nf:
            if best[0] < 60: best = (60, f"contains_{label}")
        if len(nq) >= 4 and abs(len(nq)-len(nf)) <= 1:
            overlap = len(set(nq) & set(nf))
            if overlap >= max(3, len(set(nq))-1) and best[0] < 40:
                best = (40, f"fuzzy_{label}")
    return best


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
    """Ranked material search across material/alias/brand/product/variant with stable pagination."""
    query = db.query(Material).filter(Material.is_active == True)
    if category_id:
        query = query.filter(Material.category_id == category_id)
    if subcategory_id:
        query = query.filter(Material.subcategory_id == subcategory_id)
    mats = query.all()
    mat_ids = [m.id for m in mats]
    alias_rows = db.query(MaterialAlias).filter(MaterialAlias.material_id.in_(mat_ids)).all() if mat_ids else []
    aliases_by_mat = {}
    for a in alias_rows:
        aliases_by_mat.setdefault(a.material_id, []).append(a.alias_name)
    brands_by_mat = {}
    products_by_mat = {}
    variants_by_mat = {}
    try:
        from packages.db.models.catalogue_hierarchy import Brand, CatalogueProduct, CatalogueOrderableVariant
        prod_rows = db.query(CatalogueProduct).filter(CatalogueProduct.material_id.in_(mat_ids), CatalogueProduct.is_active == True).all() if mat_ids else []
        if brand_id:
            prod_rows = [p for p in prod_rows if p.brand_id == brand_id]
        if product_id:
            prod_rows = [p for p in prod_rows if p.id == product_id]
        if not include_unverified_products:
            prod_rows = [p for p in prod_rows if (p.verification_status or '').lower() == 'verified']
        brand_ids = [p.brand_id for p in prod_rows if p.brand_id]
        brand_rows = db.query(Brand).filter(Brand.id.in_(brand_ids)).all() if brand_ids else []
        bname = {b.id: b.name for b in brand_rows}
        prod_ids = [p.id for p in prod_rows]
        var_rows = db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.product_id.in_(prod_ids), CatalogueOrderableVariant.is_active == True).all() if prod_ids else []
        for p in prod_rows:
            products_by_mat.setdefault(p.material_id, []).append(p.name)
            if p.brand_id and bname.get(p.brand_id):
                brands_by_mat.setdefault(p.material_id, []).append(bname[p.brand_id])
        for v in var_rows:
            variants_by_mat.setdefault(v.material_id, []).append(v.display_label)
    except Exception:
        pass

    qnorm = _norm_text(q)
    results = []
    for m in mats:
        alias_text = " ".join(aliases_by_mat.get(m.id, []))
        brand_text = " ".join(brands_by_mat.get(m.id, []))
        product_text = " ".join(products_by_mat.get(m.id, []))
        variant_text = " ".join(variants_by_mat.get(m.id, []))
        if brand and _norm_text(brand) not in _norm_text(brand_text):
            continue
        if (brand_id or product_id) and m.id not in products_by_mat:
            continue
        score, reason = _score_match(q, m.name or "", m.spec or "", m.grade_variant or "", m.material_code or "", alias_text, brand_text, product_text, variant_text)
        if qnorm and score == 0:
            continue
        results.append((score, m, reason))
    results.sort(key=lambda x: (-x[0], (x[1].name or "").lower(), x[1].id))
    total = len(results)
    start = (page-1)*limit
    page_rows = results[start:start+limit]
    subcat_ids = list({m.subcategory_id for _,m,_ in page_rows if m.subcategory_id})
    subcats = {s.id: s.name for s in db.query(Subcategory.id, Subcategory.name).filter(Subcategory.id.in_(subcat_ids)).all()} if subcat_ids else {}
    cat_ids = list({m.category_id for _,m,_ in page_rows if m.category_id})
    cats = {c.id: c.name for c in db.query(Category.id, Category.name).filter(Category.id.in_(cat_ids)).all()} if cat_ids else {}
    return {
        "total": total,
        "page": page,
        "limit": limit,
        "pages": (total + limit - 1) // limit,
        "items": [{
            "id": m.id,
            "material_code": m.material_code,
            "category_id": m.category_id,
            "category_name": cats.get(m.category_id, "General"),
            "subcategory_id": m.subcategory_id,
            "subcategory_name": subcats.get(m.subcategory_id, "General"),
            "name": m.name,
            "spec": m.spec,
            "grade_variant": m.grade_variant,
            "unit": m.unit,
            "match_score": score,
            "match_reason": reason,
            "brands": sorted(set(brands_by_mat.get(m.id, [])))[:10],
            "product_count": len(products_by_mat.get(m.id, [])),
            "orderable_variant_count": len(variants_by_mat.get(m.id, [])),
        } for score,m,reason in page_rows]
    }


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
