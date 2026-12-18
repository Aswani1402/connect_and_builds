from typing import Optional
from fastapi import APIRouter, Depends, HTTPException, Query
from sqlalchemy import or_
from sqlalchemy.orm import Session

from packages.db.session import get_db
from packages.db.models import (
    ServiceCategory,
    Service,
    Vendor,
    VendorCategoryMapping,
    VendorServiceMapping,
)

router = APIRouter(prefix="/services", tags=["Services & Equipment Rental"])


@router.get("/categories")
def list_service_categories(db: Session = Depends(get_db)):
    """List persisted service groups with real DB service and provider counts."""
    cats = (
        db.query(ServiceCategory)
        .filter(ServiceCategory.is_active == True)
        .order_by(ServiceCategory.sort_order.asc(), ServiceCategory.name.asc())
        .all()
    )
    results = []
    for cat in cats:
        svc_rows = (
            db.query(Service.id)
            .filter(Service.service_category_id == cat.id, Service.is_active == True)
            .all()
        )
        svc_ids = [r[0] for r in svc_rows]
        if svc_ids:
            verified_cnt = (
            db.query(VendorServiceMapping.vendor_id)
            .join(Vendor, Vendor.id == VendorServiceMapping.vendor_id)
            .filter(
                VendorServiceMapping.service_id.in_(svc_ids),
                VendorServiceMapping.is_active == True,
                VendorServiceMapping.mapping_status == "verified",
                    Vendor.is_active == True,
                    Vendor.is_public_directory == True,
                    Vendor.is_verified == True,
                )
                .distinct()
                .count()
            )
            candidate_cnt = (
                db.query(VendorServiceMapping.vendor_id)
                .join(Vendor, Vendor.id == VendorServiceMapping.vendor_id)
                .filter(
                    VendorServiceMapping.service_id.in_(svc_ids),
                    VendorServiceMapping.is_active == True,
                    VendorServiceMapping.mapping_status == "verified",
                    Vendor.is_active == True,
                    Vendor.is_public_directory == True,
                )
                .distinct()
                .count()
            )
        else:
            verified_cnt = 0
            candidate_cnt = 0

        results.append({
            "id": cat.id,
            "name": cat.name,
            "slug": cat.slug,
            "description": cat.description,
            "sort_order": cat.sort_order,
            "services_count": len(svc_ids),
            "verified_providers_count": verified_cnt,
            "mapped_providers_count": candidate_cnt,
        })
    return results


@router.get("")
def list_services(
    q: Optional[str] = Query(None),
    category_id: Optional[str] = Query(None),
    provider_type: Optional[str] = Query(None),
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    db: Session = Depends(get_db),
):
    """Search and paginate persisted construction services and equipment rentals."""
    query = db.query(Service).filter(Service.is_active == True)
    if category_id:
        query = query.filter(Service.service_category_id == category_id)
    if provider_type:
        query = query.filter(Service.provider_type == provider_type)
    if q and q.strip():
        pat = f"%{q.strip()}%"
        query = query.filter(or_(Service.name.ilike(pat), Service.description.ilike(pat)))

    total = query.count()
    items = query.order_by(Service.service_code.asc(), Service.name.asc()).offset((page - 1) * limit).limit(limit).all()

    cat_ids = list({s.service_category_id for s in items})
    cats = (
        {c.id: c.name for c in db.query(ServiceCategory.id, ServiceCategory.name).filter(ServiceCategory.id.in_(cat_ids)).all()}
        if cat_ids
        else {}
    )

    results = []
    for svc in items:
        mapped_cnt = (
            db.query(VendorServiceMapping.vendor_id)
            .join(Vendor, Vendor.id == VendorServiceMapping.vendor_id)
            .filter(
                VendorServiceMapping.service_id == svc.id,
                VendorServiceMapping.is_active == True,
                VendorServiceMapping.mapping_status == "verified",
                Vendor.is_active == True,
                Vendor.is_public_directory == True,
            )
            .distinct()
            .count()
        )
        results.append({
            "id": svc.id,
            "service_code": svc.service_code,
            "service_category_id": svc.service_category_id,
            "category_name": cats.get(svc.service_category_id, "Services"),
            "name": svc.name,
            "slug": svc.slug,
            "provider_type": svc.provider_type,
            "description": svc.description,
            "pricing_unit": svc.pricing_unit,
            "rfq_details_prompt": svc.rfq_details_prompt,
            "mapped_providers_count": mapped_cnt,
        })

    return {
        "total": total,
        "page": page,
        "limit": limit,
        "pages": (total + limit - 1) // limit,
        "items": results,
    }


@router.get("/{service_ref}")
def get_service_detail(service_ref: str, db: Session = Depends(get_db)):
    svc = (
        db.query(Service)
        .filter(or_(Service.id == service_ref, Service.service_code == service_ref, Service.slug == service_ref))
        .first()
    )
    if not svc:
        raise HTTPException(status_code=404, detail="Service not found")
    cat = db.query(ServiceCategory).filter(ServiceCategory.id == svc.service_category_id).first()
    mapped_cnt = (
        db.query(VendorServiceMapping.vendor_id)
        .join(Vendor, Vendor.id == VendorServiceMapping.vendor_id)
        .filter(
            VendorServiceMapping.service_id == svc.id,
            VendorServiceMapping.is_active == True,
            VendorServiceMapping.mapping_status == "verified",
            Vendor.is_active == True,
            Vendor.is_public_directory == True,
        )
        .distinct()
        .count()
    )
    return {
        "id": svc.id,
        "service_code": svc.service_code,
        "name": svc.name,
        "slug": svc.slug,
        "provider_type": svc.provider_type,
        "description": svc.description,
        "pricing_unit": svc.pricing_unit,
        "rfq_details_prompt": svc.rfq_details_prompt,
        "category": {"id": cat.id, "name": cat.name, "slug": cat.slug} if cat else None,
        "mapped_providers_count": mapped_cnt,
    }


@router.get("/{service_ref}/vendors")
def get_service_vendors(
    service_ref: str,
    town: Optional[str] = Query(None),
    verified_only: bool = Query(False),
    db: Session = Depends(get_db),
):
    """Retrieve providers mapped to a specific service or equipment rental type."""
    svc = (
        db.query(Service)
        .filter(or_(Service.id == service_ref, Service.service_code == service_ref, Service.slug == service_ref))
        .first()
    )
    if not svc:
        raise HTTPException(status_code=404, detail="Service not found")

    matched = {}

    # 1. Explicit VendorServiceMapping rows (verified vs candidate)
    vsm_rows = (
        db.query(VendorServiceMapping, Vendor)
        .join(Vendor, Vendor.id == VendorServiceMapping.vendor_id)
        .filter(
            VendorServiceMapping.service_id == svc.id,
            VendorServiceMapping.is_active == True,
            VendorServiceMapping.mapping_status == "verified",
            Vendor.is_active == True,
            Vendor.is_public_directory == True,
        )
        .all()
    )
    for mapping, vendor in vsm_rows:
        mtype = "verified_mapping"
        expl = f"Admin-verified provider for '{svc.name}'"
        matched[vendor.id] = {
            "vendor": vendor,
            "mapping": mapping,
            "match_types": [mtype],
            "match_explanations": [expl],
        }

    results = []
    verified_count = 0
    for item in matched.values():
        v = item["vendor"]
        if town and town.strip() and town.strip().lower() not in (v.town or "").lower():
            continue
        if not v.is_verified:
            continue
        verified_count += 1
        primary = item["match_types"][0]
        mapping = item["mapping"]
        results.append({
            "vendor_id": v.id,
            "name": v.name,
            "town": v.town,
            "district": v.district,
            "state": v.state,
            "pincode": v.pincode,
            "verification_status": v.verification_status,
            "is_verified": bool(v.is_verified),
            "products_summary": v.products_summary,
            "service_unit": mapping.service_unit if mapping and mapping.service_unit else svc.pricing_unit,
            "service_area": mapping.service_area if mapping and mapping.service_area else f"{v.town}, {v.district}",
            "mapping_status": mapping.mapping_status if mapping else "candidate",
            "match_type": primary,
            "match_types": item["match_types"],
            "match_explanation": "; ".join(item["match_explanations"]),
            "phone_masked": v.phone or "",
            "phone": v.phone or "",
        })

    def _rank(r):
        score = 0
        if r["match_type"] == "verified_mapping":
            score += 20
        elif r["match_type"] == "candidate_mapping":
            score += 10
        if r["is_verified"]:
            score += 5
        return (-score, r["name"].lower())

    results.sort(key=_rank)
    approved_vendors = [r for r in results if r["mapping_status"] == "verified" and r["is_verified"]]
    return {
        "service_id": svc.id,
        "service_code": svc.service_code,
        "service_name": svc.name,
        "pricing_unit": svc.pricing_unit,
        "total_matched": len(results),
        "verified_count": verified_count,
        "candidate_count": 0,
        "approved_count": len(approved_vendors),
        "approved_vendors": approved_vendors,
        "candidate_vendors": [],
        "vendors": results,
    }
