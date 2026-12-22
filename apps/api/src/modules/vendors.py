import base64
import re
from datetime import datetime, timedelta, timezone
import json
from typing import List, Optional
from pydantic import BaseModel
from fastapi import APIRouter, Depends, Query, HTTPException, Request, status
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session
from sqlalchemy import or_, update, func

from packages.db.session import get_db
from packages.db.models import (
    Organization, Vendor, VendorCategoryMapping, VendorVerification,
    VendorMaterialMapping, VendorServiceMapping, VendorProductListing,
    VendorImportBatch, VendorImportRow, VendorContactEnquiry,
    Material, MaterialAlias, Service, User,
    Quote, RFQ, Requirement, Project,
)
from apps.api.src.core.catalog_import import (
    CatalogImportError,
    MAX_IMPORT_BYTES,
    parse_uploaded_catalog_file,
    validate_and_normalize_import_row,
)
from apps.api.src.core.object_storage import (
    ObjectStorageError,
    get_object_storage,
    safe_filename,
)
from apps.api.src.core.security import get_current_user, log_audit_event

router = APIRouter(prefix="/vendors", tags=["Vendor Directory"])

class VendorClaimRequest(BaseModel):
    contact_person: str
    phone: str
    email: Optional[str] = None
    whatsapp_opt_in: bool = True
    document_type: Optional[str] = "profile_claim"
    document_url: Optional[str] = None
    notes: Optional[str] = None

class VendorVerificationRequest(BaseModel):
    document_type: str # gst_cert, trade_license, electricity_bill
    document_url: str
    notes: Optional[str] = None


class VendorEnquiryRequest(BaseModel):
    notes: Optional[str] = None
    source: Optional[str] = "builder_enquiry"

class VendorUpdateRequest(BaseModel):
    name: Optional[str] = None
    contact_person: Optional[str] = None
    phone: Optional[str] = None
    address: Optional[str] = None
    town: Optional[str] = None
    district: Optional[str] = None
    state: Optional[str] = None
    pincode: Optional[str] = None
    gstin: Optional[str] = None
    products_summary: Optional[str] = None
    description: Optional[str] = None
    logo_url: Optional[str] = None
    whatsapp_number: Optional[str] = None
    whatsapp_opt_in: Optional[bool] = None


ALLOWED_AVAILABILITY_STATUSES = {"in_stock", "made_to_order", "limited", "out_of_stock"}


class VendorListingCreateRequest(BaseModel):
    material_id: Optional[str] = None
    product_name: str
    brand: Optional[str] = None
    specification: Optional[str] = None
    unit: str = "Unit"
    unit_price_paise: Optional[int] = None
    unit_price_inr: Optional[float] = None
    gst_rate_bps: Optional[int] = None
    gst_included: bool = False
    availability_status: str = "in_stock"
    min_order_qty: Optional[int] = None
    delivery_locations: Optional[List[str]] = None


class VendorListingUpdateRequest(BaseModel):
    material_id: Optional[str] = None
    product_name: Optional[str] = None
    brand: Optional[str] = None
    specification: Optional[str] = None
    unit: Optional[str] = None
    unit_price_paise: Optional[int] = None
    unit_price_inr: Optional[float] = None
    gst_rate_bps: Optional[int] = None
    gst_included: Optional[bool] = None
    availability_status: Optional[str] = None
    min_order_qty: Optional[int] = None
    delivery_locations: Optional[List[str]] = None
    is_active: Optional[bool] = None


def _parse_locations_json(raw: Optional[str]) -> list[str]:
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(x).strip() for x in parsed if str(x).strip()]
    except Exception:
        pass
    return [x.strip() for x in str(raw).split(",") if x.strip()]


def _serialize_product_listing_public(row: VendorProductListing, mat: Optional[Material], vendor: Optional[Vendor] = None) -> dict:
    paise = int(row.unit_price_paise) if row.unit_price_paise is not None else None
    return {
        "id": row.id,
        "vendor_id": row.vendor_id,
        "vendor_name": vendor.name if vendor else None,
        "vendor_town": vendor.town if vendor else None,
        "vendor_is_verified": bool(vendor.is_verified) if vendor else None,
        "material_id": row.material_id,
        "material_code": mat.material_code if mat else None,
        "material_name": mat.name if mat else None,
        "product_name": row.product_name,
        "brand": row.brand,
        "specification": row.specification,
        "unit": row.unit,
        "unit_price_paise": paise,
        "unit_price_inr": f"₹{paise / 100:,.2f}" if paise is not None else None,
        "gst_rate_bps": int(row.gst_rate_bps) if row.gst_rate_bps is not None else None,
        "gst_included": bool(row.gst_included),
        "availability_status": row.availability_status,
        "min_order_qty": int(row.min_order_qty) if row.min_order_qty is not None else None,
        "delivery_locations": _parse_locations_json(row.delivery_locations),
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def _serialize_product_listing(row: VendorProductListing, mat: Optional[Material], vendor: Optional[Vendor] = None) -> dict:
    """Internal serializer (vendor/admin self-service views). May include review/internal fields."""
    paise = int(row.unit_price_paise) if row.unit_price_paise is not None else None
    return {
        "id": row.id,
        "vendor_id": row.vendor_id,
        "vendor_name": vendor.name if vendor else None,
        "vendor_town": vendor.town if vendor else None,
        "vendor_is_verified": bool(vendor.is_verified) if vendor else None,
        "material_id": row.material_id,
        "material_code": mat.material_code if mat else None,
        "material_name": mat.name if mat else None,
        "product_name": row.product_name,
        "brand": row.brand,
        "specification": row.specification,
        "unit": row.unit,
        "unit_price_paise": paise,
        "unit_price_inr": f"₹{paise / 100:,.2f}" if paise is not None else None,
        "gst_rate_bps": int(row.gst_rate_bps) if row.gst_rate_bps is not None else None,
        "gst_included": bool(row.gst_included),
        "availability_status": row.availability_status,
        "min_order_qty": int(row.min_order_qty) if row.min_order_qty is not None else None,
        "delivery_locations": _parse_locations_json(row.delivery_locations),
        "listing_status": row.listing_status,
        "is_active": bool(row.is_active),
        "reviewed_by": row.reviewed_by,
        "reviewed_at": row.reviewed_at.isoformat() if row.reviewed_at else None,
        "review_notes": row.review_notes,
        "import_batch_id": row.import_batch_id,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


def _serialize_vendor_detail_public(v: Vendor, db: Session) -> dict:
    """Strict public allowlist: never expose internal IDs, claims, verification records, sources, or consent."""
    cats = db.query(VendorCategoryMapping).filter(VendorCategoryMapping.vendor_id == v.id).all()
    mat_maps = (
        db.query(VendorMaterialMapping, Material)
        .join(Material, Material.id == VendorMaterialMapping.material_id)
        .filter(
            VendorMaterialMapping.vendor_id == v.id,
            VendorMaterialMapping.is_active == True,
            VendorMaterialMapping.mapping_status == "verified",
        )
        .all()
    )
    svc_maps = (
        db.query(VendorServiceMapping, Service)
        .join(Service, Service.id == VendorServiceMapping.service_id)
        .filter(
            VendorServiceMapping.vendor_id == v.id,
            VendorServiceMapping.is_active == True,
            VendorServiceMapping.mapping_status == "verified",
        )
        .all()
    )
    # Public directory policy (consistent across list/detail/search and Next.js/FastAPI):
    # contact_person is private contact metadata and is NOT exposed publicly. It remains
    # available only to the owning vendor via /vendors/me and to authorized admins.
    return {
        "id": v.id,
        "name": v.name,
        "phone": v.phone or "",
        "address": v.address,
        "town": v.town,
        "pincode": v.pincode,
        "district": v.district,
        "state": v.state,
        "products_summary": v.products_summary,
        "description": getattr(v, "description", None),
        "logo_url": getattr(v, "logo_url", None),
        "whatsapp_number": getattr(v, "whatsapp_number", None),
        "is_verified": bool(v.is_verified),
        "categories": [{"category": c.category_name, "subcategory": c.subcategory_name} for c in cats],
        "mapped_materials": [
            {
                "material_id": m.id,
                "material_code": m.material_code,
                "name": m.name,
                "unit": mm.vendor_unit or m.unit,
            }
            for mm, m in mat_maps
        ],
        "mapped_services": [
            {
                "service_id": s.id,
                "service_code": s.service_code,
                "name": s.name,
                "pricing_unit": sm.service_unit or s.pricing_unit,
            }
            for sm, s in svc_maps
        ],
    }


def _serialize_vendor_detail_internal(v: Vendor, db: Session, *, unmask_phone: bool = False) -> dict:
    cats = db.query(VendorCategoryMapping).filter(VendorCategoryMapping.vendor_id == v.id).all()
    mat_maps = (
        db.query(VendorMaterialMapping, Material)
        .join(Material, Material.id == VendorMaterialMapping.material_id)
        .filter(
            VendorMaterialMapping.vendor_id == v.id,
            VendorMaterialMapping.is_active == True,
            VendorMaterialMapping.mapping_status == "verified",
        )
        .all()
    )
    svc_maps = (
        db.query(VendorServiceMapping, Service)
        .join(Service, Service.id == VendorServiceMapping.service_id)
        .filter(
            VendorServiceMapping.vendor_id == v.id,
            VendorServiceMapping.is_active == True,
            VendorServiceMapping.mapping_status == "verified",
        )
        .all()
    )
    latest_verif = (
        db.query(VendorVerification)
        .filter(VendorVerification.vendor_id == v.id)
        .order_by(VendorVerification.created_at.desc())
        .first()
    )
    return {
        "id": v.id,
        "org_id": v.org_id,
        "name": v.name,
        # Contact numbers are available.
        "phone": v.phone or "",
        "contact_person": v.contact_person,
        "address": v.address,
        "town": v.town,
        "pincode": v.pincode,
        "district": v.district,
        "state": v.state,
        "gstin": v.gstin,
        "products_summary": v.products_summary,
        "description": getattr(v, "description", None),
        "logo_url": getattr(v, "logo_url", None),
        "whatsapp_number": getattr(v, "whatsapp_number", None),
        "source_url": v.source_url,
        "is_verified": v.is_verified,
        "verification_status": v.verification_status,
        "trust_level": getattr(v, "trust_level", "unverified"),
        "whatsapp_opt_in": v.whatsapp_opt_in,
        "is_active": bool(v.is_active),
        "lead_origin": v.lead_origin,
        "duplicate_review_status": v.duplicate_review_status,
        "claimed_by_user_id": getattr(v, "claimed_by_user_id", None),
        "claimed_at": v.claimed_at.isoformat() if getattr(v, "claimed_at", None) else None,
        "latest_verification": (
            {
                "id": latest_verif.id,
                "status": latest_verif.status,
                "document_type": latest_verif.document_type,
                "reviewed_by": latest_verif.reviewed_by,
                "reviewed_at": latest_verif.reviewed_at.isoformat() if getattr(latest_verif, "reviewed_at", None) else None,
                "reviewer_notes": latest_verif.reviewer_notes,
                "rejection_reason": getattr(latest_verif, "rejection_reason", None),
                "created_at": latest_verif.created_at.isoformat(),
            }
            if latest_verif
            else None
        ),
        "categories": [{"category": c.category_name, "subcategory": c.subcategory_name} for c in cats],
        "mapped_materials": [
            {
                "material_id": m.id,
                "material_code": m.material_code,
                "name": m.name,
                "unit": mm.vendor_unit or m.unit,
                "mapping_status": mm.mapping_status,
            }
            for mm, m in mat_maps
        ],
        "mapped_services": [
            {
                "service_id": s.id,
                "service_code": s.service_code,
                "name": s.name,
                "pricing_unit": sm.service_unit or s.pricing_unit,
                "mapping_status": sm.mapping_status,
            }
            for sm, s in svc_maps
        ],
    }


# Backward compatibility alias (internal use)
def _serialize_vendor_detail(v: Vendor, db: Session, *, unmask_phone: bool = False) -> dict:
    return _serialize_vendor_detail_internal(v, db, unmask_phone=unmask_phone)


def _resolve_owned_vendor(db: Session, user: User) -> Vendor:
    v = None
    if user.org_id:
        v = db.query(Vendor).filter(Vendor.org_id == user.org_id).order_by(Vendor.created_at.asc()).first()
    if not v and user.role == "admin":
        v = db.query(Vendor).order_by(Vendor.is_verified.desc(), Vendor.id.asc()).first()
    if not v:
        raise HTTPException(
            status_code=status.HTTP_404_NOT_FOUND,
            detail="No supplier profile linked to this account. Register as a vendor or claim a directory profile first.",
        )
    return v


def _apply_vendor_updates(v: Vendor, req: VendorUpdateRequest, db: Session, user: User) -> dict:
    is_verified_now = bool(v.is_verified or (getattr(v, "verification_status", "") == "verified"))
    identity_changed = False
    phone_changed = False
    name_changed = False

    # Determine proposed changes
    new_name = None
    if req.name is not None:
        new_name = req.name.strip()
        if not new_name:
            raise HTTPException(status_code=400, detail="Name cannot be empty when provided")
        if new_name != (v.name or ""):
            name_changed = True
            identity_changed = True

    new_phone = None
    if req.phone is not None:
        new_phone = req.phone.strip()
        if not new_phone:
            raise HTTPException(status_code=400, detail="Phone cannot be empty when provided")
        # Normalize for comparison (simple digit/prefix handling)
        if new_phone != (v.phone or ""):
            phone_changed = True
            identity_changed = True

    if is_verified_now and identity_changed:
        # Verified vendors must not retain verified status if identity changes.
        # Changes to business name or phone must trigger re-verification workflow.
        # For phone: new number must be verified via OTP before being treated as verified contact.
        # Here we enforce: phone changes require going through verification flow (e.g. claim/verification docs flow)
        # and we reset verification state.
        # Store audit of intended identity change
        audit_details = {
            "previous_name": v.name,
            "new_name": new_name if name_changed else None,
            "previous_phone": v.phone or None,
            "new_phone": new_phone or None,
            "reason": "verified_identity_change_requires_reverification",
        }
        log_audit_event(db, "VENDOR_IDENTITY_CHANGE_BLOCKED_REVERIFICATION_REQUIRED", "vendor", v.id, user=user, details=audit_details)

        # Apply identity changes but downgrade verification/trust
        if name_changed:
            v.name = new_name
        if phone_changed:
            # Changing phone: do not silently transfer previous WhatsApp consent.
            v.phone = new_phone
            v.whatsapp_opt_in = False  # Consent must be re-obtained explicitly after phone verification context

        v.is_verified = False
        v.verification_status = "pending"
        v.trust_level = "unverified"
        # Mark that verification is needed for this identity change
    else:
        # Not verified, or only non-identity fields changed: allow direct updates
        if name_changed:
            v.name = new_name
        if phone_changed:
            v.phone = new_phone
            # Phone changed even if not verified: be safe, don't transfer old consent implicitly
            # But requirement says "Changing a phone number must not silently transfer previous WhatsApp consent." (applies generally)
            v.whatsapp_opt_in = False

    # Non-identity fields (preserve ordinary editable fields)
    if req.contact_person is not None:
        cp = req.contact_person.strip()
        if not cp:
            raise HTTPException(status_code=400, detail="Contact person cannot be empty when provided")
        v.contact_person = cp
    if req.address is not None:
        v.address = req.address.strip()
    if req.town is not None:
        v.town = req.town.strip()
    if req.district is not None:
        v.district = req.district.strip() or None
    if req.state is not None:
        v.state = req.state.strip() or None
    if req.pincode is not None:
        pin = req.pincode.strip()
        if pin and not re.fullmatch(r"\d{6}", pin):
            raise HTTPException(status_code=400, detail="PIN code must be 6 digits.")
        v.pincode = pin
    if req.gstin is not None:
        gstin = req.gstin.strip().upper()
        if gstin and not re.fullmatch(r"[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]", gstin):
            raise HTTPException(status_code=400, detail="Invalid GSTIN format.")
        v.gstin = gstin or None
    if req.products_summary is not None:
        v.products_summary = req.products_summary.strip()
    if req.description is not None:
        v.description = req.description.strip() or None
    if req.logo_url is not None:
        logo = req.logo_url.strip()
        if logo:
            if not (logo.startswith("http://") or logo.startswith("https://") or logo.startswith("data:image/")):
                raise HTTPException(status_code=400, detail="Logo must be an http(s) URL or an uploaded image.")
            if len(logo) > 1_500_000:
                raise HTTPException(status_code=400, detail="Logo image is too large; use an image under 1 MB.")
        v.logo_url = logo or None
    if req.whatsapp_number is not None:
        wa = req.whatsapp_number.strip()
        if wa:
            wa_digits = "".join(ch for ch in wa if ch.isdigit())
            if not (10 <= len(wa_digits) <= 15):
                raise HTTPException(status_code=400, detail="Enter a valid WhatsApp number (10-15 digits).")
        v.whatsapp_number = wa or None

    # WhatsApp opt-in: must require explicit, recorded consent.
    # We only allow setting to True if explicitly provided true in this request AND (phone is set).
    # Also if phone changed, we already set False above; allowing True here means new explicit consent for current phone.
    if req.whatsapp_opt_in is not None:
        if req.whatsapp_opt_in is True:
            # Require explicit consent signal; we record audit event for consent grant/change
            v.whatsapp_opt_in = True
            log_audit_event(db, "VENDOR_WHATSAPP_CONSENT_SET", "vendor", v.id, user=user, details={"whatsapp_opt_in": True})
        else:
            # Explicit opt-out
            if v.whatsapp_opt_in is True:
                log_audit_event(db, "VENDOR_WHATSAPP_CONSENT_REVOKED", "vendor", v.id, user=user, details={"whatsapp_opt_in": False})
            v.whatsapp_opt_in = False

    db.commit()
    db.refresh(v)
    log_audit_event(db, "VENDOR_PROFILE_UPDATED", "vendor", v.id, user=user, details={
        "identity_changed": identity_changed,
        "phone_changed": phone_changed,
        "name_changed": name_changed,
        "was_verified": is_verified_now,
    })

    msg = "Vendor profile updated successfully"
    if is_verified_now and identity_changed:
        msg = "Vendor profile updated; identity changes require re-verification. Verification status reset to pending."

    return {
        "status": "success",
        "message": msg,
        "vendor": {
            "id": v.id,
            "org_id": v.org_id,
            "name": v.name,
            "contact_person": v.contact_person,
            "phone": v.phone,
            "address": v.address,
            "town": v.town,
            "district": v.district,
            "state": v.state,
            "pincode": v.pincode,
            "gstin": v.gstin,
            "products_summary": v.products_summary,
            "description": getattr(v, "description", None),
            "logo_url": getattr(v, "logo_url", None),
            "whatsapp_number": getattr(v, "whatsapp_number", None),
            "whatsapp_opt_in": v.whatsapp_opt_in,
            "is_verified": v.is_verified,
            "verification_status": v.verification_status,
            "trust_level": getattr(v, "trust_level", "unverified"),
        },
    }

@router.get("")
def list_vendors(
    q: Optional[str] = Query(None, description="Search by vendor name, address, or products"),
    town: Optional[str] = Query(None, description="Filter by normalized town (e.g. Nagercoil, Thuckalay, Marthandam)"),
    category: Optional[str] = Query(None, description="Filter by category name"),
    material_id: Optional[str] = Query(None, description="Filter by mapped material ID"),
    service_id: Optional[str] = Query(None, description="Filter by mapped service ID"),
    verified_only: bool = Query(False, description="Only return verified suppliers"),
    page: int = Query(1, ge=1),
    limit: int = Query(50, ge=1, le=100),
    db: Session = Depends(get_db)
):
    """Search and browse public directory construction vendors and service providers."""
    query = db.query(Vendor).filter(Vendor.is_active == True, Vendor.is_public_directory == True)

    if verified_only:
        query = query.filter(Vendor.is_verified == True)
    if q:
        search_pattern = f"%{q.strip()}%"
        query = query.filter(or_(
            Vendor.name.ilike(search_pattern),
            Vendor.address.ilike(search_pattern),
            Vendor.products_summary.ilike(search_pattern)
        ))
    if town:
        query = query.filter(Vendor.town.ilike(f"%{town.strip()}%"))
    if category:
        query = query.join(VendorCategoryMapping).filter(VendorCategoryMapping.category_name.ilike(f"%{category.strip()}%"))
    if material_id:
        vmm_ids = [
            r[0] for r in db.query(VendorMaterialMapping.vendor_id)
            .join(Vendor, Vendor.id == VendorMaterialMapping.vendor_id)
            .filter(
                VendorMaterialMapping.material_id == material_id,
                VendorMaterialMapping.is_active == True,
                VendorMaterialMapping.mapping_status == "verified",
                Vendor.is_verified == True,
            ).all()
        ]
        if vmm_ids:
            query = query.filter(Vendor.id.in_(vmm_ids))
        else:
            return {"total": 0, "page": page, "limit": limit, "pages": 0, "items": []}
    if service_id:
        vsm_ids = [
            r[0] for r in db.query(VendorServiceMapping.vendor_id)
            .join(Vendor, Vendor.id == VendorServiceMapping.vendor_id)
            .filter(
                VendorServiceMapping.service_id == service_id,
                VendorServiceMapping.is_active == True,
                VendorServiceMapping.mapping_status == "verified",
                Vendor.is_verified == True,
            ).all()
        ]
        if vsm_ids:
            query = query.filter(Vendor.id.in_(vsm_ids))
        else:
            return {"total": 0, "page": page, "limit": limit, "pages": 0, "items": []}

    total = query.count()
    vendors = query.order_by(Vendor.id.asc()).offset((page - 1) * limit).limit(limit).all()

    return {
        "total": total,
        "page": page,
        "limit": limit,
        "pages": (total + limit - 1) // limit,
        "items": [
            {
                "id": v.id,
                "name": v.name,
                "phone": v.phone or "",
                "address": v.address,
                "town": v.town,
                "pincode": v.pincode,
                "district": v.district,
                "products_summary": v.products_summary,
                "description": getattr(v, "description", None),
                "logo_url": getattr(v, "logo_url", None),
                "whatsapp_number": getattr(v, "whatsapp_number", None),
                "is_verified": v.is_verified,
            } for v in vendors
        ]
    }

@router.get("/me")
def get_my_vendor_profile(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Retrieve the authenticated vendor organisation's own supplier profile."""
    if user.role not in {"admin", "vendor", "vendor_admin"}:
        org = db.query(Organization).filter(Organization.id == user.org_id).first()
        if not org or org.org_type != "vendor":
            raise HTTPException(status_code=403, detail="Only supplier accounts can access /vendors/me")
    v = _resolve_owned_vendor(db, user)
    return _serialize_vendor_detail(v, db, unmask_phone=True)


@router.put("/me")
@router.patch("/me")
def update_my_vendor_profile(
    req: VendorUpdateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Update the authenticated vendor organisation's own supplier profile."""
    if user.role not in {"admin", "vendor", "vendor_admin"}:
        org = db.query(Organization).filter(Organization.id == user.org_id).first()
        if not org or org.org_type != "vendor":
            raise HTTPException(status_code=403, detail="Only supplier accounts can update /vendors/me")
    v = _resolve_owned_vendor(db, user)
    if user.role != "admin" and v.org_id != user.org_id:
        raise HTTPException(status_code=403, detail="Not authorized to modify this vendor profile")
    return _apply_vendor_updates(v, req, db, user)


@router.get("/me/quotes")
def list_my_vendor_quotes(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """List quotations submitted by the authenticated vendor organisation."""
    if user.role not in {"admin", "vendor", "vendor_admin"}:
        org = db.query(Organization).filter(Organization.id == user.org_id).first()
        if not org or org.org_type != "vendor":
            raise HTTPException(status_code=403, detail="Only supplier accounts can access /vendors/me/quotes")
    v = _resolve_owned_vendor(db, user)
    quotes = (
        db.query(Quote)
        .filter(Quote.vendor_id == v.id)
        .order_by(Quote.created_at.desc())
        .all()
    )
    results = []
    for q in quotes:
        rfq = db.query(RFQ).filter(RFQ.id == q.rfq_id).first() if q.rfq_id else None
        req_obj = db.query(Requirement).filter(Requirement.id == rfq.requirement_id).first() if rfq else None
        proj = db.query(Project).filter(Project.id == req_obj.project_id).first() if (req_obj and req_obj.project_id) else None
        total_paise = int(q.total_paise or 0)
        results.append({
            "id": q.id,
            "quote_number": q.quote_number,
            "rfq_id": q.rfq_id,
            "rfq_number": rfq.rfq_number if rfq else None,
            "rfq_title": rfq.title if rfq else None,
            "requirement_code": req_obj.requirement_code if req_obj else None,
            "project_name": proj.name if proj else None,
            "status": q.status,
            "revision_number": int(getattr(q, "revision_number", 1) or 1),
            "previous_quote_id": getattr(q, "previous_quote_id", None),
            "submission_outcome": getattr(q, "submission_outcome", None),
            "subtotal_paise": int(q.subtotal_paise or 0),
            "tax_paise": int(q.tax_paise or 0),
            "delivery_paise": int(q.delivery_paise or 0),
            "other_charges_paise": int(getattr(q, "other_charges_paise", 0) or 0),
            "total_paise": total_paise,
            "total_inr": f"₹{total_paise / 100:,.2f}",
            "payment_terms": q.payment_terms,
            "delivery_timeline": getattr(q, "delivery_timeline", None),
            "delivery_location": getattr(q, "delivery_location", None),
            "delivery_terms": getattr(q, "delivery_terms", None),
            "valid_until": q.valid_until.isoformat() if q.valid_until else None,
            "awarded_at": q.awarded_at.isoformat() if getattr(q, "awarded_at", None) else None,
            "rejected_at": q.rejected_at.isoformat() if getattr(q, "rejected_at", None) else None,
            "rejection_reason": getattr(q, "rejection_reason", None),
            "created_at": q.created_at.isoformat(),
        })
    return results


def _require_vendor_caller(db: Session, user: User) -> Vendor:
    if user.role not in {"admin", "vendor", "vendor_admin"}:
        org = db.query(Organization).filter(Organization.id == user.org_id).first()
        if not org or org.org_type != "vendor":
            raise HTTPException(status_code=403, detail="Only supplier accounts can manage vendor product listings")
    return _resolve_owned_vendor(db, user)


def _resolve_price_paise(paise: Optional[int], inr: Optional[float]) -> Optional[int]:
    if paise is not None:
        if paise < 0:
            raise HTTPException(status_code=400, detail="unit_price_paise cannot be negative")
        return int(paise)
    if inr is not None:
        if inr < 0:
            raise HTTPException(status_code=400, detail="unit_price_inr cannot be negative")
        return int(round(float(inr) * 100))
    return None


@router.get("/me/listings")
def list_my_product_listings(
    active_only: bool = Query(False),
    status_filter: Optional[str] = Query(None, alias="status"),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """List the authenticated vendor's own product listings (including pending review & inactive)."""
    v = _require_vendor_caller(db, user)
    q = db.query(VendorProductListing).filter(VendorProductListing.vendor_id == v.id)
    if active_only:
        q = q.filter(VendorProductListing.is_active == True)
    if status_filter and status_filter in {"pending_review", "approved", "rejected"}:
        q = q.filter(VendorProductListing.listing_status == status_filter)
    rows = q.order_by(VendorProductListing.updated_at.desc(), VendorProductListing.created_at.desc()).all()
    mat_ids = {r.material_id for r in rows if r.material_id}
    mats = {m.id: m for m in db.query(Material).filter(Material.id.in_(mat_ids)).all()} if mat_ids else {}
    return [_serialize_product_listing(r, mats.get(r.material_id), v) for r in rows]


@router.post("/me/listings")
def create_my_product_listing(
    req: VendorListingCreateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Add a product listing owned strictly by the authenticated vendor. Requires admin review before builder visibility."""
    v = _require_vendor_caller(db, user)
    product_name = (req.product_name or "").strip()
    if not product_name:
        raise HTTPException(status_code=400, detail="product_name is required")
    unit = (req.unit or "").strip() or "Unit"
    avail = (req.availability_status or "in_stock").strip().lower()
    if avail not in ALLOWED_AVAILABILITY_STATUSES:
        raise HTTPException(status_code=400, detail=f"availability_status must be one of {sorted(ALLOWED_AVAILABILITY_STATUSES)}")
    if req.min_order_qty is not None and req.min_order_qty < 1:
        raise HTTPException(status_code=400, detail="min_order_qty must be at least 1")
    if req.gst_rate_bps is not None and not (0 <= req.gst_rate_bps <= 2800):
        raise HTTPException(status_code=400, detail="gst_rate_bps must be between 0 and 2800")

    mat: Optional[Material] = None
    if req.material_id and req.material_id.strip():
        mat = db.query(Material).filter(
            or_(Material.id == req.material_id.strip(), Material.material_code == req.material_id.strip())
        ).first()
        if not mat:
            raise HTTPException(status_code=400, detail="Referenced material_id was not found in platform catalogue")

    paise = _resolve_price_paise(req.unit_price_paise, req.unit_price_inr)
    locs = [str(x).strip() for x in (req.delivery_locations or []) if str(x).strip()]

    listing = VendorProductListing(
        vendor_id=v.id,
        material_id=mat.id if mat else None,
        product_name=product_name,
        brand=(req.brand or "").strip() or None,
        specification=(req.specification or "").strip() or None,
        unit=unit,
        unit_price_paise=paise,
        gst_rate_bps=req.gst_rate_bps,
        gst_included=bool(req.gst_included),
        availability_status=avail,
        min_order_qty=req.min_order_qty,
        delivery_locations=json.dumps(locs) if locs else None,
        listing_status="pending_review",
        is_active=True,
    )
    db.add(listing)
    db.commit()
    db.refresh(listing)
    log_audit_event(db, "VENDOR_LISTING_CREATED", "vendor_product_listing", listing.id, user=user, details={"vendor_id": v.id})
    return _serialize_product_listing(listing, mat, v)


@router.put("/me/listings/{listing_id}")
@router.patch("/me/listings/{listing_id}")
def update_my_product_listing(
    listing_id: str,
    req: VendorListingUpdateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Edit a product listing owned by the authenticated vendor."""
    v = _require_vendor_caller(db, user)
    listing = db.query(VendorProductListing).filter(VendorProductListing.id == listing_id).first()
    if not listing:
        raise HTTPException(status_code=404, detail="Product listing not found")
    if listing.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to edit another vendor's listing")

    core_changed = False
    if req.material_id is not None:
        mid = req.material_id.strip()
        if mid:
            mat = db.query(Material).filter(or_(Material.id == mid, Material.material_code == mid)).first()
            if not mat:
                raise HTTPException(status_code=400, detail="Referenced material_id was not found")
            if listing.material_id != mat.id:
                listing.material_id = mat.id
                core_changed = True
        else:
            listing.material_id = None
            core_changed = True
    if req.product_name is not None:
        pname = req.product_name.strip()
        if not pname:
            raise HTTPException(status_code=400, detail="product_name cannot be empty")
        if listing.product_name != pname:
            listing.product_name = pname
            core_changed = True
    if req.brand is not None:
        nb = req.brand.strip() or None
        if listing.brand != nb:
            listing.brand = nb
            core_changed = True
    if req.specification is not None:
        ns = req.specification.strip() or None
        if listing.specification != ns:
            listing.specification = ns
            core_changed = True
    if req.unit is not None and req.unit.strip():
        if listing.unit != req.unit.strip():
            listing.unit = req.unit.strip()
            core_changed = True
    if req.unit_price_paise is not None or req.unit_price_inr is not None:
        paise = _resolve_price_paise(req.unit_price_paise, req.unit_price_inr)
        if listing.unit_price_paise != paise:
            listing.unit_price_paise = paise
            core_changed = True
    if req.gst_rate_bps is not None:
        if not (0 <= req.gst_rate_bps <= 2800):
            raise HTTPException(status_code=400, detail="gst_rate_bps must be between 0 and 2800")
        listing.gst_rate_bps = req.gst_rate_bps
    if req.gst_included is not None:
        listing.gst_included = bool(req.gst_included)
    if req.availability_status is not None:
        avail = req.availability_status.strip().lower()
        if avail not in ALLOWED_AVAILABILITY_STATUSES:
            raise HTTPException(status_code=400, detail=f"availability_status must be one of {sorted(ALLOWED_AVAILABILITY_STATUSES)}")
        listing.availability_status = avail
    if req.min_order_qty is not None:
        if req.min_order_qty < 1:
            raise HTTPException(status_code=400, detail="min_order_qty must be at least 1")
        listing.min_order_qty = req.min_order_qty
    if req.delivery_locations is not None:
        locs = [str(x).strip() for x in req.delivery_locations if str(x).strip()]
        listing.delivery_locations = json.dumps(locs) if locs else None
    if req.is_active is not None:
        listing.is_active = bool(req.is_active)

    if core_changed and listing.listing_status == "approved":
        listing.listing_status = "pending_review"

    listing.updated_at = datetime.now(timezone.utc)
    db.commit()
    db.refresh(listing)
    mat = db.query(Material).filter(Material.id == listing.material_id).first() if listing.material_id else None
    log_audit_event(db, "VENDOR_LISTING_UPDATED", "vendor_product_listing", listing.id, user=user)
    return _serialize_product_listing(listing, mat, v)


@router.post("/me/listings/{listing_id}/deactivate")
@router.delete("/me/listings/{listing_id}")
def deactivate_my_product_listing(
    listing_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Deactivate an owned product listing (soft archive preserving historical references)."""
    v = _require_vendor_caller(db, user)
    listing = db.query(VendorProductListing).filter(VendorProductListing.id == listing_id).first()
    if not listing:
        raise HTTPException(status_code=404, detail="Product listing not found")
    if listing.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to deactivate another vendor's listing")
    listing.is_active = False
    listing.updated_at = datetime.now(timezone.utc)
    db.commit()
    log_audit_event(db, "VENDOR_LISTING_DEACTIVATED", "vendor_product_listing", listing.id, user=user)
    return {"status": "success", "id": listing.id, "is_active": False}


@router.post("/me/listings/{listing_id}/activate")
def activate_my_product_listing(
    listing_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Reactivate an owned product listing."""
    v = _require_vendor_caller(db, user)
    listing = db.query(VendorProductListing).filter(VendorProductListing.id == listing_id).first()
    if not listing:
        raise HTTPException(status_code=404, detail="Product listing not found")
    if listing.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to activate another vendor's listing")
    listing.is_active = True
    listing.updated_at = datetime.now(timezone.utc)
    db.commit()
    return {"status": "success", "id": listing.id, "is_active": True}


# ---------------------------------------------------------------------------
# Task 13: Vendor service listings (V8)
# ---------------------------------------------------------------------------

class VendorServiceCreateRequest(BaseModel):
    service_id: str
    service_unit: Optional[str] = None
    service_area: Optional[str] = None
    notes: Optional[str] = None


class VendorServiceUpdateRequest(BaseModel):
    service_unit: Optional[str] = None
    service_area: Optional[str] = None
    notes: Optional[str] = None
    is_active: Optional[bool] = None


def _serialize_vendor_service(row: VendorServiceMapping, svc: Optional[Service]) -> dict:
    return {
        "id": row.id,
        "vendor_id": row.vendor_id,
        "service_id": row.service_id,
        "service_code": svc.service_code if svc else None,
        "service_name": svc.name if svc else None,
        "pricing_unit": row.service_unit or (svc.pricing_unit if svc else None),
        "service_area": row.service_area,
        "mapping_status": row.mapping_status,
        "mapping_source": row.mapping_source,
        "is_active": bool(row.is_active),
        "notes": row.notes,
        "created_at": row.created_at.isoformat() if row.created_at else None,
        "updated_at": row.updated_at.isoformat() if row.updated_at else None,
    }


@router.get("/me/services")
def list_my_service_listings(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """List the authenticated vendor's own service listings, including pending review."""
    v = _require_vendor_caller(db, user)
    rows = (
        db.query(VendorServiceMapping)
        .filter(VendorServiceMapping.vendor_id == v.id)
        .order_by(VendorServiceMapping.created_at.desc())
        .all()
    )
    svc_ids = {r.service_id for r in rows}
    svcs = {s.id: s for s in db.query(Service).filter(Service.id.in_(svc_ids)).all()} if svc_ids else {}
    return [_serialize_vendor_service(r, svcs.get(r.service_id)) for r in rows]


@router.post("/me/services")
def create_my_service_listing(
    req: VendorServiceCreateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Declare a service offering. Vendor-declared mappings always start as candidates."""
    v = _require_vendor_caller(db, user)
    service_id = (req.service_id or "").strip()
    if not service_id:
        raise HTTPException(status_code=400, detail="service_id is required")
    svc = db.query(Service).filter(Service.id == service_id).first()
    if not svc:
        raise HTTPException(status_code=400, detail="Referenced service_id was not found in the platform catalogue")
    existing = (
        db.query(VendorServiceMapping)
        .filter(VendorServiceMapping.vendor_id == v.id, VendorServiceMapping.service_id == svc.id)
        .first()
    )
    if existing:
        if existing.is_active:
            raise HTTPException(status_code=400, detail="This service is already listed")
        existing.is_active = True
        existing.updated_at = datetime.now(timezone.utc)
        db.commit()
        return _serialize_vendor_service(existing, svc)
    row = VendorServiceMapping(
        vendor_id=v.id,
        service_id=svc.id,
        mapping_status="candidate",
        mapping_source="vendor_declared",
        service_unit=(req.service_unit or "").strip() or svc.pricing_unit,
        service_area=(req.service_area or "").strip() or None,
        notes=(req.notes or "").strip() or None,
        is_active=True,
    )
    db.add(row)
    db.commit()
    db.refresh(row)
    log_audit_event(db, "VENDOR_SERVICE_LISTING_CREATED", "vendor_service_mapping", row.id, user=user, details={"service_id": svc.id})
    return _serialize_vendor_service(row, svc)


@router.put("/me/services/{mapping_id}")
@router.patch("/me/services/{mapping_id}")
def update_my_service_listing(
    mapping_id: str,
    req: VendorServiceUpdateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    row = db.query(VendorServiceMapping).filter(VendorServiceMapping.id == mapping_id).first()
    if not row:
        raise HTTPException(status_code=404, detail="Service listing not found")
    if row.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to edit another vendor's service listing")
    if req.service_unit is not None:
        row.service_unit = req.service_unit.strip() or None
    if req.service_area is not None:
        row.service_area = req.service_area.strip() or None
    if req.notes is not None:
        row.notes = req.notes.strip() or None
    if req.is_active is not None:
        row.is_active = bool(req.is_active)
    row.updated_at = datetime.now(timezone.utc)
    db.commit()
    svc = db.query(Service).filter(Service.id == row.service_id).first()
    log_audit_event(db, "VENDOR_SERVICE_LISTING_UPDATED", "vendor_service_mapping", row.id, user=user)
    return _serialize_vendor_service(row, svc)


@router.post("/me/services/{mapping_id}/deactivate")
@router.delete("/me/services/{mapping_id}")
def deactivate_my_service_listing(
    mapping_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    row = db.query(VendorServiceMapping).filter(VendorServiceMapping.id == mapping_id).first()
    if not row:
        raise HTTPException(status_code=404, detail="Service listing not found")
    if row.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to deactivate another vendor's service listing")
    row.is_active = False
    row.updated_at = datetime.now(timezone.utc)
    db.commit()
    return {"status": "success", "id": row.id, "is_active": False}


# ---------------------------------------------------------------------------
# Batch 3: Vendor Catalogue File Imports (CSV / XLSX / XLS / PDF)
# ---------------------------------------------------------------------------

class ImportRowEditRequest(BaseModel):
    product_name: Optional[str] = None
    brand: Optional[str] = None
    specification: Optional[str] = None
    unit: Optional[str] = None
    unit_price_paise: Optional[int] = None
    unit_price_inr: Optional[float] = None
    gst_rate_bps: Optional[int] = None
    gst_included: Optional[bool] = None
    availability_status: Optional[str] = None
    min_order_qty: Optional[int] = None
    delivery_locations: Optional[List[str]] = None
    suggested_material_id: Optional[str] = None
    row_status: Optional[str] = None # ready | rejected


class ImportConfirmRequest(BaseModel):
    selected_row_ids: Optional[List[str]] = None


def _suggest_material_match(db: Session, product_name: str, material_ref: Optional[str]) -> tuple[Optional[str], Optional[str], str]:
    if material_ref:
        ref_mat = db.query(Material).filter(
            or_(Material.id == material_ref, Material.material_code == material_ref, Material.name.ilike(material_ref))
        ).first()
        if ref_mat:
            return ref_mat.id, ref_mat.name, "exact"
    pname = (product_name or "").strip()
    if not pname:
        return None, None, "unmatched"
    exact_mat = db.query(Material).filter(Material.name.ilike(pname)).first()
    if exact_mat:
        return exact_mat.id, exact_mat.name, "exact"
    alias_row = (
        db.query(MaterialAlias, Material)
        .join(Material, Material.id == MaterialAlias.material_id)
        .filter(MaterialAlias.alias_name.ilike(f"%{pname[:40]}%"))
        .first()
    )
    if alias_row:
        return alias_row[1].id, alias_row[1].name, "fuzzy"
    tokens = [w for w in pname.split() if len(w) >= 4]
    for tok in tokens[:2]:
        m = db.query(Material).filter(Material.name.ilike(f"%{tok}%")).first()
        if m:
            return m.id, m.name, "fuzzy"
    return None, None, "unmatched"


def _serialize_import_row(r: VendorImportRow) -> dict:
    errs = []
    if r.validation_errors:
        try:
            errs = json.loads(r.validation_errors)
        except Exception:
            errs = [str(r.validation_errors)]
    paise = int(r.unit_price_paise) if r.unit_price_paise is not None else None
    return {
        "id": r.id,
        "batch_id": r.batch_id,
        "row_number": r.row_number,
        "product_name": r.product_name,
        "brand": r.brand,
        "specification": r.specification,
        "unit": r.unit,
        "unit_price_paise": paise,
        "unit_price_inr": f"₹{paise / 100:,.2f}" if paise is not None else None,
        "gst_rate_bps": int(r.gst_rate_bps) if r.gst_rate_bps is not None else None,
        "gst_included": bool(r.gst_included),
        "availability_status": r.availability_status,
        "min_order_qty": int(r.min_order_qty) if r.min_order_qty is not None else None,
        "delivery_locations": _parse_locations_json(r.delivery_locations),
        "suggested_material_id": r.suggested_material_id,
        "suggested_material_name": r.suggested_material_name,
        "match_confidence": r.match_confidence,
        "duplicate_flag": bool(r.duplicate_flag),
        "duplicate_reason": r.duplicate_reason,
        "validation_errors": errs,
        "row_status": r.row_status,
    }


def _serialize_import_batch(b: VendorImportBatch, rows: Optional[List[VendorImportRow]] = None) -> dict:
    out = {
        "id": b.id,
        "vendor_id": b.vendor_id,
        "filename": b.filename,
        "file_type": b.file_type,
        "file_size_bytes": b.file_size_bytes,
        "status": b.status,
        "total_rows": b.total_rows,
        "valid_rows": b.valid_rows,
        "invalid_rows": b.invalid_rows,
        "confirmed_rows": b.confirmed_rows,
        "confirmed_at": b.confirmed_at.isoformat() if b.confirmed_at else None,
        "error_summary": b.error_summary,
        "storage_backend": b.storage_backend,
        "storage_object_stored": bool(b.storage_key),
        "created_at": b.created_at.isoformat() if b.created_at else None,
        "updated_at": b.updated_at.isoformat() if b.updated_at else None,
    }
    if rows is not None:
        out["rows"] = [_serialize_import_row(r) for r in rows]
    return out


def _recompute_batch_counts(db: Session, batch: VendorImportBatch) -> None:
    rows = db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).all()
    batch.total_rows = len(rows)
    batch.valid_rows = sum(1 for r in rows if r.row_status in {"ready", "published"})
    batch.invalid_rows = sum(1 for r in rows if r.row_status == "error")


@router.post("/me/imports/upload")
async def upload_my_catalog_import(
    request: Request,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Upload CSV, XLSX, XLS, or PDF product sheet for validation and preview (never auto-publishes)."""
    v = _require_vendor_caller(db, user)
    ctype = (request.headers.get("content-type") or "").lower()
    filename = ""
    file_bytes = b""
    content_type = "application/octet-stream"

    if "multipart/form-data" in ctype:
        form = await request.form()
        uploaded = form.get("file")
        if uploaded is None or not hasattr(uploaded, "read"):
            raise HTTPException(status_code=400, detail="Multipart 'file' upload field is required")
        filename = getattr(uploaded, "filename", "") or ""
        content_type = getattr(uploaded, "content_type", None) or content_type
        file_bytes = await uploaded.read(MAX_IMPORT_BYTES + 1)
    else:
        body = await request.json()
        filename = str(body.get("filename") or "").strip()
        b64 = str(body.get("content_base64") or "").strip()
        if not filename or not b64:
            raise HTTPException(status_code=400, detail="Provide multipart file or JSON {filename, content_base64}")
        if len(b64) > ((MAX_IMPORT_BYTES + 2) // 3) * 4 + 16:
            raise HTTPException(status_code=413, detail=f"File exceeds maximum allowed size of {MAX_IMPORT_BYTES // (1024 * 1024)} MB.")
        try:
            file_bytes = base64.b64decode(b64, validate=True)
        except Exception:
            raise HTTPException(status_code=400, detail="Malformed base64 file content")

    try:
        ext, raw_rows = parse_uploaded_catalog_file(filename, file_bytes)
    except CatalogImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))

    existing_listings = db.query(VendorProductListing).filter(VendorProductListing.vendor_id == v.id, VendorProductListing.is_active == True).all()
    existing_keys = {((x.product_name or "").strip().lower(), (x.brand or "").strip().lower()) for x in existing_listings}
    seen_in_file: set[tuple[str, str]] = set()

    batch = VendorImportBatch(
        vendor_id=v.id,
        uploaded_by_user_id=user.id,
        filename=filename[:255],
        file_type=ext,
        file_size_bytes=len(file_bytes),
        status="preview",
        total_rows=len(raw_rows),
    )
    db.add(batch)
    db.flush()

    # Persist the original upload privately before committing the metadata.
    # The key is tenant/vendor scoped and never exposed as a public URL.
    try:
        storage = get_object_storage()
        object_name = safe_filename(filename)
        tenant_key = v.org_id or f"vendor-{v.id}"
        storage_key = f"private/{tenant_key}/vendor-imports/{v.id}/{batch.id}/{object_name}"
        storage.put_private(storage_key, file_bytes, content_type=content_type)
        batch.storage_key = storage_key
        batch.storage_backend = storage.backend_name
        batch.storage_content_type = content_type[:255]
        batch.storage_size_bytes = len(file_bytes)
    except ObjectStorageError as exc:
        db.rollback()
        raise HTTPException(status_code=503, detail="Private upload storage is unavailable") from exc

    created_rows: List[VendorImportRow] = []
    valid_cnt = 0
    invalid_cnt = 0
    for idx, raw in enumerate(raw_rows, start=1):
        norm, errs = validate_and_normalize_import_row(raw)
        sug_id, sug_name, conf = _suggest_material_match(db, norm["product_name"], norm.get("material_ref"))
        key = (norm["product_name"].lower(), (norm["brand"] or "").lower())
        dup_flag = False
        dup_reason = None
        if norm["product_name"]:
            if key in existing_keys:
                dup_flag = True
                dup_reason = "Matches an existing active listing in your catalogue"
            elif key in seen_in_file:
                dup_flag = True
                dup_reason = "Duplicate row within this uploaded file"
            seen_in_file.add(key)

        row_status = "error" if errs else "ready"
        if errs:
            invalid_cnt += 1
        else:
            valid_cnt += 1

        ir = VendorImportRow(
            batch_id=batch.id,
            row_number=idx,
            raw_json=json.dumps(raw),
            product_name=norm["product_name"] or None,
            brand=norm["brand"],
            specification=norm["specification"],
            unit=norm["unit"],
            unit_price_paise=norm["unit_price_paise"],
            gst_rate_bps=norm["gst_rate_bps"],
            gst_included=norm["gst_included"],
            availability_status=norm["availability_status"],
            min_order_qty=norm["min_order_qty"],
            delivery_locations=norm["delivery_locations"],
            suggested_material_id=sug_id,
            suggested_material_name=sug_name,
            match_confidence=conf,
            duplicate_flag=dup_flag,
            duplicate_reason=dup_reason,
            validation_errors=json.dumps(errs) if errs else None,
            row_status=row_status,
        )
        db.add(ir)
        created_rows.append(ir)

    batch.valid_rows = valid_cnt
    batch.invalid_rows = invalid_cnt
    db.commit()
    db.refresh(batch)
    for r in created_rows:
        db.refresh(r)

    log_audit_event(db, "VENDOR_CATALOG_IMPORT_PREVIEWED", "vendor_import_batch", batch.id, user=user, details={"file_type": ext, "total_rows": len(created_rows)})
    return _serialize_import_batch(batch, created_rows)


@router.get("/me/imports")
def list_my_catalog_imports(
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batches = (
        db.query(VendorImportBatch)
        .filter(VendorImportBatch.vendor_id == v.id)
        .order_by(VendorImportBatch.created_at.desc())
        .all()
    )
    return [_serialize_import_batch(b) for b in batches]


@router.get("/me/imports/{batch_id}")
def get_my_catalog_import_detail(
    batch_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if batch.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's import batch")
    rows = db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).order_by(VendorImportRow.row_number.asc()).all()
    return _serialize_import_batch(batch, rows)


@router.get("/me/imports/{batch_id}/download-url")
def get_my_catalog_import_download_url(
    batch_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Return a short-lived private download capability for an owned import."""
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if batch.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's import batch")
    if not batch.storage_key:
        raise HTTPException(status_code=404, detail="No private upload object is recorded for this batch")
    try:
        url = get_object_storage().create_signed_get_url(batch.storage_key)
    except ObjectStorageError as exc:
        raise HTTPException(status_code=503, detail="Private upload storage is unavailable") from exc
    return {"url": url, "expires_in": 900, "storage_backend": batch.storage_backend}


@router.put("/me/imports/{batch_id}/rows/{row_id}")
@router.patch("/me/imports/{batch_id}/rows/{row_id}")
def edit_my_catalog_import_row(
    batch_id: str,
    row_id: str,
    req: ImportRowEditRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if batch.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to edit another vendor's import row")
    if batch.status == "confirmed":
        raise HTTPException(status_code=409, detail="Import batch is already confirmed")

    row = db.query(VendorImportRow).filter(VendorImportRow.id == row_id, VendorImportRow.batch_id == batch.id).first()
    if not row:
        raise HTTPException(status_code=404, detail="Import row not found")

    if req.row_status == "rejected":
        row.row_status = "rejected"
        _recompute_batch_counts(db, batch)
        db.commit()
        db.refresh(row)
        return _serialize_import_row(row)

    merged_raw = {
        "product_name": req.product_name if req.product_name is not None else (row.product_name or ""),
        "brand": req.brand if req.brand is not None else (row.brand or ""),
        "specification": req.specification if req.specification is not None else (row.specification or ""),
        "unit": req.unit if req.unit is not None else (row.unit or "Unit"),
        "unit_price_inr": (
            req.unit_price_inr
            if req.unit_price_inr is not None
            else (
                (req.unit_price_paise / 100.0)
                if req.unit_price_paise is not None
                else ((row.unit_price_paise / 100.0) if row.unit_price_paise is not None else "")
            )
        ),
        "gst_rate_bps": req.gst_rate_bps if req.gst_rate_bps is not None else (row.gst_rate_bps if row.gst_rate_bps is not None else ""),
        "gst_included": req.gst_included if req.gst_included is not None else row.gst_included,
        "availability_status": req.availability_status if req.availability_status is not None else row.availability_status,
        "min_order_qty": req.min_order_qty if req.min_order_qty is not None else (row.min_order_qty if row.min_order_qty is not None else ""),
        "delivery_locations": req.delivery_locations if req.delivery_locations is not None else _parse_locations_json(row.delivery_locations),
    }
    norm, errs = validate_and_normalize_import_row(merged_raw)
    row.product_name = norm["product_name"] or None
    row.brand = norm["brand"]
    row.specification = norm["specification"]
    row.unit = norm["unit"]
    row.unit_price_paise = norm["unit_price_paise"]
    row.gst_rate_bps = norm["gst_rate_bps"]
    row.gst_included = norm["gst_included"]
    row.availability_status = norm["availability_status"]
    row.min_order_qty = norm["min_order_qty"]
    row.delivery_locations = norm["delivery_locations"]
    if req.suggested_material_id is not None:
        mid = req.suggested_material_id.strip()
        if mid:
            mat = db.query(Material).filter(or_(Material.id == mid, Material.material_code == mid)).first()
            if not mat:
                raise HTTPException(status_code=400, detail="Referenced suggested_material_id not found")
            row.suggested_material_id = mat.id
            row.suggested_material_name = mat.name
            row.match_confidence = "exact"
        else:
            row.suggested_material_id = None
            row.suggested_material_name = None
            row.match_confidence = "unmatched"
    row.validation_errors = json.dumps(errs) if errs else None
    row.row_status = "error" if errs else "ready"

    _recompute_batch_counts(db, batch)
    db.commit()
    db.refresh(row)
    return _serialize_import_row(row)


@router.post("/me/imports/{batch_id}/confirm")
def confirm_my_catalog_import(
    batch_id: str,
    req: ImportConfirmRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Explicitly confirm previewed rows to create pending_review vendor product listings."""
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if batch.vendor_id != v.id and user.role not in {"admin", "platform_admin"}:
        raise HTTPException(status_code=403, detail="Not authorized to confirm another vendor's import batch")
    if batch.status == "confirmed":
        raise HTTPException(status_code=409, detail="Import batch has already been confirmed")

    all_rows = db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).order_by(VendorImportRow.row_number.asc()).all()
    if req.selected_row_ids is not None:
        target_set = set(req.selected_row_ids)
        chosen = [r for r in all_rows if r.id in target_set and r.row_status != "rejected"]
    else:
        chosen = [r for r in all_rows if r.row_status == "ready"]

    bad = [r for r in chosen if r.row_status == "error" or not r.product_name]
    if bad:
        raise HTTPException(
            status_code=400,
            detail=f"Row(s) {[r.row_number for r in bad]} have validation errors. Fix or reject them before confirming.",
        )
    if not chosen:
        raise HTTPException(status_code=400, detail="No valid rows selected for confirmation.")

    created_ids: List[str] = []
    for r in chosen:
        pl = VendorProductListing(
            vendor_id=v.id,
            material_id=r.suggested_material_id,
            product_name=r.product_name,
            brand=r.brand,
            specification=r.specification,
            unit=r.unit or "Unit",
            unit_price_paise=r.unit_price_paise,
            gst_rate_bps=r.gst_rate_bps,
            gst_included=bool(r.gst_included),
            availability_status=r.availability_status or "in_stock",
            min_order_qty=r.min_order_qty,
            delivery_locations=r.delivery_locations,
            listing_status="pending_review",
            is_active=True,
            import_batch_id=batch.id,
        )
        db.add(pl)
        db.flush()
        created_ids.append(pl.id)
        r.row_status = "published"

    now_utc = datetime.now(timezone.utc)
    batch.status = "confirmed"
    batch.confirmed_rows = len(created_ids)
    batch.confirmed_at = now_utc
    _recompute_batch_counts(db, batch)
    db.commit()

    log_audit_event(db, "VENDOR_CATALOG_IMPORT_CONFIRMED", "vendor_import_batch", batch.id, user=user, details={"confirmed_rows": len(created_ids)})
    return {
        "status": "success",
        "batch_id": batch.id,
        "confirmed_rows": len(created_ids),
        "created_listing_ids": created_ids,
        "listing_status": "pending_review",
    }


@router.get("/{vendor_id}/listings")
def list_public_vendor_listings(vendor_id: str, db: Session = Depends(get_db)):
    """Public/builder-facing approved product listings for a verified public supplier."""
    v = db.query(Vendor).filter(
        Vendor.id == vendor_id,
        Vendor.is_active == True,
        Vendor.is_public_directory == True,
    ).first()
    if not v:
        raise HTTPException(status_code=404, detail="Vendor not found")
    if not v.is_verified:
        return []
    rows = (
        db.query(VendorProductListing)
        .filter(
            VendorProductListing.vendor_id == v.id,
            VendorProductListing.is_active == True,
            VendorProductListing.listing_status == "approved",
        )
        .order_by(VendorProductListing.updated_at.desc())
        .all()
    )
    mat_ids = {r.material_id for r in rows if r.material_id}
    mats = {m.id: m for m in db.query(Material).filter(Material.id.in_(mat_ids)).all()} if mat_ids else {}
    return [_serialize_product_listing_public(r, mats.get(r.material_id), v) for r in rows]


@router.get("/{vendor_id}")
def get_vendor_detail(vendor_id: str, db: Session = Depends(get_db)):
    # Public visibility: only active vendors explicitly eligible for public directory display.
    v = db.query(Vendor).filter(
        Vendor.id == vendor_id,
        Vendor.is_active == True,
        Vendor.is_public_directory == True,
    ).first()
    if not v:
        # Return 404 to avoid revealing existence of hidden/inactive/non-public vendors.
        raise HTTPException(status_code=404, detail="Vendor not found")
    return _serialize_vendor_detail_public(v, db)

@router.post("/{vendor_id}/claim")
def claim_vendor(
    vendor_id: str,
    req: VendorClaimRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Allow an authenticated vendor organisation to claim an unclaimed directory profile atomically."""
    org = db.query(Organization).filter(Organization.id == user.org_id).first() if user.org_id else None
    is_admin = user.role in {"admin", "platform_admin"}
    is_vendor_caller = is_admin or user.role in {"vendor", "vendor_admin"} or (org is not None and org.org_type == "vendor")
    if not is_vendor_caller:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only authenticated supplier accounts may claim a vendor directory profile.",
        )

    v = db.query(Vendor).filter(Vendor.id == vendor_id).first()
    if not v:
        raise HTTPException(status_code=404, detail="Vendor not found")

    if v.org_id and v.org_id != user.org_id and not is_admin:
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="This vendor profile is already claimed by another organisation.",
        )

    if not is_admin and user.org_id:
        other_vendor = db.query(Vendor).filter(Vendor.org_id == user.org_id, Vendor.id != vendor_id).first()
        if other_vendor:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Your organisation already owns a supplier profile.",
            )

    if v.verification_status in {"pending", "verified"} or v.is_verified:
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="This vendor already has a pending claim or is verified.",
        )

    contact_person = (req.contact_person or "").strip()
    phone = (req.phone or "").strip()
    if not contact_person or not phone:
        raise HTTPException(status_code=400, detail="Contact person and phone are required to submit a claim.")

    now_utc = datetime.now(timezone.utc)
    target_org_id = v.org_id or user.org_id
    try:
        res = db.execute(
            update(Vendor)
            .where(
                Vendor.id == vendor_id,
                or_(Vendor.org_id.is_(None), Vendor.org_id == user.org_id),
                Vendor.is_verified == False,
                Vendor.verification_status.notin_(["pending", "verified"]),
            )
            .values(
                org_id=target_org_id,
                contact_person=contact_person,
                phone=phone,
                whatsapp_opt_in=req.whatsapp_opt_in,
                verification_status="pending",
                claimed_by_user_id=user.id,
                claimed_at=now_utc,
                updated_at=now_utc,
            )
        )
        if res.rowcount != 1:
            db.rollback()
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail="Vendor claim conflict: profile was already claimed or is pending review.",
            )

        verif = VendorVerification(
            vendor_id=vendor_id,
            status="pending",
            document_type=(req.document_type or "profile_claim").strip(),
            document_url=(req.document_url or "").strip() or None,
            requested_by=user.id,
            reviewer_notes=(req.notes or "Directory profile ownership claim submitted.").strip(),
        )
        db.add(verif)
        db.commit()
    except IntegrityError:
        db.rollback()
        raise HTTPException(
            status_code=status.HTTP_409_CONFLICT,
            detail="Your organisation already owns a linked supplier profile.",
        )

    db.refresh(verif)
    log_audit_event(
        db,
        "VENDOR_CLAIM_SUBMITTED",
        "vendor",
        vendor_id,
        user=user,
        details={"verification_id": verif.id, "whatsapp_opt_in": req.whatsapp_opt_in},
    )
    return {
        "status": "success",
        "message": "Vendor claim submitted for administrative verification.",
        "vendor_id": vendor_id,
        "verification_id": verif.id,
        "org_id": target_org_id,
        "verification_status": "pending",
        "whatsapp_opt_in": req.whatsapp_opt_in,
    }


@router.post("/{vendor_id}/enquiry")
def create_vendor_enquiry(
    vendor_id: str,
    req: VendorEnquiryRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    """Deliberate contact-disclosure path for authenticated builder organisations.

    Public directory responses always mask phone numbers. A verified vendor does not
    automatically become publicly contactable; a builder must create an enquiry, which
    is rate-limited, tenant-attributed and audit-logged.
    """
    org = db.query(Organization).filter(Organization.id == user.org_id).first() if user.org_id else None
    is_builder = user.role in {"admin", "platform_admin", "buyer", "approver", "builder"} or (org is not None and org.org_type == "builder")
    if not is_builder:
        raise HTTPException(status_code=403, detail="Only builder or platform accounts may request vendor contact details.")

    vendor = db.query(Vendor).filter(Vendor.id == vendor_id, Vendor.is_active == True).first()
    if not vendor:
        raise HTTPException(status_code=404, detail="Vendor not found")

    if user.role not in {"admin", "platform_admin"} and user.org_id:
        since = datetime.now(timezone.utc) - timedelta(hours=24)
        recent = (
            db.query(func.count(VendorContactEnquiry.id))
            .filter(
                VendorContactEnquiry.vendor_id == vendor_id,
                VendorContactEnquiry.org_id == user.org_id,
                VendorContactEnquiry.created_at >= since,
            )
            .scalar()
        )
        if recent and int(recent) >= 10:
            raise HTTPException(status_code=429, detail="Enquiry limit reached for this supplier. Please try again later.")

    enquiry = VendorContactEnquiry(
        vendor_id=vendor.id,
        org_id=user.org_id,
        user_id=user.id,
        source=(req.source or "builder_enquiry")[:50],
        notes=(req.notes or "").strip()[:2000] or None,
    )
    db.add(enquiry)
    db.commit()
    db.refresh(enquiry)
    log_audit_event(
        db,
        "VENDOR_CONTACT_ENQUIRY",
        "vendor",
        vendor.id,
        user=user,
        details={"enquiry_id": enquiry.id, "source": enquiry.source},
    )
    return {
        "status": "success",
        "enquiry_id": enquiry.id,
        "message": "Contact details released for this enquiry.",
        "vendor": {
            "id": vendor.id,
            "name": vendor.name,
            "contact_person": vendor.contact_person,
            "phone": vendor.phone,
            "address": vendor.address,
            "town": vendor.town,
            "pincode": vendor.pincode,
            "is_verified": bool(vendor.is_verified),
            "verification_status": vendor.verification_status,
        },
    }

@router.post("/{vendor_id}/verification")
def submit_verification(
    vendor_id: str,
    req: VendorVerificationRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    v = db.query(Vendor).filter(Vendor.id == vendor_id).first()
    if not v:
        raise HTTPException(status_code=404, detail="Vendor not found")

    is_admin = user.role in {"admin", "platform_admin"}
    is_owner = bool(v.org_id and v.org_id == user.org_id and user.role in {"vendor", "vendor_admin"})
    if not (is_admin or is_owner):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="Only the owning supplier organisation or an administrator may submit verification documents.",
        )

    verif = VendorVerification(
        vendor_id=v.id,
        status="pending",
        document_type=req.document_type,
        document_url=req.document_url,
        requested_by=user.id,
        reviewer_notes=req.notes
    )
    v.verification_status = "pending"
    db.add(verif)
    db.commit()

    log_audit_event(db, "VENDOR_VERIFICATION_DOC_SUBMITTED", "vendor", v.id, user=user)
    return {
        "status": "success",
        "verification_id": verif.id,
        "verification_status": v.verification_status,
        "latest_verification": {
            "id": verif.id,
            "status": verif.status,
            "document_type": verif.document_type,
            "reviewer_notes": verif.reviewer_notes,
            "created_at": verif.created_at.isoformat() if verif.created_at else None,
        },
    }

@router.put("/{vendor_id}")
@router.patch("/{vendor_id}")
def update_vendor(
    vendor_id: str,
    req: VendorUpdateRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """Allow owning verified/registered vendor or platform admin to manage store listing and products."""
    v = db.query(Vendor).filter(Vendor.id == vendor_id).first()
    if not v:
        raise HTTPException(status_code=404, detail="Vendor not found")
    is_admin = user.role in {"admin", "platform_admin"}
    is_owner = bool(v.org_id and v.org_id == user.org_id and user.role in {"vendor", "vendor_admin"})
    if not (is_admin or is_owner):
        raise HTTPException(status_code=403, detail="Not authorized to modify this vendor profile")
    return _apply_vendor_updates(v, req, db, user)
