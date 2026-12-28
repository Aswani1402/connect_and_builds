from datetime import datetime, timezone, timedelta
import json
from typing import Optional
from pydantic import BaseModel, StrictBool
from fastapi import APIRouter, Depends, HTTPException, Query, status
from sqlalchemy.orm import Session
from sqlalchemy import func, case, and_, or_

from packages.db.session import get_db
from packages.db.models import (
    Material, MaterialAlias, Category, Subcategory, ServiceCategory, Service,
    Vendor, VendorVerification, VendorMaterialMapping, VendorServiceMapping,
    VendorProductListing,
    RFQ, Quote, PurchaseOrder, AuditLog, Organization, User, Requirement,
    Integration, IntegrationCredential, WebhookEndpoint, WebhookDelivery,
    WebhookScheduledJob, NotificationLog,
)
from apps.api.src.core.rfq_collection import rfq_submission_closes_at
from apps.api.src.core.security import require_roles, log_audit_event, role_allowed_for_org

router = APIRouter(prefix="/admin", tags=["Platform Administration & Metrics"])

class VerificationReviewRequest(BaseModel):
    decision: str # approve, reject, request_correction
    notes: Optional[str] = None
    reason: Optional[str] = None


def _admin_requirement_dict(r: Requirement, org_name: Optional[str] = None) -> dict:
    """Admin-only requirement view, including the internal builder contact snapshot.

    Explicit allowlist: no password hash, OTP, proof, token or auth credential is
    ever serialized. Builder contact fields are per-requirement snapshots.
    """
    return {
        "id": r.id,
        "requirement_code": r.requirement_code or r.id,
        "title": r.title,
        "description": r.instructions,
        "status": r.status,
        "org_id": r.org_id,
        "org_name": org_name,
        "project_id": r.project_id,
        "delivery_address": r.delivery_address,
        "delivery_date": r.delivery_date.isoformat() if r.delivery_date else None,
        "created_at": r.created_at.isoformat() if r.created_at else None,
        "contact_name": r.contact_name,
        "contact_phone": r.contact_phone,
    }


@router.get("/requirements")
def admin_list_requirements(
    limit: int = Query(100, ge=1, le=500),
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Cross-tenant requirement list for the admin console. Admin role enforced."""
    rows = (
        db.query(Requirement, Organization.name)
        .outerjoin(Organization, Organization.id == Requirement.org_id)
        .order_by(Requirement.created_at.desc())
        .limit(limit)
        .all()
    )
    return {"requirements": [_admin_requirement_dict(r, name) for r, name in rows]}


@router.get("/requirements/{requirement_id}")
def admin_requirement_detail(
    requirement_id: str,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Cross-tenant requirement detail for the admin console. Admin role enforced."""
    r = db.query(Requirement).filter(Requirement.id == requirement_id).first()
    if r is None:
        r = db.query(Requirement).filter(Requirement.requirement_code == requirement_id).first()
    if r is None:
        raise HTTPException(status_code=404, detail="Requirement not found")
    org = db.query(Organization).filter(Organization.id == r.org_id).first()
    return _admin_requirement_dict(r, org.name if org else None)


class CatalogueReviewActionRequest(BaseModel):
    action: str # approve, reject, request_verification
    reason: Optional[str] = None

def _admin_open_rfqs():
    return func.lower(RFQ.status).in_(["open", "issued", "active", "submitted"])


def _admin_overdue_rfqs():
    now = datetime.now(timezone.utc)
    return or_(RFQ.submission_closes_at <= now,
               and_(RFQ.submission_closes_at.is_(None), RFQ.submission_deadline < now.date()),
               and_(RFQ.submission_closes_at.is_(None), RFQ.submission_deadline.is_(None),
                    RFQ.created_at <= (now - timedelta(days=1)).replace(tzinfo=None)))


@router.get("/rfqs")
def admin_list_rfqs(status: str = Query("all"), q: str = Query(""), limit: int = Query(50, ge=1, le=200),
                    offset: int = Query(0, ge=0), user=Depends(require_roles("admin")), db: Session = Depends(get_db)):
    """Admin-only read-only RFQ monitor including unawarded RFQs."""
    rows = db.query(RFQ, Organization.name, Requirement.requirement_code, Requirement.title).outerjoin(
        Organization, Organization.id == RFQ.org_id).outerjoin(Requirement, Requirement.id == RFQ.requirement_id)
    status = status.strip().lower()
    if status in ("active", "overdue"):
        rows = rows.filter(_admin_open_rfqs())
        if status == "overdue": rows = rows.filter(_admin_overdue_rfqs())
    elif status != "all": rows = rows.filter(func.lower(RFQ.status) == status)
    term = q.strip().lower()[:200]
    if term: rows = rows.filter(or_(*[func.lower(col).contains(term, autoescape=True) for col in (RFQ.rfq_number, RFQ.title, Organization.name, Requirement.requirement_code)]))
    total = rows.count()
    now = datetime.now(timezone.utc)
    records = []
    for rfq, name, code, title in rows.order_by(RFQ.created_at.desc(), RFQ.id.desc()).offset(offset).limit(limit):
        deadline = rfq_submission_closes_at(rfq)
        overdue = rfq.status.lower() in ("open", "issued", "active", "submitted") and bool(deadline and deadline <= now)
        records.append({"id": rfq.id, "rfq_number": rfq.rfq_number, "title": rfq.title or title, "status": rfq.status, "org_id": rfq.org_id, "builder_name": name, "requirement_code": code, "created_at": rfq.created_at, "submission_deadline": rfq.submission_deadline, "collection_deadline": rfq.collection_deadline, "submission_closes_at": deadline, "overdue": overdue, "quotes_count": db.query(Quote).filter(Quote.rfq_id == rfq.id).count(), "purchase_orders_count": db.query(PurchaseOrder).filter(PurchaseOrder.rfq_id == rfq.id).count()})
    return {"rfqs": records, "total": total, "limit": limit, "offset": offset}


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
        "accounts": {
            "users": db.query(User).count(), "active_users": db.query(User).filter(User.is_active == True).count(),
            "organizations": db.query(Organization).count(), "active_organizations": db.query(Organization).filter(Organization.is_active == True).count(),
        },
        "integrations": {
            "enabled": db.query(Integration).filter(Integration.is_enabled == True).count(),
            "retrying_deliveries": db.query(WebhookDelivery).filter(WebhookDelivery.status == "retrying").count(),
            "failed_deliveries": db.query(WebhookDelivery).filter(WebhookDelivery.status.in_(["failed", "failed_permanent", "dead_letter"])).count(),
        },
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
            "requirements": db.query(Requirement).count(),
            "active_rfqs": db.query(RFQ).filter(_admin_open_rfqs()).count(),
            "overdue_rfqs": db.query(RFQ).filter(_admin_open_rfqs(), _admin_overdue_rfqs()).count(),
            "pending_purchase_orders": db.query(PurchaseOrder).filter(PurchaseOrder.status == "pending_approval").count(),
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
    status: Optional[str] = Query(None, description="Filter by status: pending, approved, rejected, correction_requested"),
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    q = db.query(VendorVerification)
    if status and status in {"pending", "approved", "rejected", "correction_requested"}:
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
    v = db.query(VendorVerification).filter(VendorVerification.id == verification_id).with_for_update().first()
    if not v:
        raise HTTPException(status_code=404, detail="Verification request not found")
    if v.status != "pending":
        raise HTTPException(status_code=409, detail="Verification request has already been reviewed")
    vendor = db.query(Vendor).filter(Vendor.id == v.vendor_id).with_for_update().first()
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")
    decision = (req.decision or "").strip().lower()
    reason_text = (req.reason or req.notes or "").strip() or None
    if decision not in {"approve", "reject", "request_correction"}:
        raise HTTPException(status_code=400, detail="Decision must be approve, reject or request_correction")
    if decision != "approve" and not reason_text:
        raise HTTPException(status_code=400, detail="A reviewer reason is required for rejection or correction")
    if reason_text and len(reason_text) > 2000:
        raise HTTPException(status_code=400, detail="Review reason is too long")
    approved = decision == "approve"
    next_status = "approved" if approved else ("rejected" if decision == "reject" else "correction_requested")
    v.status = next_status
    v.reviewed_by = user.id
    v.reviewed_at = datetime.now(timezone.utc)
    v.reviewer_notes = reason_text
    v.rejection_reason = reason_text if decision == "reject" else None
    vendor.is_verified = approved
    vendor.verification_status = "verified" if approved else next_status
    if approved:
        if not vendor.trust_level or vendor.trust_level == "unverified":
            vendor.trust_level = "basic"
        vendor.is_public_directory = True
    else:
        vendor.trust_level = "unverified"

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
        "reviewer_notes": v.reviewer_notes,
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
    subcategory_id: str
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
    vendor.verification_status = "verified" if vendor.is_verified else "unverified"
    if vendor.is_verified and (not vendor.trust_level or vendor.trust_level == "unverified"):
        vendor.trust_level = "basic"
    elif not vendor.is_verified:
        vendor.trust_level = "unverified"
    db.commit()
    log_audit_event(db, "VENDOR_STATUS_TOGGLED", "vendor", vendor.id, user=user, details={"is_verified": vendor.is_verified})
    return {"id": vendor.id, "name": vendor.name, "is_verified": vendor.is_verified, "verification_status": vendor.verification_status}

class VendorVerificationDecision(BaseModel):
    is_verified: StrictBool
    reason: str


@router.post("/vendors/{vendor_id}/verification")
def set_vendor_verification(vendor_id: str, req: VendorVerificationDecision, user=Depends(require_roles("admin")), db: Session=Depends(get_db)):
    reason = req.reason.strip()
    if not reason or len(reason) > 2000:
        raise HTTPException(status_code=400, detail="A verification decision reason is required (maximum 2,000 characters)")
    vendor = db.query(Vendor).filter(Vendor.id == vendor_id).with_for_update().first()
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")
    previous = bool(vendor.is_verified)
    if previous != req.is_verified:
        vendor.is_verified = req.is_verified
        vendor.verification_status = "verified" if req.is_verified else "unverified"
        if req.is_verified:
            if not vendor.trust_level or vendor.trust_level == "unverified":
                vendor.trust_level = "basic"
        else:
            vendor.trust_level = "unverified"
        db.commit()
        log_audit_event(db, "VENDOR_VERIFICATION_TOGGLED", "vendor", vendor.id, user=user,
                        details={"previous_is_verified": previous, "is_verified": req.is_verified, "reason": reason})
    return {"id": vendor.id, "is_verified": bool(vendor.is_verified),
            "verification_status": vendor.verification_status, "trust_level": vendor.trust_level}


@router.post("/materials")
def add_admin_material(
    req: AddMaterialRequest,
    user = Depends(require_roles("admin")),
    db: Session = Depends(get_db)
):
    name = req.name.strip()
    unit = req.unit.strip() or "Unit"
    spec = req.spec.strip() if req.spec else None
    if not name or len(name) > 255 or len(unit) > 50:
        raise HTTPException(status_code=400, detail="Invalid material name or unit")
    subcat = db.query(Subcategory).filter(
        Subcategory.id == req.subcategory_id, Subcategory.category_id == req.category_id
    ).first()
    if not subcat:
        raise HTTPException(status_code=400, detail="Subcategory does not belong to the selected category")
    existing = db.query(Material).filter(
        Material.subcategory_id == subcat.id,
        func.lower(func.trim(Material.name)) == name.lower(),
        func.lower(func.trim(func.coalesce(Material.spec, ""))) == (spec or "").lower(),
        func.lower(func.trim(Material.unit)) == unit.lower(),
    ).first()
    if existing:
        raise HTTPException(status_code=409, detail="An identical material already exists in this subcategory")
    mat = Material(category_id=req.category_id, subcategory_id=subcat.id, name=name, spec=spec, unit=unit)
    db.add(mat)
    db.commit()
    db.refresh(mat)
    log_audit_event(db, "MATERIAL_CREATED", "material", mat.id, user=user, details={"category_id": mat.category_id, "subcategory_id": mat.subcategory_id})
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
    is_active: Optional[StrictBool] = None
    full_name: Optional[str] = None
    phone: Optional[str] = None


class OrganizationUpdateRequest(BaseModel):
    name: Optional[str] = None
    auto_approve_under_paise: Optional[int] = None
    second_approval_above_paise: Optional[int] = None


ALLOWED_USER_ROLES = {"admin", "buyer", "approver", "builder", "vendor", "vendor_admin", "viewer"}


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
    target = db.query(User).filter(User.id == user_id).with_for_update().first()
    if not target:
        raise HTTPException(status_code=404, detail="User not found")
    org = db.query(Organization).filter(Organization.id == target.org_id).first()
    if not org:
        raise HTTPException(status_code=400, detail="Organisation missing")
    previous_role, previous_active = target.role, target.is_active
    role = req.role.strip().lower() if req.role is not None else target.role
    active = req.is_active if req.is_active is not None else bool(target.is_active)
    if req.role is not None and (role not in ALLOWED_USER_ROLES or not role_allowed_for_org(role, org.org_type)):
        raise HTTPException(status_code=400, detail="Role is not permitted for this organisation type")
    if target.role == "admin" and (role != "admin" or not active):
        raise HTTPException(status_code=400, detail="Platform administrators cannot be deactivated or demoted through general user management")
    if role == "admin" and target.role != "admin":
        raise HTTPException(status_code=400, detail="Use secure administrator provisioning for administrator access")
    if req.is_active is True and not org.is_active:
        raise HTTPException(status_code=400, detail="Activate the organisation before activating its users")
    if role != previous_role or active != bool(previous_active):
        target.token_version = int(target.token_version or 0) + 1
    target.role, target.is_active = role, active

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
        details={"role": target.role, "is_active": target.is_active, "previous_role": previous_role, "previous_active": previous_active},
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


class OrganizationStatusRequest(BaseModel):
    is_active: Optional[StrictBool] = None


@router.post("/organizations/{org_id}/toggle-active")
def toggle_admin_organization(
    org_id: str,
    req: Optional[OrganizationStatusRequest] = None,
    caller=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    org = db.query(Organization).filter(Organization.id == org_id).with_for_update().first()
    if not org:
        raise HTTPException(status_code=404, detail="Organisation not found")
    next_active = req.is_active if req and req.is_active is not None else not org.is_active
    if not next_active and (org.id == caller.org_id or org.org_type == "admin"):
        raise HTTPException(status_code=400, detail="Platform administrator organisations cannot be deactivated here")
    if bool(org.is_active) == next_active:
        return {"id": org.id, "is_active": org.is_active}
    org.is_active = next_active
    if not next_active:
        db.query(User).filter(User.org_id == org.id).update(
            {User.token_version: func.coalesce(User.token_version, 0) + 1}, synchronize_session=False)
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


# ---------------------------------------------------------------------------
# Stage 9: Admin integration dashboard (read + containment actions)
# Reuses the live integration/outbox/notification tables; no new monitoring
# tables. Secrets (API key plaintext/hash, webhook signing secret) are never
# serialized. Mirrors the Next.js adminIntegrationOverview contract.
# ---------------------------------------------------------------------------

_ADMIN_INTEGRATION_STATUSES = {"all", "connected", "disconnected", "disabled", "attention", "healthy", "inactive"}


def _ai_iso(value) -> Optional[str]:
    if not value:
        return None
    try:
        return value.isoformat()
    except Exception:
        return str(value)


def _ai_max_iso(values) -> Optional[str]:
    latest_raw = None
    latest_iso = None
    for value in values:
        if not value:
            continue
        iso_v = _ai_iso(value)
        if not iso_v:
            continue
        raw_key = str(value)
        if latest_iso is None or raw_key > str(latest_raw):
            latest_raw = value
            latest_iso = iso_v
    return latest_iso


def _ai_safe_url(url: Optional[str]) -> str:
    raw = str(url or "").strip()
    if not raw:
        return ""
    try:
        from urllib.parse import urlsplit

        parts = urlsplit(raw)
        suffix = "?…" if parts.query else ""
        return f"{parts.scheme}://{parts.netloc}{parts.path}{suffix}"
    except Exception:
        return raw.split("?")[0][:300]


def _ai_truncate(value: Optional[str], limit: int = 300) -> Optional[str]:
    if not value:
        return None
    text = str(value)
    return text if len(text) <= limit else text[:limit] + "…"


def _ai_mask_recipient(value: Optional[str]) -> str:
    raw = str(value or "").strip()
    if len(raw) <= 2:
        return "***"
    return "***" + raw[-2:]


def _ai_subscribed_events(raw: Optional[str]) -> list:
    try:
        parsed = json.loads(raw or "[]")
        return parsed if isinstance(parsed, list) else []
    except Exception:
        return []


def _ai_credential_matches(cred: IntegrationCredential, intg: Integration) -> bool:
    if cred.integration_id:
        return str(cred.integration_id) == str(intg.id)
    return str(cred.org_id or "") == str(intg.org_id or "")


def _ai_credential_dict(cred: IntegrationCredential) -> dict:
    revoked = (not bool(cred.is_active)) or cred.revoked_at is not None
    return {
        "id": cred.id,
        "key_label": cred.key_label,
        "key_prefix": cred.key_prefix,
        "status": "revoked" if revoked else "active",
        "is_active": not revoked,
        "last_used_at": _ai_iso(cred.last_used_at),
        "revoked_at": _ai_iso(cred.revoked_at),
        "created_at": _ai_iso(cred.created_at),
    }


def _ai_endpoint_dict(ep: WebhookEndpoint) -> dict:
    return {
        "id": ep.id,
        "url": _ai_safe_url(ep.url),
        "is_enabled": bool(ep.is_enabled),
        "subscribed_events": _ai_subscribed_events(ep.subscribed_events),
        "secret_prefix": ep.secret_prefix,
        "last_verified_at": _ai_iso(ep.last_verified_at),
        "created_at": _ai_iso(ep.created_at),
        "updated_at": _ai_iso(ep.updated_at),
    }


def _ai_delivery_dict(d: WebhookDelivery) -> dict:
    return {
        "id": d.id,
        "webhook_endpoint_id": d.webhook_endpoint_id,
        "event_id": d.event_id,
        "event_type": d.event_type,
        "entity_type": d.entity_type,
        "entity_id": d.entity_id,
        "status": d.status,
        "attempt_count": int(d.attempt_count or 0),
        "last_http_status": d.last_http_status,
        "last_error": _ai_truncate(d.last_error),
        "next_retry_at": _ai_iso(d.next_retry_at),
        "delivered_at": _ai_iso(d.delivered_at),
        "created_at": _ai_iso(d.created_at),
    }


def _ai_job_dict(j: WebhookScheduledJob) -> dict:
    return {
        "id": j.id,
        "rfq_id": j.rfq_id,
        "event_type": j.event_type,
        "status": j.status,
        "scheduled_for": _ai_iso(j.scheduled_for),
        "dispatched_at": _ai_iso(j.dispatched_at),
        "attempts": int(j.attempts or 0),
        "last_error": _ai_truncate(j.last_error),
        "created_at": _ai_iso(j.created_at),
    }


def _admin_get_integration_or_404(db: Session, integration_id: str) -> Integration:
    intg = db.query(Integration).filter(Integration.id == integration_id).first()
    if not intg:
        raise HTTPException(status_code=404, detail="Integration not found")
    return intg


class AdminIntegrationReasonRequest(BaseModel):
    reason: Optional[str] = None


@router.get("/integrations")
def admin_integration_overview(
    status_filter: Optional[str] = Query(None, alias="status"),
    provider: Optional[str] = Query(None),
    org_id: Optional[str] = Query(None),
    q: Optional[str] = Query(None),
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Cross-tenant integration health, webhook delivery history and scheduled
    job/notification status for platform admins. Filterable and secret-free."""
    status_norm = (status_filter or "all").strip().lower()
    if status_norm not in _ADMIN_INTEGRATION_STATUSES:
        raise HTTPException(
            status_code=400,
            detail=f"status must be one of {', '.join(sorted(_ADMIN_INTEGRATION_STATUSES))}",
        )

    integrations = db.query(Integration).order_by(Integration.created_at.desc()).all()
    org_names = {oid: name for oid, name in db.query(Organization.id, Organization.name).all()}

    creds_by_id: dict = {}
    creds_by_org: dict = {}
    for cred in db.query(IntegrationCredential).order_by(IntegrationCredential.created_at.desc()).all():
        if cred.integration_id:
            creds_by_id.setdefault(cred.integration_id, []).append(cred)
        else:
            creds_by_org.setdefault(cred.org_id, []).append(cred)

    endpoints_by_id: dict = {}
    for ep in db.query(WebhookEndpoint).order_by(WebhookEndpoint.created_at.desc()).all():
        endpoints_by_id.setdefault(ep.integration_id, []).append(ep)

    delivery_counts: dict = {}
    for iid, st, cnt in (
        db.query(WebhookDelivery.integration_id, WebhookDelivery.status, func.count(WebhookDelivery.id))
        .group_by(WebhookDelivery.integration_id, WebhookDelivery.status)
        .all()
    ):
        delivery_counts.setdefault(iid, {})[str(st or "unknown").strip().lower()] = int(cnt or 0)

    delivery_retries = {
        iid: int(total or 0)
        for iid, total in (
            db.query(
                WebhookDelivery.integration_id,
                func.coalesce(
                    func.sum(case((WebhookDelivery.attempt_count > 1, WebhookDelivery.attempt_count - 1), else_=0)),
                    0,
                ),
            )
            .group_by(WebhookDelivery.integration_id)
            .all()
        )
    }

    last_delivered: dict = {}
    for iid, delivered_at in (
        db.query(WebhookDelivery.integration_id, func.max(WebhookDelivery.delivered_at))
        .filter(WebhookDelivery.delivered_at.isnot(None))
        .group_by(WebhookDelivery.integration_id)
        .all()
    ):
        last_delivered[iid] = delivered_at

    recent_deliveries: dict = {}
    for d in db.query(WebhookDelivery).order_by(WebhookDelivery.created_at.desc()).limit(1000).all():
        bucket = recent_deliveries.setdefault(d.integration_id, [])
        if len(bucket) < 20:
            bucket.append(d)

    job_counts: dict = {}
    job_retry_attempts: dict = {}
    for iid, st, cnt, attempts in (
        db.query(
            WebhookScheduledJob.integration_id,
            WebhookScheduledJob.status,
            func.count(WebhookScheduledJob.id),
            func.coalesce(func.sum(WebhookScheduledJob.attempts), 0),
        )
        .group_by(WebhookScheduledJob.integration_id, WebhookScheduledJob.status)
        .all()
    ):
        st_norm = str(st or "unknown").strip().lower()
        job_counts.setdefault(iid, {})[st_norm] = int(cnt or 0)
        job_retry_attempts[iid] = int(job_retry_attempts.get(iid, 0)) + int(attempts or 0)

    recent_jobs: dict = {}
    for j in db.query(WebhookScheduledJob).order_by(WebhookScheduledJob.scheduled_for.desc()).limit(1000).all():
        bucket = recent_jobs.setdefault(j.integration_id, [])
        if len(bucket) < 20:
            bucket.append(j)

    notif_status_counts: dict = {}
    for st, cnt in db.query(NotificationLog.status, func.count(NotificationLog.id)).group_by(NotificationLog.status).all():
        notif_status_counts[str(st or "unknown").strip().lower()] = int(cnt or 0)
    notif_recent = db.query(NotificationLog).order_by(NotificationLog.created_at.desc()).limit(20).all()

    rows = []
    for intg in integrations:
        creds = list(creds_by_id.get(intg.id, [])) + list(creds_by_org.get(intg.org_id, []))
        endpoints = endpoints_by_id.get(intg.id, [])
        cred_dicts = [_ai_credential_dict(c) for c in creds]
        active_creds = [c for c in creds if c.is_active and c.revoked_at is None]
        endpoint_dicts = [_ai_endpoint_dict(ep) for ep in endpoints]
        active_endpoints = [ep for ep in endpoints if ep.is_enabled]

        d_status_counts = dict(delivery_counts.get(intg.id, {}))
        terminal_failures = sum(
            cnt for st, cnt in d_status_counts.items()
            if st in {"failed", "failed_permanent", "dead_letter"}
        )
        retrying_count = int(d_status_counts.get("retrying", 0))
        failed_or_retrying = terminal_failures + retrying_count
        retry_attempts_total = int(delivery_retries.get(intg.id, 0))

        sched_counts = dict(job_counts.get(intg.id, {}))
        sched_failed = int(sched_counts.get("failed", 0))
        sched_pending = int(sched_counts.get("pending", 0))

        is_enabled = bool(intg.is_enabled)
        active_key = len(active_creds) > 0
        active_webhook = len(active_endpoints) > 0
        if not is_enabled:
            connection_status = "disabled"
        elif active_key and active_webhook:
            connection_status = "connected"
        else:
            connection_status = "disconnected"

        if creds and not active_key:
            api_key_status = "revoked"
        elif active_key:
            api_key_status = "active"
        else:
            api_key_status = "not_configured"
        if active_webhook:
            webhook_status = "active"
        elif endpoints:
            webhook_status = "disabled"
        else:
            webhook_status = "not_configured"

        attention_reasons = []
        if is_enabled:
            if terminal_failures > 0:
                attention_reasons.append("terminal_delivery_failures")
            if retrying_count > 0:
                attention_reasons.append("delivery_retries_pending")
            if sched_failed > 0:
                attention_reasons.append("scheduled_jobs_failed")
            if endpoints and not active_webhook:
                attention_reasons.append("webhook_disabled")
            if not active_key:
                attention_reasons.append("no_active_api_key")
        if not is_enabled:
            health_status = "disabled"
        elif attention_reasons:
            health_status = "attention"
        elif active_key and active_webhook:
            health_status = "healthy"
        else:
            health_status = "inactive"

        last_api_request = _ai_max_iso([c.last_used_at for c in creds])
        last_webhook_success = _ai_iso(last_delivered.get(intg.id))
        if not last_webhook_success:
            last_webhook_success = _ai_max_iso(
                [d.delivered_at or d.created_at for d in recent_deliveries.get(intg.id, [])
                 if str(d.status or "").lower() == "delivered"]
            )
        last_delivery_activity = _ai_max_iso([d.created_at for d in recent_deliveries.get(intg.id, [])])
        last_activity = _ai_max_iso([
            intg.updated_at,
            last_api_request,
            last_webhook_success,
            last_delivery_activity,
            _ai_max_iso([ep.updated_at for ep in endpoints]),
        ])

        webhook_primary = endpoint_dicts[0] if endpoint_dicts else None
        row = {
            "integration_id": intg.id,
            "integration_identifier": intg.provider,
            "display_name": intg.display_name,
            "builder_name": org_names.get(intg.org_id) or "Builder organisation",
            "org_id": intg.org_id,
            "is_active": is_enabled,
            "connection_status": connection_status,
            "health_status": health_status,
            "attention_reasons": attention_reasons,
            "api_key_status": api_key_status,
            "webhook_status": webhook_status,
            "created_at": _ai_iso(intg.created_at),
            "updated_at": _ai_iso(intg.updated_at),
            "last_activity": last_activity,
            "last_successful_api_request": last_api_request,
            "last_successful_webhook_delivery": last_webhook_success,
            "failed_delivery_count": failed_or_retrying,
            "terminal_failure_count": terminal_failures,
            "retrying_delivery_count": retrying_count,
            "credentials": {
                "active_count": len(active_creds),
                "revoked_count": len(creds) - len(active_creds),
                "total_count": len(creds),
                "items": cred_dicts,
            },
            "webhook": {
                "configured": bool(endpoint_dicts),
                "endpoint_id": webhook_primary["id"] if webhook_primary else None,
                "url": webhook_primary["url"] if webhook_primary else None,
                "is_enabled": bool(webhook_primary["is_enabled"]) if webhook_primary else False,
                "subscribed_events": webhook_primary["subscribed_events"] if webhook_primary else [],
                "secret_prefix": webhook_primary["secret_prefix"] if webhook_primary else None,
                "last_verified_at": webhook_primary["last_verified_at"] if webhook_primary else None,
                "updated_at": webhook_primary["updated_at"] if webhook_primary else None,
                "status": webhook_status,
                "endpoints": endpoint_dicts,
            },
            "deliveries": {
                "total_count": sum(d_status_counts.values()),
                "status_counts": d_status_counts,
                "failed_count": failed_or_retrying,
                "terminal_failure_count": terminal_failures,
                "retrying_count": retrying_count,
                "retry_attempts_total": retry_attempts_total,
                "recent": [_ai_delivery_dict(d) for d in recent_deliveries.get(intg.id, [])],
            },
            "scheduled_jobs": {
                "total_count": sum(sched_counts.values()),
                "pending_count": sched_pending,
                "processing_count": int(sched_counts.get("processing", 0)),
                "dispatched_count": int(sched_counts.get("dispatched", 0)),
                "cancelled_count": int(sched_counts.get("cancelled", 0)),
                "failed_count": sched_failed,
                "retry_attempts_total": int(job_retry_attempts.get(intg.id, 0)),
                "status_counts": sched_counts,
                "recent": [_ai_job_dict(j) for j in recent_jobs.get(intg.id, [])],
            },
        }
        rows.append(row)

    filtered = []
    provider_norm = (provider or "").strip().lower()
    org_norm = (org_id or "").strip()
    q_norm = (q or "").strip().lower()
    for row in rows:
        if status_norm != "all":
            if status_norm in {"connected", "disconnected", "disabled"}:
                if row["connection_status"] != status_norm:
                    continue
            elif row["health_status"] != status_norm:
                continue
        if provider_norm and str(row["integration_identifier"] or "").lower() != provider_norm:
            continue
        if org_norm and str(row["org_id"] or "") != org_norm:
            continue
        if q_norm:
            haystack = " ".join([
                str(row["builder_name"] or ""),
                str(row["display_name"] or ""),
                str(row["integration_identifier"] or ""),
                str(row["integration_id"] or ""),
            ]).lower()
            if q_norm not in haystack:
                continue
        filtered.append(row)

    summary = {
        "total": len(filtered),
        "total_configured": len(rows),
        "connected": sum(1 for r in filtered if r["connection_status"] == "connected"),
        "disconnected": sum(1 for r in filtered if r["connection_status"] == "disconnected"),
        "disabled": sum(1 for r in filtered if r["connection_status"] == "disabled"),
        "attention": sum(1 for r in filtered if r["health_status"] == "attention"),
        "healthy": sum(1 for r in filtered if r["health_status"] == "healthy"),
        "terminal_delivery_failures": sum(r["terminal_failure_count"] for r in filtered),
        "retrying_deliveries": sum(r["retrying_delivery_count"] for r in filtered),
        "scheduled_jobs_failed": sum(r["scheduled_jobs"]["failed_count"] for r in filtered),
        "scheduled_jobs_pending": sum(r["scheduled_jobs"]["pending_count"] for r in filtered),
        "notifications_failed": int(notif_status_counts.get("failed", 0)),
    }

    log_audit_event(
        db,
        "ADMIN_INTEGRATIONS_VIEWED",
        "integration",
        "overview",
        user=user,
        details={
            "integrations_count": len(filtered),
            "filters": {
                "status": status_norm,
                "provider": provider_norm or None,
                "org_id": org_norm or None,
                "q": q_norm or None,
            },
        },
    )

    return {
        "integrations": filtered,
        "filters_applied": {
            "status": status_norm,
            "provider": provider_norm or None,
            "org_id": org_norm or None,
            "q": q_norm or None,
        },
        "summary": summary,
        "notifications": {
            "status_counts": notif_status_counts,
            "recent": [
                {
                    "id": n.id,
                    "channel": n.channel,
                    "template_name": n.template_name,
                    "status": n.status,
                    "recipient_masked": _ai_mask_recipient(n.recipient),
                    "created_at": _ai_iso(n.created_at),
                }
                for n in notif_recent
            ],
        },
    }


@router.post("/integrations/{integration_id}/disable")
def admin_disable_integration(
    integration_id: str,
    req: Optional[AdminIntegrationReasonRequest] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Contain a compromised integration: disables inbound API access and all
    of its webhook endpoints. Outbound delivery stops immediately."""
    intg = _admin_get_integration_or_404(db, integration_id)
    intg.is_enabled = False
    endpoints = db.query(WebhookEndpoint).filter(WebhookEndpoint.integration_id == intg.id).all()
    disabled_endpoints = 0
    for ep in endpoints:
        if ep.is_enabled:
            ep.is_enabled = False
            disabled_endpoints += 1
    db.commit()
    reason = (req.reason.strip()[:300] if req and req.reason else None)
    log_audit_event(
        db,
        "ADMIN_INTEGRATION_DISABLED",
        "integration",
        intg.id,
        user=user,
        org_id=intg.org_id,
        details={"reason": reason, "webhook_endpoints_disabled": disabled_endpoints},
    )
    return {
        "status": "success",
        "integration_id": intg.id,
        "is_enabled": False,
        "webhook_endpoints_disabled": disabled_endpoints,
    }


@router.post("/integrations/{integration_id}/enable")
def admin_enable_integration(
    integration_id: str,
    req: Optional[AdminIntegrationReasonRequest] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Re-enable a previously disabled integration. Webhook endpoints stay
    disabled until explicitly re-enabled or reconfigured by the builder."""
    intg = _admin_get_integration_or_404(db, integration_id)
    intg.is_enabled = True
    db.commit()
    reason = (req.reason.strip()[:300] if req and req.reason else None)
    log_audit_event(
        db,
        "ADMIN_INTEGRATION_ENABLED",
        "integration",
        intg.id,
        user=user,
        org_id=intg.org_id,
        details={"reason": reason},
    )
    return {"status": "success", "integration_id": intg.id, "is_enabled": True}


@router.post("/integrations/{integration_id}/credentials/{credential_id}/revoke")
def admin_revoke_integration_credential(
    integration_id: str,
    credential_id: str,
    req: Optional[AdminIntegrationReasonRequest] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Revoke one API credential belonging to the integration. Never returns
    the key plaintext, hash or encrypted copy."""
    intg = _admin_get_integration_or_404(db, integration_id)
    cred = db.query(IntegrationCredential).filter(IntegrationCredential.id == credential_id).first()
    if not cred or not _ai_credential_matches(cred, intg):
        raise HTTPException(status_code=404, detail="Credential not found for this integration")
    already_revoked = (not bool(cred.is_active)) or cred.revoked_at is not None
    if not already_revoked:
        cred.is_active = False
        cred.revoked_at = datetime.now(timezone.utc)
        db.commit()
        reason = (req.reason.strip()[:300] if req and req.reason else None)
        log_audit_event(
            db,
            "ADMIN_INTEGRATION_CREDENTIAL_REVOKED",
            "integration_credential",
            cred.id,
            user=user,
            org_id=intg.org_id,
            details={
                "integration_id": intg.id,
                "key_label": cred.key_label,
                "key_prefix": cred.key_prefix,
                "reason": reason,
            },
        )
    meta = _ai_credential_dict(cred)
    meta["status"] = "revoked"
    meta["is_active"] = False
    return {
        "status": "success",
        "integration_id": intg.id,
        "already_revoked": already_revoked,
        "credential": meta,
    }


@router.post("/integrations/{integration_id}/credentials/revoke-all")
def admin_revoke_all_integration_credentials(
    integration_id: str,
    req: Optional[AdminIntegrationReasonRequest] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    """Bulk-revoke every active API credential for a compromised integration."""
    intg = _admin_get_integration_or_404(db, integration_id)
    creds = db.query(IntegrationCredential).filter(IntegrationCredential.is_active == True).all()
    targets = [c for c in creds if _ai_credential_matches(c, intg) and c.revoked_at is None]
    now_utc = datetime.now(timezone.utc)
    for c in targets:
        c.is_active = False
        c.revoked_at = now_utc
    if targets:
        db.commit()
        reason = (req.reason.strip()[:300] if req and req.reason else None)
        log_audit_event(
            db,
            "ADMIN_INTEGRATION_CREDENTIALS_REVOKED_ALL",
            "integration",
            intg.id,
            user=user,
            org_id=intg.org_id,
            details={
                "revoked_count": len(targets),
                "credential_ids": [c.id for c in targets],
                "reason": reason,
            },
        )
    return {
        "status": "success",
        "integration_id": intg.id,
        "revoked_count": len(targets),
        "credentials": [_ai_credential_dict(c) for c in targets],
    }


@router.post("/integrations/{integration_id}/webhooks/{endpoint_id}/disable")
def admin_disable_integration_webhook(
    integration_id: str,
    endpoint_id: str,
    req: Optional[AdminIntegrationReasonRequest] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    intg = _admin_get_integration_or_404(db, integration_id)
    ep = (
        db.query(WebhookEndpoint)
        .filter(WebhookEndpoint.id == endpoint_id, WebhookEndpoint.integration_id == intg.id)
        .first()
    )
    if not ep:
        raise HTTPException(status_code=404, detail="Webhook endpoint not found for this integration")
    ep.is_enabled = False
    db.commit()
    reason = (req.reason.strip()[:300] if req and req.reason else None)
    log_audit_event(
        db,
        "ADMIN_INTEGRATION_WEBHOOK_DISABLED",
        "webhook_endpoint",
        ep.id,
        user=user,
        org_id=intg.org_id,
        details={"integration_id": intg.id, "reason": reason},
    )
    return {"status": "success", "integration_id": intg.id, "endpoint_id": ep.id, "is_enabled": False}


@router.post("/integrations/{integration_id}/webhooks/{endpoint_id}/enable")
def admin_enable_integration_webhook(
    integration_id: str,
    endpoint_id: str,
    req: Optional[AdminIntegrationReasonRequest] = None,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    intg = _admin_get_integration_or_404(db, integration_id)
    ep = (
        db.query(WebhookEndpoint)
        .filter(WebhookEndpoint.id == endpoint_id, WebhookEndpoint.integration_id == intg.id)
        .first()
    )
    if not ep:
        raise HTTPException(status_code=404, detail="Webhook endpoint not found for this integration")
    ep.is_enabled = True
    db.commit()
    reason = (req.reason.strip()[:300] if req and req.reason else None)
    log_audit_event(
        db,
        "ADMIN_INTEGRATION_WEBHOOK_ENABLED",
        "webhook_endpoint",
        ep.id,
        user=user,
        org_id=intg.org_id,
        details={"integration_id": intg.id, "reason": reason},
    )
    return {"status": "success", "integration_id": intg.id, "endpoint_id": ep.id, "is_enabled": True}
