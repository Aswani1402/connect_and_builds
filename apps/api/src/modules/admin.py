from datetime import datetime, timezone
import json
from typing import Optional
from pydantic import BaseModel
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session
from sqlalchemy import func

from packages.db.session import get_db
from packages.db.models import (
    Material, MaterialAlias, Category, Subcategory, ServiceCategory, Service,
    Vendor, VendorVerification, VendorMaterialMapping, VendorServiceMapping,
    VendorProductListing,
    RFQ, Quote, PurchaseOrder, AuditLog, Organization, User
)
from apps.api.src.core.security import require_roles, log_audit_event

router = APIRouter(prefix="/admin", tags=["Platform Administration & Metrics"])

class VerificationReviewRequest(BaseModel):
    decision: str # approve, reject
    notes: Optional[str] = None
    reason: Optional[str] = None

class CatalogueReviewActionRequest(BaseModel):
    action: str # approve, reject, request_verification
    reason: Optional[str] = None

@router.get("/overview")
def get_admin_overview(user = Depends(require_roles("admin")), db: Session = Depends(get_db)):
    """System-wide operational metrics and launch stats"""
    total_materials = db.query(Material).count()
    total_categories = db.query(Category).count()
    total_subcategories = db.query(Subcategory).count()
    total_service_categories = db.query(ServiceCategory).count()
    total_services = db.query(Service).count()
    total_vendors = db.query(Vendor).count()
    verified_vendors = db.query(Vendor).filter(Vendor.is_verified == True).count()
    pending_verifications = db.query(VendorVerification).filter(VendorVerification.status == "pending").count()
    candidate_material_mappings = db.query(VendorMaterialMapping).filter(VendorMaterialMapping.mapping_status == "candidate").count()
    candidate_service_mappings = db.query(VendorServiceMapping).filter(VendorServiceMapping.mapping_status == "candidate").count()
    duplicate_flagged_vendors = db.query(Vendor).filter(Vendor.duplicate_review_status == "needs_review").count()
    total_rfqs = db.query(RFQ).count()
    total_quotes = db.query(Quote).count()
    total_pos = db.query(PurchaseOrder).count()

    return {
        "catalogue": {
            "categories": total_categories,
            "subcategories": total_subcategories,
            "materials": total_materials,
            "service_categories": total_service_categories,
            "services": total_services,
        },
        "vendors": {
            "total_directory_records": total_vendors,
            "verified_records": verified_vendors,
            "pending_claims": pending_verifications,
            "candidate_material_mappings": candidate_material_mappings,
            "candidate_service_mappings": candidate_service_mappings,
            "duplicate_review_flagged": duplicate_flagged_vendors,
        },
        "procurement": {
            "rfqs": total_rfqs,
            "quotes": total_quotes,
            "purchase_orders": total_pos
        }
    }

@router.get("/catalogue/review")
def catalogue_review_queue(
    limit: int = Query(100, ge=1, le=500),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Read-only catalogue review queue for unresolved materials, aliases, brands, products and variant templates."""
    from packages.db.models.catalogue_hierarchy import (
        Brand, CatalogueProduct, CatalogueProductVariant,
        CatalogueOrderableVariant, CatalogueSourceMapping,
    )

    terminal_review_statuses = ["matched_unique_preserve_id", "mapped", "approved", "rejected"]
    review_filter = ~CatalogueSourceMapping.mapping_status.in_(terminal_review_statuses)
    type_rows = db.query(
        CatalogueSourceMapping.source_record_type,
        func.count(CatalogueSourceMapping.id),
    ).filter(review_filter).group_by(CatalogueSourceMapping.source_record_type).all()
    status_rows = db.query(
        CatalogueSourceMapping.mapping_status,
        func.count(CatalogueSourceMapping.id),
    ).filter(review_filter).group_by(CatalogueSourceMapping.mapping_status).all()
    review_rows = (
        db.query(CatalogueSourceMapping)
        .filter(review_filter)
        .order_by(CatalogueSourceMapping.source_record_type, CatalogueSourceMapping.source_record_key)
        .limit(limit)
        .all()
    )

    counts = {
        "materials": db.query(Material).count(),
        "active_materials": db.query(Material).filter(Material.is_active == True).count(),
        "categories": db.query(Category).count(),
        "subcategories": db.query(Subcategory).count(),
        "material_aliases": db.query(MaterialAlias).count(),
        "brands_total": db.query(Brand).count(),
        "brands_needs_verification": db.query(Brand).filter(func.lower(Brand.verification_status) == "needs verification").count(),
        "products_total": db.query(CatalogueProduct).count(),
        "products_needs_verification": db.query(CatalogueProduct).filter(func.lower(CatalogueProduct.verification_status) == "needs verification").count(),
        "product_variants_total": db.query(CatalogueProductVariant).count(),
        "orderable_variants_total": db.query(CatalogueOrderableVariant).count(),
        "orderable_variants_orderable": db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.is_orderable == True).count(),
        "source_mappings_total": db.query(CatalogueSourceMapping).count(),
        "review_queue_total": db.query(CatalogueSourceMapping).filter(review_filter).count(),
        "approved_review_mappings": db.query(CatalogueSourceMapping).filter(CatalogueSourceMapping.mapping_status == "approved").count(),
        "rejected_review_mappings": db.query(CatalogueSourceMapping).filter(CatalogueSourceMapping.mapping_status == "rejected").count(),
    }
    items = [{
        "id": row.id,
        "source_record_type": row.source_record_type,
        "source_record_key": row.source_record_key,
        "canonical_entity_type": row.canonical_entity_type,
        "canonical_entity_id": row.canonical_entity_id,
        "mapping_status": row.mapping_status,
        "notes": row.notes,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    } for row in review_rows]

    return {
        "counts": counts,
        "review_counts_by_type": dict(type_rows),
        "review_counts_by_status": dict(status_rows),
        "review_items": items,
        "limit": limit,
    }


@router.post("/catalogue/review/source-mappings/{mapping_id}/transition")
def transition_catalogue_review(
    mapping_id: str,
    req: CatalogueReviewActionRequest,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    from packages.db.models.catalogue_hierarchy import CatalogueSourceMapping

    mapping = db.query(CatalogueSourceMapping).filter(CatalogueSourceMapping.id == mapping_id).first()
    if not mapping:
        raise HTTPException(status_code=404, detail="Catalogue review record not found")

    action = (req.action or "").strip().lower()
    if action not in {"approve", "reject", "request_verification"}:
        raise HTTPException(status_code=400, detail="Action must be approve, reject, or request_verification")

    if mapping.mapping_status in {"matched_unique_preserve_id", "mapped"}:
        raise HTTPException(status_code=400, detail="Matched source mappings are not review-queue records")
    if mapping.mapping_status in {"approved", "rejected"}:
        raise HTTPException(status_code=409, detail=f"Review record is already {mapping.mapping_status}")

    reason = (req.reason or "").strip() or None
    if action in {"reject", "request_verification"} and not reason:
        raise HTTPException(status_code=400, detail="A reason is required for rejection or verification requests")

    try:
        notes_data = json.loads(mapping.notes) if mapping.notes else {}
    except (TypeError, ValueError):
        notes_data = {"raw_notes": mapping.notes}
    if not isinstance(notes_data, dict):
        notes_data = {"raw_notes": mapping.notes}

    now_utc = datetime.now(timezone.utc)

    if action == "approve":
        if mapping.source_record_type != "material_alias_candidate":
            raise HTTPException(
                status_code=400,
                detail="Approve is enabled only for resolved material alias candidates. Brand, product, manufacturer and variant evidence requires primary-source verification; reject or request verification instead.",
            )
        if not mapping.canonical_entity_id or not mapping.canonical_entity_id.startswith("mat_"):
            raise HTTPException(status_code=400, detail="Alias candidate is not linked to an existing material; resolve the material mapping before approval")

        alias_name = (notes_data.get("alias_name") or "").strip()
        if not alias_name:
            raise HTTPException(status_code=400, detail="Alias evidence is missing alias_name")

        material = db.query(Material).filter(Material.id == mapping.canonical_entity_id).first()
        if not material:
            raise HTTPException(status_code=404, detail="Linked material not found")

        alias_exists = db.query(MaterialAlias).filter(
            MaterialAlias.material_id == material.id,
            func.lower(MaterialAlias.alias_name) == alias_name.lower(),
        ).first()
        if not alias_exists:
            db.add(MaterialAlias(
                material_id=material.id,
                alias_name=alias_name,
                locale=(notes_data.get("locale") or "en"),
            ))

        mapping.mapping_status = "approved"
        audit_action = "CATALOGUE_REVIEW_APPROVED"
        audit_details = {
            "source_record_type": mapping.source_record_type,
            "canonical_entity_id": mapping.canonical_entity_id,
            "alias_name": alias_name,
            "reason": reason,
        }
    else:
        new_status = "rejected" if action == "reject" else "needs_verification"
        mapping.mapping_status = new_status
        audit_action = "CATALOGUE_REVIEW_REJECTED" if action == "reject" else "CATALOGUE_REVIEW_REQUESTED_VERIFICATION"
        audit_details = {
            "source_record_type": mapping.source_record_type,
            "canonical_entity_id": mapping.canonical_entity_id,
            "reason": reason,
        }

    notes_data["admin_review"] = {
        "action": action,
        "reason": reason,
        "by": user.id,
        "at": now_utc.isoformat(),
    }
    mapping.notes = json.dumps(notes_data, ensure_ascii=False)
    mapping.updated_at = now_utc
    db.commit()

    log_audit_event(
        db,
        audit_action,
        "catalogue_source_mapping",
        mapping.id,
        user=user,
        details=audit_details,
    )

    return {
        "status": "success",
        "id": mapping.id,
        "source_record_type": mapping.source_record_type,
        "canonical_entity_id": mapping.canonical_entity_id,
        "mapping_status": mapping.mapping_status,
        "reviewed_by": user.id,
        "reviewed_at": now_utc.isoformat(),
    }


@router.get("/verifications")
def list_pending_verifications(
    status: Optional[str] = Query(None, description="Filter by status: pending, approved, rejected"),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    q = db.query(VendorVerification)
    if status and status in {"pending", "approved", "rejected"}:
        q = q.filter(VendorVerification.status == status)
    verifs = q.order_by(VendorVerification.created_at.desc()).all()
    results = []
    for v in verifs:
        vendor = db.query(Vendor).filter(Vendor.id == v.vendor_id).first()
        reviewer = db.query(User).filter(User.id == v.reviewed_by).first() if v.reviewed_by else None
        results.append({
            "id": v.id,
            "vendor_id": v.vendor_id,
            "vendor_name": vendor.name if vendor else "Unknown",
            "vendor_town": vendor.town if vendor else None,
            "vendor_phone": vendor.phone if vendor else None,
            "vendor_is_verified": bool(vendor.is_verified) if vendor else False,
            "status": v.status,
            "document_type": v.document_type,
            "document_url": v.document_url,
            "requested_by": getattr(v, "requested_by", None),
            "reviewed_by": v.reviewed_by,
            "reviewer_name": reviewer.full_name if reviewer else None,
            "reviewed_at": v.reviewed_at.isoformat() if getattr(v, "reviewed_at", None) else None,
            "reviewer_notes": v.reviewer_notes,
            "rejection_reason": getattr(v, "rejection_reason", None),
            "created_at": v.created_at.isoformat(),
        })
    return results

@router.post("/verifications/{verification_id}/review")
def review_verification(
    verification_id: str,
    req: VerificationReviewRequest,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    v = db.query(VendorVerification).filter(VendorVerification.id == verification_id).first()
    if not v:
        raise HTTPException(status_code=404, detail="Verification request not found")

    vendor = db.query(Vendor).filter(Vendor.id == v.vendor_id).first()
    now_utc = datetime.now(timezone.utc)
    decision = (req.decision or "").strip().lower()
    reason_text = (req.reason or req.notes or "").strip() or None

    if decision == "approve":
        v.status = "approved"
        v.reviewed_by = user.id
        v.reviewed_at = now_utc
        v.reviewer_notes = reason_text or req.notes
        v.rejection_reason = None
        if vendor:
            vendor.is_verified = True
            vendor.verification_status = "verified"
            vendor.is_public_directory = True
    elif decision == "reject":
        if not reason_text:
            raise HTTPException(status_code=400, detail="A rejection reason or reviewer note is required when rejecting.")
        v.status = "rejected"
        v.reviewed_by = user.id
        v.reviewed_at = now_utc
        v.reviewer_notes = reason_text
        v.rejection_reason = reason_text
        if vendor:
            vendor.is_verified = False
            vendor.verification_status = "rejected"
    else:
        raise HTTPException(status_code=400, detail="Decision must be 'approve' or 'reject'")

    db.commit()
    db.refresh(v)
    log_audit_event(
        db,
        "VENDOR_VERIFICATION_REVIEWED",
        "vendor_verification",
        v.id,
        user=user,
        details={"decision": decision, "vendor_id": v.vendor_id, "reason": reason_text},
    )

    return {
        "status": "success",
        "verification_id": v.id,
        "vendor_id": v.vendor_id,
        "new_status": v.status,
        "reviewed_by": v.reviewed_by,
        "reviewed_at": v.reviewed_at.isoformat() if v.reviewed_at else None,
        "rejection_reason": v.rejection_reason,
    }

@router.get("/audit-logs")
def list_audit_logs(
    limit: int = Query(100, ge=1, le=500),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    """Inspect system audit trail"""
    logs = db.query(AuditLog).order_by(AuditLog.created_at.desc()).limit(limit).all()
    return [
        {
            "id": l.id,
            "action": l.action,
            "entity_type": l.entity_type,
            "entity_id": l.entity_id,
            "user_id": l.user_id,
            "org_id": l.org_id,
            "details": l.details,
            "created_at": l.created_at.isoformat()
        } for l in logs
    ]

class AddMaterialRequest(BaseModel):
    name: str
    category_id: str
    subcategory_id: Optional[str] = None
    unit: str = "Unit"
    spec: Optional[str] = None

@router.get("/vendors")
def list_admin_vendors(
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=200),
    duplicate_review: Optional[str] = Query(None),
    verified_only: bool = Query(False),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    query = db.query(Vendor)
    if duplicate_review:
        query = query.filter(Vendor.duplicate_review_status == duplicate_review)
    if verified_only:
        query = query.filter(Vendor.is_verified == True)
    total = query.count()
    vendors = query.order_by(Vendor.name).offset((page - 1) * limit).limit(limit).all()
    return {
        "total": total,
        "page": page,
        "limit": limit,
        "vendors": [
            {
                "id": v.id,
                "name": v.name,
                "town": v.town,
                "phone": v.phone,
                "contact_person": v.contact_person,
                "is_verified": v.is_verified,
                "verification_status": v.verification_status,
                "trust_level": getattr(v, "trust_level", "unverified"),
                "lead_origin": getattr(v, "lead_origin", "legacy_directory"),
                "duplicate_review_status": getattr(v, "duplicate_review_status", "clear"),
                "is_active": getattr(v, "is_active", True),
                "is_public_directory": getattr(v, "is_public_directory", True),
            } for v in vendors
        ]
    }

@router.post("/vendors/{vendor_id}/toggle-verify")
def toggle_vendor_verification(
    vendor_id: str,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    vendor = db.query(Vendor).filter(Vendor.id == vendor_id).first()
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")
    vendor.is_verified = not vendor.is_verified
    vendor.verification_status = "verified" if vendor.is_verified else "pending"
    db.commit()
    log_audit_event(db, "VENDOR_STATUS_TOGGLED", "vendor", vendor.id, user=user, details={"is_verified": vendor.is_verified})
    return {"id": vendor.id, "name": vendor.name, "is_verified": vendor.is_verified, "verification_status": vendor.verification_status}

@router.post("/materials")
def add_admin_material(
    req: AddMaterialRequest,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    cat = db.query(Category).filter(Category.id == req.category_id).first()
    if not cat:
        raise HTTPException(status_code=400, detail="Invalid Category ID")
    
    subcat_id = req.subcategory_id
    if not subcat_id:
        subcat = db.query(Subcategory).filter(Subcategory.category_id == cat.id).first()
        subcat_id = subcat.id if subcat else None
    
    if not subcat_id:
        raise HTTPException(status_code=400, detail="Category has no subcategories. Please create a subcategory first.")

    mat = Material(
        category_id=cat.id,
        subcategory_id=subcat_id,
        name=req.name.strip(),
        spec=req.spec.strip() if req.spec else None,
        unit=req.unit.strip() or "Unit"
    )
    db.add(mat)
    db.commit()
    db.refresh(mat)
    log_audit_event(db, "MATERIAL_CREATED", "material", mat.id, user=user)
    return {"id": mat.id, "name": mat.name, "category_id": mat.category_id, "subcategory_id": mat.subcategory_id, "unit": mat.unit}

@router.get("/builders")
def list_admin_builders(
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    from packages.db.models import Project, Requirement
    builders = db.query(User).filter(User.role.in_(["builder", "buyer"])).all()
    results = []
    for b in builders:
        p_count = db.query(Project).filter(Project.org_id == b.org_id).count()
        r_count = db.query(Requirement).filter(Requirement.org_id == b.org_id).count()
        results.append({
            "id": b.id,
            "full_name": b.full_name,
            "email": b.email,
            "phone": b.phone,
            "role": b.role,
            "projects_count": p_count,
            "requirements_count": r_count
        })
    return results


class MappingReviewRequest(BaseModel):
    mapping_type: str  # material or service
    mapping_id: str
    decision: str      # approve/approved/verified or reject/rejected
    notes: Optional[str] = None   # optional reviewer notes for any decision
    reason: Optional[str] = None  # mandatory when decision is "rejected"


_MAPPING_MODELS = {
    "material": VendorMaterialMapping,
    "service": VendorServiceMapping,
}


def _mapping_model(mapping_type: str):
    return _MAPPING_MODELS.get((mapping_type or "").strip().lower())


def _serialize_admin_mapping(db: Session, row, mapping_type: str) -> dict:
    vendor = db.query(Vendor).filter(Vendor.id == row.vendor_id).first()
    if mapping_type == "material":
        target = db.query(Material).filter(Material.id == row.material_id).first()
        target_id = row.material_id
        target_name = target.name if target else target_id
        unit = row.vendor_unit
    else:
        target = db.query(Service).filter(Service.id == row.service_id).first()
        target_id = row.service_id
        target_name = target.name if target else target_id
        unit = row.service_unit
    reviewer = db.query(User).filter(User.id == row.reviewed_by).first() if row.reviewed_by else None
    return {
        "id": row.id,
        "mapping_type": mapping_type,
        "vendor_id": row.vendor_id,
        "vendor_name": vendor.name if vendor else "Unknown",
        "target_id": target_id,
        "target_name": target_name,
        "mapping_status": row.mapping_status,
        "mapping_source": row.mapping_source,
        "unit": unit,
        "service_area": getattr(row, "service_area", None),
        "is_active": bool(row.is_active),
        "notes": row.notes,
        "rejection_reason": row.rejection_reason,
        "reviewed_by": row.reviewed_by,
        "reviewer_name": reviewer.full_name if reviewer else None,
        "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
        "reviewer_notes": row.reviewer_notes,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


@router.get("/mappings")
def list_admin_mappings(
    mapping_status: Optional[str] = Query("candidate"),
    mapping_type: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=300),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    if mapping_type and mapping_type.strip().lower() not in _MAPPING_MODELS:
        raise HTTPException(status_code=400, detail="mapping_type must be material or service")
    if mapping_status and mapping_status not in {"candidate", "verified", "rejected"}:
        raise HTTPException(status_code=400, detail="mapping_status must be candidate, verified, or rejected")

    items = []
    normalized_type = mapping_type.strip().lower() if mapping_type else None
    if normalized_type in (None, "material"):
        mq = db.query(VendorMaterialMapping)
        if mapping_status:
            mq = mq.filter(VendorMaterialMapping.mapping_status == mapping_status)
        for m in mq.order_by(VendorMaterialMapping.created_at.asc()).limit(limit).all():
            items.append(_serialize_admin_mapping(db, m, "material"))
    if normalized_type in (None, "service"):
        sq = db.query(VendorServiceMapping)
        if mapping_status:
            sq = sq.filter(VendorServiceMapping.mapping_status == mapping_status)
        for s in sq.order_by(VendorServiceMapping.created_at.asc()).limit(limit).all():
            items.append(_serialize_admin_mapping(db, s, "service"))
    return {"total": len(items), "mappings": items}


@router.get("/mappings/{mapping_type}/{mapping_id}")
def get_admin_mapping_detail(
    mapping_type: str,
    mapping_id: str,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    model = _mapping_model(mapping_type)
    if model is None:
        raise HTTPException(status_code=400, detail="mapping_type must be material or service")
    row = db.query(model).filter(model.id == mapping_id).first()
    if not row:
        raise HTTPException(status_code=404, detail="Mapping record not found")
    return _serialize_admin_mapping(db, row, mapping_type.strip().lower())


@router.post("/mappings/review")
def review_admin_mapping(
    req: MappingReviewRequest,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    mapping_type = (req.mapping_type or "").strip().lower()
    decision = (req.decision or "").strip().lower()
    model = _mapping_model(mapping_type)
    if model is None:
        raise HTTPException(status_code=400, detail="mapping_type must be material or service")
    if decision in {"approve", "approved", "verify", "verified"}:
        decision = "verified"
    elif decision in {"reject", "rejected"}:
        decision = "rejected"
    else:
        raise HTTPException(status_code=400, detail="Decision must be approve/approved or reject/rejected")

    reason_text = (req.reason or "").strip() or None
    if decision == "rejected":
        if not reason_text:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="A rejection reason is required when rejecting a mapping.",
            )

    row = db.query(model).filter(model.id == req.mapping_id).first()
    if not row:
        raise HTTPException(status_code=404, detail="Mapping record not found")

    # A mapping is reviewed exactly once from candidate state.  The conditional
    # UPDATE below makes this state transition atomic for concurrent reviewers.
    if row.mapping_status != "candidate":
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail=f"This mapping has already been reviewed as {row.mapping_status}.",
        )

    now_utc = datetime.now(timezone.utc)
    reviewer_notes = (req.notes or "").strip() or None
    values = {
        "mapping_status": decision,
        "reviewed_by": user.id,
        "reviewed_at": now_utc,
        "reviewer_notes": reviewer_notes,
        "rejection_reason": reason_text if decision == "rejected" else None,
        "updated_at": now_utc,
    }
    updated = (
        db.query(model)
        .filter(model.id == req.mapping_id, model.mapping_status == "candidate")
        .update(values, synchronize_session=False)
    )
    if updated != 1:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Mapping review conflict: another reviewer has already reviewed this mapping.",
        )

    db.commit()
    row = db.query(model).filter(model.id == req.mapping_id).first()
    log_audit_event(
        db,
        "VENDOR_MAPPING_REVIEWED",
        f"vendor_{mapping_type}",
        row.id,
        user=user,
        details={
            "decision": decision,
            "reason": reason_text,
            "notes": reviewer_notes,
        },
    )
    return {
        "id": row.id,
        "mapping_type": mapping_type,
        "mapping_status": row.mapping_status,
        "reviewed_by": user.id,
        "reviewer_name": user.full_name,
        "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
        "rejection_reason": row.rejection_reason,
    }


@router.get("/duplicate-reviews")
def list_duplicate_reviews(
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    flagged = db.query(Vendor).filter(Vendor.duplicate_review_status == "needs_review").order_by(Vendor.name).all()
    return {
        "total": len(flagged),
        "vendors": [
            {
                "id": v.id,
                "name": v.name,
                "town": v.town,
                "phone": v.phone,
                "lead_origin": getattr(v, "lead_origin", "legacy_directory"),
                "duplicate_review_status": getattr(v, "duplicate_review_status", "clear"),
                "is_verified": v.is_verified,
                "products_summary": v.products_summary,
            }
            for v in flagged
        ],
    }


class ListingReviewRequest(BaseModel):
    decision: str # approved / approve / rejected / reject / request_correction
    notes: Optional[str] = None
    reason: Optional[str] = None


@router.get("/listings")
def list_admin_product_listings(
    listing_status: Optional[str] = Query("pending_review", alias="status"),
    limit: int = Query(100, ge=1, le=300),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    q = db.query(VendorProductListing)
    if listing_status and listing_status in {"pending_review", "approved", "rejected"}:
        q = q.filter(VendorProductListing.listing_status == listing_status)
    rows = q.order_by(VendorProductListing.updated_at.desc()).limit(limit).all()
    results = []
    for pl in rows:
        v = db.query(Vendor).filter(Vendor.id == pl.vendor_id).first()
        mat = db.query(Material).filter(Material.id == pl.material_id).first() if pl.material_id else None
        locs = []
        if pl.delivery_locations:
            try:
                locs = json.loads(pl.delivery_locations)
            except Exception:
                locs = [x.strip() for x in str(pl.delivery_locations).split(",") if x.strip()]
        results.append({
            "id": pl.id,
            "vendor_id": pl.vendor_id,
            "vendor_name": v.name if v else "Unknown",
            "vendor_is_verified": bool(v.is_verified) if v else False,
            "material_id": pl.material_id,
            "material_name": mat.name if mat else None,
            "product_name": pl.product_name,
            "brand": pl.brand,
            "specification": pl.specification,
            "unit": pl.unit,
            "unit_price_paise": int(pl.unit_price_paise) if pl.unit_price_paise is not None else None,
            "gst_rate_bps": int(pl.gst_rate_bps) if pl.gst_rate_bps is not None else None,
            "gst_included": bool(pl.gst_included),
            "availability_status": pl.availability_status,
            "min_order_qty": int(pl.min_order_qty) if pl.min_order_qty is not None else None,
            "delivery_locations": locs,
            "listing_status": pl.listing_status,
            "is_active": bool(pl.is_active),
            "reviewed_by": pl.reviewed_by,
            "reviewed_at": pl.reviewed_at.isoformat() if pl.reviewed_at else None,
            "review_notes": pl.review_notes,
            "updated_at": pl.updated_at.isoformat() if pl.updated_at else None,
        })
    return {"total": len(results), "listings": results}


@router.post("/listings/{listing_id}/review")
def review_admin_product_listing(
    listing_id: str,
    req: ListingReviewRequest,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    pl = db.query(VendorProductListing).filter(VendorProductListing.id == listing_id).first()
    if not pl:
        raise HTTPException(status_code=404, detail="Product listing not found")

    dec = (req.decision or "").strip().lower()
    decided_action = dec
    if dec in {"approve", "approved"}:
        next_status = "approved"
        decided_action = "approved"
    elif dec in {"reject", "rejected"}:
        next_status = "rejected"
        decided_action = "rejected"
    elif dec in {"request_correction", "request-correction", "corrections", "correction_requested"}:
        next_status = "rejected"
        decided_action = "correction_requested"
    else:
        raise HTTPException(status_code=400, detail="Decision must be approve/approved, reject/rejected or request_correction")

    reason = (req.reason or req.notes or "").strip()
    if decided_action in {"rejected", "correction_requested"} and not reason:
        raise HTTPException(status_code=400, detail="A rejection/correction reason is required")

    now_utc = datetime.now(timezone.utc)
    pl.listing_status = next_status
    pl.reviewed_by = user.id
    pl.reviewed_at = now_utc
    pl.review_notes = (req.reason or req.notes or "").strip() or None

    if next_status == "approved" and pl.material_id:
        existing_map = (
            db.query(VendorMaterialMapping)
            .filter(
                VendorMaterialMapping.vendor_id == pl.vendor_id,
                VendorMaterialMapping.material_id == pl.material_id,
            )
            .first()
        )
        if existing_map:
            existing_map.mapping_status = "verified"
            existing_map.mapping_source = "admin_approved"
            existing_map.vendor_unit = pl.unit
            existing_map.is_active = True
        else:
            db.add(
                VendorMaterialMapping(
                    vendor_id=pl.vendor_id,
                    material_id=pl.material_id,
                    mapping_status="verified",
                    mapping_source="admin_approved",
                    vendor_unit=pl.unit,
                    is_active=True,
                    notes=f"Approved via vendor product listing {pl.id}",
                )
            )

    db.commit()
    db.refresh(pl)
    log_audit_event(
        db,
        "VENDOR_LISTING_REVIEWED",
        "vendor_product_listing",
        pl.id,
        user=user,
        details={"decision": next_status, "action": decided_action, "reason": reason or None, "vendor_id": pl.vendor_id, "material_id": pl.material_id},
    )
    return {
        "id": pl.id,
        "listing_status": pl.listing_status,
        "decision": decided_action,
        "reviewed_by": pl.reviewed_by,
        "reviewed_at": pl.reviewed_at.isoformat() if pl.reviewed_at else None,
        "review_notes": pl.review_notes,
        "rejection_reason": pl.review_notes if next_status == "rejected" else None,
    }

# ---------------------------------------------------------------------------
# Task 13: graded vendor trust levels
# ---------------------------------------------------------------------------

ALLOWED_TRUST_LEVELS = {"unverified", "basic", "trusted", "preferred"}


class TrustLevelRequest(BaseModel):
    trust_level: str
    notes: Optional[str] = None


@router.post("/vendors/{vendor_id}/trust-level")
def set_vendor_trust_level(
    vendor_id: str,
    req: TrustLevelRequest,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Set a vendor's graded trust level. Verification status is kept in sync."""
    level = (req.trust_level or "").strip().lower()
    if level not in ALLOWED_TRUST_LEVELS:
        raise HTTPException(status_code=400, detail=f"trust_level must be one of {sorted(ALLOWED_TRUST_LEVELS)}")
    vendor = db.query(Vendor).filter(Vendor.id == vendor_id).first()
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")
    previous = getattr(vendor, "trust_level", "unverified")
    vendor.trust_level = level
    if level == "unverified":
        vendor.is_verified = False
        vendor.verification_status = "unverified"
    else:
        vendor.is_verified = True
        vendor.verification_status = "verified"
    db.commit()
    log_audit_event(
        db,
        "VENDOR_TRUST_LEVEL_CHANGED",
        "vendor",
        vendor.id,
        user=user,
        details={"from": previous, "to": level, "notes": req.notes},
    )
    return {"id": vendor.id, "trust_level": vendor.trust_level, "is_verified": vendor.is_verified}


# ---------------------------------------------------------------------------
# Task 13: admin user & organisation management
# ---------------------------------------------------------------------------

class UserAdminUpdateRequest(BaseModel):
    role: Optional[str] = None
    is_active: Optional[bool] = None
    full_name: Optional[str] = None
    phone: Optional[str] = None


class OrganizationUpdateRequest(BaseModel):
    name: Optional[str] = None
    auto_approve_under_paise: Optional[int] = None
    second_approval_above_paise: Optional[int] = None


ALLOWED_USER_ROLES = {"admin", "buyer", "approver", "vendor", "vendor_admin", "viewer", "platform_admin"}


@router.get("/users")
def list_admin_users(
    role: Optional[str] = Query(None),
    is_active: Optional[bool] = Query(None),
    limit: int = Query(200, ge=1, le=500),
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """List platform users with their organisation, for role and access administration."""
    q = db.query(User, Organization).outerjoin(Organization, Organization.id == User.org_id)
    if role:
        q = q.filter(User.role == role)
    if is_active is not None:
        q = q.filter(User.is_active == is_active)
    rows = q.order_by(User.email).limit(limit).all()
    return {
        "total": len(rows),
        "users": [
            {
                "id": u.id,
                "email": u.email,
                "full_name": u.full_name,
                "phone": u.phone,
                "role": u.role,
                "is_active": u.is_active,
                "is_verified": u.is_verified,
                "org_id": u.org_id,
                "org_name": o.name if o else None,
                "org_type": o.org_type if o else None,
                "created_at": u.created_at.isoformat() if u.created_at else None,
            }
            for u, o in rows
        ],
    }


@router.patch("/users/{user_id}")
def update_admin_user(
    user_id: str,
    req: UserAdminUpdateRequest,
    caller=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Update role, active status, name or phone for a user. Guards the last active admin."""
    target = db.query(User).filter(User.id == user_id).first()
    if not target:
        raise HTTPException(status_code=404, detail="User not found")

    if req.role is not None:
        role = req.role.strip().lower()
        if role not in ALLOWED_USER_ROLES:
            raise HTTPException(status_code=400, detail=f"role must be one of {sorted(ALLOWED_USER_ROLES)}")
        if target.role == "admin" and role != "admin":
            remaining = (
                db.query(User)
                .filter(User.role == "admin", User.is_active == True, User.id != target.id)
                .count()
            )
            if remaining == 0:
                raise HTTPException(status_code=400, detail="Cannot demote the last active administrator")
        target.role = role

    if req.is_active is not None:
        if not req.is_active and target.id == caller.id:
            raise HTTPException(status_code=400, detail="You cannot deactivate your own account")
        if not req.is_active and target.role == "admin":
            remaining = (
                db.query(User)
                .filter(User.role == "admin", User.is_active == True, User.id != target.id)
                .count()
            )
            if remaining == 0:
                raise HTTPException(status_code=400, detail="Cannot deactivate the last active administrator")
        target.is_active = bool(req.is_active)
        if not target.is_active:
            # Revoke all existing JWTs for the deactivated account.
            target.token_version = int(target.token_version or 0) + 1

    if req.full_name is not None:
        name = req.full_name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="full_name cannot be empty")
        target.full_name = name

    if req.phone is not None:
        target.phone = req.phone.strip() or None

    db.commit()
    log_audit_event(
        db,
        "ADMIN_USER_UPDATED",
        "user",
        target.id,
        user=caller,
        details={"role": target.role, "is_active": target.is_active},
    )
    return {
        "id": target.id,
        "email": target.email,
        "full_name": target.full_name,
        "role": target.role,
        "is_active": target.is_active,
    }


@router.get("/organizations")
def list_admin_organizations(
    org_type: Optional[str] = Query(None),
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """List organisations with user/vendor counts and approval policy."""
    q = db.query(Organization)
    if org_type:
        q = q.filter(Organization.org_type == org_type)
    orgs = q.order_by(Organization.name).all()
    user_counts = dict(
        db.query(User.org_id, func.count(User.id)).group_by(User.org_id).all()
    )
    vendor_counts = dict(
        db.query(Vendor.org_id, func.count(Vendor.id))
        .filter(Vendor.org_id.isnot(None))
        .group_by(Vendor.org_id)
        .all()
    )
    return {
        "total": len(orgs),
        "organizations": [
            {
                "id": o.id,
                "name": o.name,
                "slug": o.slug,
                "org_type": o.org_type,
                "is_active": o.is_active,
                "auto_approve_under_paise": int(o.auto_approve_under_paise or 0),
                "second_approval_above_paise": int(o.second_approval_above_paise or 0),
                "users_count": int(user_counts.get(o.id, 0)),
                "vendors_count": int(vendor_counts.get(o.id, 0)),
            }
            for o in orgs
        ],
    }


@router.post("/organizations/{org_id}/toggle-active")
def toggle_admin_organization(
    org_id: str,
    caller=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    org = db.query(Organization).filter(Organization.id == org_id).first()
    if not org:
        raise HTTPException(status_code=404, detail="Organisation not found")
    if org.id == caller.org_id:
        raise HTTPException(status_code=400, detail="You cannot deactivate your own organisation")
    org.is_active = not org.is_active
    db.commit()
    log_audit_event(
        db,
        "ADMIN_ORGANIZATION_TOGGLED",
        "organization",
        org.id,
        user=caller,
        details={"is_active": org.is_active},
    )
    return {"id": org.id, "is_active": org.is_active}


@router.patch("/organizations/{org_id}")
def update_admin_organization(
    org_id: str,
    req: OrganizationUpdateRequest,
    caller=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Update an organisation's name or approval thresholds (integer paise)."""
    org = db.query(Organization).filter(Organization.id == org_id).first()
    if not org:
        raise HTTPException(status_code=404, detail="Organisation not found")
    if req.name is not None:
        name = req.name.strip()
        if not name:
            raise HTTPException(status_code=400, detail="name cannot be empty")
        org.name = name
    if req.auto_approve_under_paise is not None:
        if req.auto_approve_under_paise < 0:
            raise HTTPException(status_code=400, detail="auto_approve_under_paise cannot be negative")
        org.auto_approve_under_paise = int(req.auto_approve_under_paise)
    if req.second_approval_above_paise is not None:
        if req.second_approval_above_paise < 0:
            raise HTTPException(status_code=400, detail="second_approval_above_paise cannot be negative")
        org.second_approval_above_paise = int(req.second_approval_above_paise)
    if int(org.second_approval_above_paise or 0) < int(org.auto_approve_under_paise or 0):
        raise HTTPException(
            status_code=400,
            detail="second_approval_above_paise must be greater than or equal to auto_approve_under_paise",
        )
    db.commit()
    log_audit_event(db, "ADMIN_ORGANIZATION_UPDATED", "organization", org.id, user=caller, details={})
    return {
        "id": org.id,
        "name": org.name,
        "auto_approve_under_paise": int(org.auto_approve_under_paise or 0),
        "second_approval_above_paise": int(org.second_approval_above_paise or 0),
    }
