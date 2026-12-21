import json
import threading
from typing import Optional, List
from datetime import date, datetime, timedelta, timezone
from pydantic import BaseModel, ConfigDict
from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response, status
from sqlalchemy.orm import Session
from sqlalchemy import func, inspect, or_, text

from packages.db.session import get_db
from packages.db.models import (
    Requirement, RequirementLineItem, RFQ, RFQLineItem, RFQVendorInvitation,
    Quote, QuoteLineItem, PurchaseOrder, PurchaseOrderItem, PurchaseOrderApproval, PurchaseOrderRevision, DocumentCounter,
    GoodsReceiptNote, GoodsReceiptItem, POInvoice, POPayment, Organization,
    Vendor, VendorCategoryMapping, VendorMaterialMapping, VendorServiceMapping,
    VendorProductListing, VendorAlias, Project, User, Material, Service, Subcategory, Category,
    ActiveRFQLineItemClaim, Integration, ExternalVendorReference,
)
from apps.api.src.core.webhooks import (
    _public_base_url,
    build_rfq_comparison_data,
    emit_integration_event_best_effort,
    schedule_comparison_window_if_configured,
)
from apps.api.src.core.whatsapp import send_template_message
from apps.api.src.core.security import (
    create_vendor_invite_token,
    get_current_user,
    get_optional_current_user,
    log_audit_event,
    require_roles,
    verify_vendor_invite_token,
)
from apps.api.src.core.units import normalize_unit
from sqlalchemy.exc import IntegrityError

router = APIRouter(prefix="/procurement", tags=["Procurement & Commercial Workflow"])

# Process-level locks to serialize concurrent line-item claiming & quote/RFQ status transitions
_rfq_line_item_lock = threading.Lock()
_quote_submit_lock = threading.Lock()

_OPEN_RFQ_STATUSES = {"open", "issued", "active", "submitted"}


def _get_rfq_submission_rejection_reason(rfq: RFQ, req_obj: Optional[Requirement] = None) -> Optional[str]:
    rfq_status = (rfq.status or "").strip().lower()
    if rfq_status == "awarded":
        return "This RFQ has already been awarded and is no longer accepting quotations."
    if rfq_status == "closed":
        return "This RFQ is closed and no longer accepting quotations."
    if rfq_status == "cancelled":
        return "This RFQ has been cancelled and cannot accept quotations."
    if rfq_status == "expired":
        return "This RFQ has expired and cannot accept quotations."
    if rfq_status not in _OPEN_RFQ_STATUSES:
        return f"This RFQ ({rfq_status or 'inactive'}) is not open for quotations."

    if rfq.submission_deadline is not None:
        deadline_date = rfq.submission_deadline
        if isinstance(deadline_date, datetime):
            deadline_date = deadline_date.date()
        today_utc = datetime.now(timezone.utc).date()
        if deadline_date < today_utc:
            return f"This RFQ submission deadline ({deadline_date.isoformat()}) has passed."

    if req_obj is not None:
        req_status = (req_obj.status or "").strip().lower()
        if req_status == "awarded":
            return "The linked requirement has already been awarded and cannot accept new quotations."
        if req_status == "closed":
            return "The linked requirement is closed and cannot accept new quotations."
        if req_status == "cancelled":
            return "The linked requirement has been cancelled and cannot accept new quotations."
        if req_status == "draft":
            return "The linked requirement is still in draft and not open for quotations."
        if req_status and req_status not in {"submitted", "rfq_created", "quoted"}:
            return f"The linked requirement ({req_status}) is not eligible for quotations."

    return None


def _get_rfq_award_rejection_reason(rfq: RFQ, req_obj: Optional[Requirement] = None) -> Optional[str]:
    """Validate that an RFQ and its linked requirement are eligible for awarding a quote."""
    rfq_status = (rfq.status or "").strip().lower()
    if rfq_status == "awarded":
        return "This RFQ has already been awarded."
    if rfq_status == "closed":
        return "Cannot award a closed RFQ."
    if rfq_status == "cancelled":
        return "Cannot award a cancelled RFQ."
    if rfq_status == "expired":
        return "Cannot award an expired RFQ."
    if rfq_status not in _OPEN_RFQ_STATUSES:
        return f"This RFQ ({rfq_status or 'inactive'}) is not open for award."

    if req_obj is not None:
        req_status = (req_obj.status or "").strip().lower()
        if req_status == "awarded":
            return "The linked requirement has already been awarded."
        if req_status == "closed":
            return "Cannot award an RFQ whose requirement is closed."
        if req_status == "cancelled":
            return "Cannot award an RFQ whose requirement is cancelled."
        if req_status == "draft":
            return "Cannot award a draft requirement."

    return None


def _lock_rfq(db: Session, rfq_id: str) -> Optional[RFQ]:
    q = db.query(RFQ).filter(RFQ.id == rfq_id)
    if db.bind and db.bind.dialect.name == "postgresql":
        q = q.with_for_update()
    return q.first()


def _lock_requirement(db: Session, requirement_id: str) -> Optional[Requirement]:
    q = db.query(Requirement).filter(Requirement.id == requirement_id)
    if db.bind and db.bind.dialect.name == "postgresql":
        q = q.with_for_update()
    return q.first()


def _lock_quote(db: Session, quote_id: str) -> Optional[Quote]:
    q = db.query(Quote).filter(Quote.id == quote_id)
    if db.bind and db.bind.dialect.name == "postgresql":
        q = q.with_for_update()
    return q.first()


def _lock_invitation(db: Session, rfq_id: str, vendor_id: str) -> Optional[RFQVendorInvitation]:
    q = db.query(RFQVendorInvitation).filter(
        RFQVendorInvitation.rfq_id == rfq_id,
        RFQVendorInvitation.vendor_id == vendor_id,
    )
    if db.bind and db.bind.dialect.name == "postgresql":
        q = q.with_for_update()
    return q.first()


def _invitation_link_access_revoked_reason(
    inv: Optional[RFQVendorInvitation], now: Optional[datetime] = None
) -> Optional[str]:
    """Return a rejection reason when an existing invitation link is revoked/expired.

    Returns None for a missing invitation or a declined one — callers keep their own
    wording for those cases. ``revoked_at`` is the builder-controlled immediate
    invalidation of a signed link; ``token_expires_at`` is the per-invitation expiry
    bound (the stateless JWT ``exp`` is checked separately at verification).
    """
    if inv is None:
        return None
    if getattr(inv, "revoked_at", None) is not None:
        return "This quotation link has been revoked by the builder."
    expires_at = getattr(inv, "token_expires_at", None)
    if expires_at is not None:
        now = now or datetime.now(timezone.utc)
        exp = expires_at if getattr(expires_at, "tzinfo", None) else expires_at.replace(tzinfo=timezone.utc)
        if exp <= now:
            return "This quotation link has expired."
    return None


def _is_unique_violation(exc: IntegrityError, tokens: tuple[str, ...]) -> bool:
    orig = getattr(exc, "orig", exc)
    pgcode = getattr(orig, "pgcode", None) or getattr(orig, "sqlstate", None)
    msg = f"{orig} {exc}".lower()
    is_unique = (
        pgcode == "23505"
        or "unique constraint" in msg
        or "duplicate key value violates unique constraint" in msg
        or "is not unique" in msg
    )
    return is_unique and any(tok.lower() in msg for tok in tokens)


def _has_document_counters_table(db: Session) -> bool:
    if not db.bind:
        return False
    try:
        return bool(inspect(db.bind).has_table("document_counters"))
    except Exception:
        return False


def _max_suffix_for_prefix(db: Session, column_attr, prefix: str) -> int:
    rows = db.query(column_attr).filter(column_attr.like(f"{prefix}%")).all()
    max_num = 0
    plen = len(prefix)
    for (val,) in rows:
        if val and str(val).startswith(prefix):
            suffix = str(val)[plen:]
            if suffix.isascii() and suffix.isdigit():
                n = int(suffix)
                if n > max_num:
                    max_num = n
    return max_num


def _allocate_sequential_number(db: Session, prefix: str, column_attr, width: int = 4) -> str:
    """
    Allocate the next formatted document reference (e.g. QTE-NGL-2026-0033, PO-NGL-2026-0012).
    Uses atomic row-locked upsert on document_counters when available, floored by the current
    maximum suffix in the target table so FastAPI and Next.js cannot collide.
    """
    floor_val = _max_suffix_for_prefix(db, column_attr, prefix)
    if _has_document_counters_table(db):
        dialect_name = db.bind.dialect.name if db.bind else ""
        now_utc = datetime.now(timezone.utc)
        max_fn = "GREATEST" if dialect_name == "postgresql" else "MAX"
        stmt = text(
            f"""
            INSERT INTO document_counters (counter_key, last_value, created_at, updated_at)
            VALUES (:key, :init_val, :ts, :ts)
            ON CONFLICT (counter_key) DO UPDATE
            SET last_value = {max_fn}(document_counters.last_value, :floor_val) + 1,
                updated_at = :ts
            RETURNING last_value
            """
        )
        next_val = db.execute(
            stmt,
            {"key": prefix, "init_val": floor_val + 1, "floor_val": floor_val, "ts": now_utc},
        ).scalar_one()
        return f"{prefix}{int(next_val):0{width}d}"
    return f"{prefix}{floor_val + 1:0{width}d}"


def generate_requirement_code(db: Session, creation_date: Optional[date] = None) -> str:
    """
    Generate permanent readable requirement reference, e.g. REQ-20261127-001.
    Uses UTC creation date and shared sequential counter/floor.
    """
    d = creation_date or datetime.now(timezone.utc).date()
    prefix = f"REQ-{d.strftime('%Y%m%d')}-"
    return _allocate_sequential_number(db, prefix, Requirement.requirement_code, width=3)


def generate_rfq_number(db: Session, year: Optional[int] = None) -> str:
    """
    Generate collision-safe sequential RFQ reference, e.g. RFQ-NGL-2026-0010.
    """
    y = year or datetime.now(timezone.utc).year
    prefix = f"RFQ-NGL-{y}-"
    return _allocate_sequential_number(db, prefix, RFQ.rfq_number, width=4)


def generate_quote_number(db: Session, year: Optional[int] = None) -> str:
    """
    Generate collision-safe sequential Quote reference, e.g. QTE-NGL-2026-0033.
    """
    y = year or datetime.now(timezone.utc).year
    prefix = f"QTE-NGL-{y}-"
    return _allocate_sequential_number(db, prefix, Quote.quote_number, width=4)


def generate_po_number(db: Session, year: Optional[int] = None) -> str:
    """
    Generate collision-safe sequential Purchase Order reference, e.g. PO-NGL-2026-0012.
    """
    y = year or datetime.now(timezone.utc).year
    prefix = f"PO-NGL-{y}-"
    return _allocate_sequential_number(db, prefix, PurchaseOrder.po_number, width=4)

# --- Schemas ---

class RequirementLineItemSchema(BaseModel):
    material_id: Optional[str] = None
    service_id: Optional[str] = None
    service_category_id: Optional[str] = None
    requirement_kind: Optional[str] = None # material | service | equipment | labour
    material_name: Optional[str] = None
    subcategory_name: Optional[str] = "General"
    quantity: int
    unit: str = "Unit"
    duration_text: Optional[str] = None
    capacity_or_workers: Optional[str] = None
    target_price_paise: Optional[int] = None
    spec_notes: Optional[str] = None

    # Optional catalogue product selection (additive)
    brand_id: Optional[str] = None
    product_id: Optional[str] = None
    product_variant_id: Optional[str] = None
    orderable_variant_id: Optional[str] = None
    selected_product_label: Optional[str] = None
    selected_variant_label: Optional[str] = None

class CreateRequirementRequest(BaseModel):
    project_id: Optional[str] = None
    title: str
    requirement_type: Optional[str] = None # material | service | mixed
    delivery_address: str
    delivery_date: Optional[date] = None
    instructions: Optional[str] = None
    eligibility_mode: Optional[str] = "invite_only" # invite_only | all_eligible
    eligibility_location: Optional[str] = None
    # Optional per-requirement builder identification snapshot (internal).
    contact_name: Optional[str] = None
    contact_phone: Optional[str] = None
    items: List[RequirementLineItemSchema]

class MatchVendorsRequest(BaseModel):
    line_item_ids: List[str]

class CreateRFQRequest(BaseModel):
    requirement_id: str
    line_item_ids: Optional[List[str]] = None
    title: Optional[str] = None
    submission_deadline: Optional[date] = None
    delivery_address: Optional[str] = None
    instructions: Optional[str] = None
    vendor_ids: Optional[List[str]] = None # If empty or None, no invites or caller selects
    eligibility_mode: Optional[str] = "invite_only" # invite_only | all_eligible
    eligibility_location: Optional[str] = None

class QuoteLineItemSchema(BaseModel):
    model_config = ConfigDict(extra='forbid')

    requirement_line_item_id: Optional[str] = None
    material_name: str
    brand: Optional[str] = None
    quantity: int
    unit: str
    unit_price_paise: int
    tax_rate_bps: int = 0 # Configurable basis points: 0, 500, 1200, 1800, 2800 etc.
    tax_source: Optional[str] = "vendor_declared"
    tax_notes: Optional[str] = None

class SubmitQuoteRequest(BaseModel):
    rfq_id: str
    vendor_id: Optional[str] = None
    invite_token: Optional[str] = None
    valid_until: Optional[date] = None
    payment_terms: Optional[str] = "30 days net"
    delivery_timeline: Optional[str] = None
    delivery_paise: int = 0
    notes: Optional[str] = None
    # Public quotation identity capture. Signed-link suppliers (including builders'
    # external vendors) are not required to register; these confirm the real shop.
    vendor_name: Optional[str] = None
    business_name: Optional[str] = None
    contact_person: Optional[str] = None
    contact_phone: Optional[str] = None
    phone: Optional[str] = None
    gstin: Optional[str] = None
    items: List[QuoteLineItemSchema]

class DistributionExternalVendor(BaseModel):
    vendor_ref: str
    name: str
    contact_hint: Optional[str] = None


class InviteVendorsRequest(BaseModel):
    vendor_ids: Optional[List[str]] = None
    auto_match: bool = True
    # Builder's own suppliers that have no Connect and Builds account.
    external_vendors: Optional[List[DistributionExternalVendor]] = None
    # Dispatch invitation notifications (WhatsApp where consented; otherwise the
    # signed link is still created and delivered via the builder integration).
    send_notifications: bool = True


class ResendInvitationRequest(BaseModel):
    reissue: bool = False   # refresh link expiry and mint a fresh signed link
    force: bool = False     # send even if a non-failed notification already went out

class AwardQuoteRequest(BaseModel):
    notes: Optional[str] = None

class UpdatePOStatusRequest(BaseModel):
    status: str # acknowledged, part_delivered, delivered, cancelled
    notes: Optional[str] = None
    expected_delivery_date: Optional[date] = None
    delivery_schedule_notes: Optional[str] = None


class AcknowledgePORequest(BaseModel):
    expected_delivery_date: Optional[date] = None
    delivery_schedule_notes: Optional[str] = None
    notes: Optional[str] = None


class GRNItemInput(BaseModel):
    purchase_order_item_id: str
    received_qty: int
    accepted_qty: int
    rejected_qty: int = 0
    damaged_qty: int = 0
    remarks: Optional[str] = None


class CreateGRNRequest(BaseModel):
    grn_number: Optional[str] = None
    delivery_challan_no: Optional[str] = None
    notes: Optional[str] = None
    items: List[GRNItemInput]


class CreatePOInvoiceRequest(BaseModel):
    invoice_number: str
    invoice_date: Optional[date] = None
    amount_paise: Optional[int] = None
    amount_inr: Optional[float] = None
    notes: Optional[str] = None


class ReviewPOInvoiceRequest(BaseModel):
    decision: str # approved | rejected
    notes: Optional[str] = None


class CreatePOPaymentRequest(BaseModel):
    invoice_id: Optional[str] = None
    payment_reference: str
    payment_mode: str = "bank_transfer"
    amount_paise: Optional[int] = None
    amount_inr: Optional[float] = None
    paid_at: Optional[datetime] = None
    notes: Optional[str] = None


class POApprovalRequest(BaseModel):
    reason: Optional[str] = None


class PORevisionItemInput(BaseModel):
    purchase_order_item_id: str
    quantity: Optional[int] = None
    unit_price_paise: Optional[int] = None


class PORevisionRequest(BaseModel):
    reason: str
    delivery_address: Optional[str] = None
    delivery_date: Optional[date] = None
    expected_delivery_date: Optional[date] = None
    payment_terms: Optional[str] = None
    notes: Optional[str] = None
    items: Optional[List[PORevisionItemInput]] = None

# --- Requirements Endpoints ---


def _validate_catalogue_selection(db: Session, item) -> None:
    """Validate optional catalogue product/variant selection (additive, safe for legacy nulls)."""
    pid = getattr(item, 'product_id', None)
    vid = getattr(item, 'product_variant_id', None)
    ovid = getattr(item, 'orderable_variant_id', None)
    brand_id = getattr(item, 'brand_id', None)
    material_id = getattr(item, 'material_id', None)
    if not any([pid, vid, ovid, brand_id]):
        return
    try:
        from packages.db.models.catalogue_hierarchy import Brand, CatalogueProduct, CatalogueProductVariant, CatalogueOrderableVariant
    except Exception:
        raise HTTPException(status_code=400, detail='Catalogue product selection is not available on this server.')
    product = None
    if brand_id and not pid and not vid and not ovid:
        brand = db.query(Brand).filter(Brand.id == brand_id, Brand.is_active == True).first()
        if not brand:
            raise HTTPException(status_code=400, detail=f'Selected brand not found/active: {brand_id}')
    if pid:
        product = db.query(CatalogueProduct).filter(CatalogueProduct.id == pid, CatalogueProduct.is_active == True).first()
        if not product:
            raise HTTPException(status_code=400, detail=f'Selected product not found/active: {pid}')
        if material_id and product.material_id != material_id:
            raise HTTPException(status_code=400, detail='Selected product does not belong to the selected material.')
        if brand_id and product.brand_id and product.brand_id != brand_id:
            raise HTTPException(status_code=400, detail='Selected product does not belong to the selected brand.')
        if str(getattr(product, 'verification_status', '')).lower() == 'discontinued':
            raise HTTPException(status_code=400, detail='Selected product is discontinued.')
    variant = None
    if vid:
        variant = db.query(CatalogueProductVariant).filter(CatalogueProductVariant.id == vid, CatalogueProductVariant.is_active == True).first()
        if not variant:
            raise HTTPException(status_code=400, detail=f'Selected product variant not found/active: {vid}')
        if product and variant.product_id != product.id:
            raise HTTPException(status_code=400, detail='Selected variant does not belong to the selected product.')
        if not product:
            product = db.query(CatalogueProduct).filter(CatalogueProduct.id == variant.product_id, CatalogueProduct.is_active == True).first()
            if not product:
                raise HTTPException(status_code=400, detail='Selected variant references missing/inactive product.')
            if material_id and product.material_id != material_id:
                raise HTTPException(status_code=400, detail="Selected variant's product does not belong to the selected material.")
        if str(getattr(variant, 'verification_status', '')).lower() == 'discontinued':
            raise HTTPException(status_code=400, detail='Selected variant is discontinued.')
    if ovid:
        ov = db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.id == ovid, CatalogueOrderableVariant.is_active == True).first()
        if not ov:
            raise HTTPException(status_code=400, detail=f'Selected orderable variant not found/active: {ovid}')
        if variant and ov.variant_id != variant.id:
            raise HTTPException(status_code=400, detail='Selected orderable variant does not belong to the selected variant.')
        if product and ov.product_id != product.id:
            raise HTTPException(status_code=400, detail='Selected orderable variant does not belong to the selected product.')
        if not product and ov.product_id:
            product = db.query(CatalogueProduct).filter(CatalogueProduct.id == ov.product_id, CatalogueProduct.is_active == True).first()
            if not product:
                raise HTTPException(status_code=400, detail='Selected orderable variant references missing/inactive product.')
            if material_id and product.material_id != material_id:
                raise HTTPException(status_code=400, detail="Selected orderable variant's product does not belong to the selected material.")
        if material_id and ov.material_id != material_id:
            raise HTTPException(status_code=400, detail='Selected orderable variant does not belong to the selected material.')
        ov_status = str(getattr(ov, 'verification_status', '') or '').lower()
        if ov_status == 'discontinued':
            raise HTTPException(status_code=400, detail='Selected orderable variant is discontinued.')
        if not bool(getattr(ov, 'is_orderable', False)):
            raise HTTPException(status_code=400, detail='Selected orderable variant is not marked orderable (candidate/needs verification).')
        if ov_status != 'verified':
            raise HTTPException(status_code=400, detail='Only verified, active orderable variants can be selected for new purchases.')
        if product and str(getattr(product, 'verification_status', '') or '').lower() != 'verified':
            raise HTTPException(status_code=400, detail='Selected product is not verified for new purchases.')
        if variant and str(getattr(variant, 'verification_status', '') or '').lower() != 'verified':
            raise HTTPException(status_code=400, detail='Selected variant is not verified for new purchases.')
        if brand_id and product and product.brand_id and product.brand_id != brand_id:
            raise HTTPException(status_code=400, detail='Selected orderable variant brand/product relationship is invalid.')

@router.post("/requirements")
def create_requirement(
    req: CreateRequirementRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db)
):
    # 1. Project Ownership Validation (or auto-assigned Direct Requisitions container)
    project = None
    if req.project_id and req.project_id.strip():
        project = db.query(Project).filter(Project.id == req.project_id.strip(), Project.org_id == user.org_id).first()
        if not project:
            raise HTTPException(status_code=404, detail="Project not found or not owned by your organization")
    else:
        # Ad-hoc / Direct Requisition without creating a dedicated project
        project = db.query(Project).filter(Project.org_id == user.org_id, Project.project_code == "PRJ-DIRECT").first()
        if not project:
            project = Project(
                org_id=user.org_id,
                name="Direct Requisitions (No Project)",
                project_code="PRJ-DIRECT",
                site_address=req.delivery_address.strip() if req.delivery_address else "Kanyakumari District",
                town="Nagercoil",
                pincode="629001",
                budget_paise=0,
                status="active"
            )
            db.add(project)
            db.flush()

    # 2. General Fields Validation
    if not req.title or not req.title.strip():
        raise HTTPException(status_code=400, detail="Requirement title is required")
    if not req.delivery_address or not req.delivery_address.strip():
        raise HTTPException(status_code=400, detail="Delivery address is required")
    if not req.items or len(req.items) == 0:
        raise HTTPException(status_code=400, detail="Requirement must contain at least one material line item")

    # 3. Line Items Validation
    processed_items = []
    for idx, item in enumerate(req.items):
        _validate_catalogue_selection(db, item)
        if item.quantity <= 0:
            raise HTTPException(
                status_code=400,
                detail=f"Line item #{idx+1} quantity must be greater than zero"
            )
        if not item.unit or not item.unit.strip():
            raise HTTPException(
                status_code=400,
                detail=f"Line item #{idx+1} unit is required"
            )

        mat_name = item.material_name.strip() if item.material_name else None
        subcat_name = item.subcategory_name.strip() if item.subcategory_name else "General"
        resolved_service_id = item.service_id.strip() if item.service_id and item.service_id.strip() else None

        if item.material_id:
            mat = db.query(Material).filter(Material.id == item.material_id).first()
            if not mat:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid material ID: '{item.material_id}' not found in catalogue"
                )
            if not mat_name:
                mat_name = mat.name
            if subcat_name == "General" and mat.subcategory:
                subcat_name = mat.subcategory.name

        if resolved_service_id:
            svc = db.query(Service).filter(or_(Service.id == resolved_service_id, Service.service_code == resolved_service_id)).first()
            if not svc:
                raise HTTPException(
                    status_code=400,
                    detail=f"Invalid service ID: '{resolved_service_id}' not found in service catalogue"
                )
            resolved_service_id = svc.id
            resolved_svc_cat_id = item.service_category_id or svc.service_category_id
            if not mat_name:
                mat_name = svc.name
            if subcat_name == "General" and getattr(svc, "service_category", None):
                subcat_name = svc.service_category.name
            default_kind = "equipment" if svc.provider_type == "equipment_rental" else "service"
        else:
            resolved_svc_cat_id = item.service_category_id
            default_kind = "service" if resolved_svc_cat_id else "material"

        req_kind = (item.requirement_kind or default_kind).strip().lower()
        if req_kind not in {"material", "service", "equipment", "labour"}:
            req_kind = default_kind

        if not mat_name:
            raise HTTPException(
                status_code=400,
                detail=f"Line item #{idx+1} material or service name is required"
            )

        processed_items.append({
            "material_id": item.material_id,
            "service_id": resolved_service_id,
            "service_category_id": resolved_svc_cat_id,
            "requirement_kind": req_kind,
            "material_name": mat_name,
            "subcategory_name": subcat_name,
            "quantity": item.quantity,
            "unit": item.unit.strip(),
            "duration_text": item.duration_text.strip() if item.duration_text else None,
            "capacity_or_workers": item.capacity_or_workers.strip() if item.capacity_or_workers else None,
            "target_price_paise": item.target_price_paise,
            "spec_notes": item.spec_notes.strip() if item.spec_notes else None,
            "brand_id": getattr(item, "brand_id", None),
            "product_id": getattr(item, "product_id", None),
            "product_variant_id": getattr(item, "product_variant_id", None),
            "orderable_variant_id": getattr(item, "orderable_variant_id", None),
            "selected_product_label": getattr(item, "selected_product_label", None),
            "selected_variant_label": getattr(item, "selected_variant_label", None),
        })

    has_service = any(p["service_id"] or p["requirement_kind"] in {"service", "equipment", "labour"} for p in processed_items)
    has_material = any(p["requirement_kind"] == "material" for p in processed_items)
    effective_req_type = (req.requirement_type or ("mixed" if (has_service and has_material) else ("service" if has_service else "material"))).strip().lower()

    # Builder identification snapshot (internal). Validate supplied edits, then
    # fall back to the authenticated account identity so a valid builder never
    # persists blank contact snapshot. This is per-requirement data only; it is
    # never written back to users/organizations.
    contact_name_snap = (req.contact_name or "").strip() or user.full_name
    contact_phone_snap = (req.contact_phone or "").strip() or (user.phone or "")
    if req.contact_name is not None and len(req.contact_name.strip()) > 255:
        raise HTTPException(status_code=400, detail="Builder name is too long (max 255 characters).")
    if (req.contact_phone or "").strip():
        phone_digits = "".join(ch for ch in req.contact_phone if ch.isdigit())
        if not (10 <= len(phone_digits) <= 15):
            raise HTTPException(status_code=400, detail="Enter a valid builder phone number.")

    # 4. Safe Sequential Requirement ID Generation under Concurrency
    max_attempts = 10
    new_req = None
    for attempt in range(max_attempts):
        try:
            with db.begin_nested():
                code = generate_requirement_code(db)
                new_req = Requirement(
                    org_id=user.org_id,
                    project_id=project.id,
                    requirement_code=code,
                    title=req.title.strip(),
                    requirement_type=effective_req_type,
                    source="portal",
                    status="submitted",
                    delivery_address=req.delivery_address.strip(),
                    delivery_date=req.delivery_date,
                    instructions=req.instructions.strip() if req.instructions else None,
                    contact_name=contact_name_snap,
                    contact_phone=contact_phone_snap,
                    created_by=user.id
                )
                db.add(new_req)
                db.flush()
            break
        except IntegrityError as exc:
            if not _is_unique_violation(exc, ("requirement_code", "ix_requirements_requirement_code")):
                db.rollback()
                raise
            if attempt == max_attempts - 1:
                db.rollback()
                raise HTTPException(
                    status_code=500,
                    detail="Failed to allocate unique requirement code after retries"
                )

    # 5. Insert Line Items
    for p_item in processed_items:
        rli = RequirementLineItem(
            requirement_id=new_req.id,
            material_id=p_item["material_id"],
            service_id=p_item["service_id"],
            service_category_id=p_item["service_category_id"],
            requirement_kind=p_item["requirement_kind"],
            material_name=p_item["material_name"],
            subcategory_name=p_item["subcategory_name"],
            quantity=p_item["quantity"],
            unit=p_item["unit"],
            duration_text=p_item["duration_text"],
            capacity_or_workers=p_item["capacity_or_workers"],
            target_price_paise=p_item["target_price_paise"],
            spec_notes=p_item["spec_notes"],
            brand_id=p_item.get("brand_id"),
            product_id=p_item.get("product_id"),
            product_variant_id=p_item.get("product_variant_id"),
            orderable_variant_id=p_item.get("orderable_variant_id"),
            selected_product_label=p_item.get("selected_product_label"),
            selected_variant_label=p_item.get("selected_variant_label"),
        )
        db.add(rli)

    db.commit()
    db.refresh(new_req)

    log_audit_event(
        db,
        "REQUIREMENT_CREATED",
        "requirement",
        new_req.id,
        user=user,
        details={
            "requirement_code": new_req.requirement_code,
            "items_count": len(processed_items),
            "project_id": project.id
        }
    )

    return {
        "status": "success",
        "id": new_req.id,
        "requirement_id": new_req.id,
        "requirement_code": new_req.requirement_code,
        "requirement_type": new_req.requirement_type,
        "title": new_req.title,
        "items_count": len(processed_items)
    }

@router.get("/requirements")
def list_requirements(
    project_id: Optional[str] = None,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    query = db.query(Requirement).filter(Requirement.org_id == user.org_id)
    if project_id:
        query = query.filter(Requirement.project_id == project_id)
    reqs = query.order_by(Requirement.created_at.desc()).all()
    
    results = []
    for r in reqs:
        items_count = db.query(RequirementLineItem).filter(RequirementLineItem.requirement_id == r.id).count()
        results.append({
            "id": r.id,
            "requirement_code": r.requirement_code or r.id,
            "project_id": r.project_id,
            "project_name": r.project.name if r.project else "Unassigned Project",
            "project_code": r.project.project_code if r.project else "",
            "title": r.title,
            "source": r.source,
            "status": r.status,
            "items_count": items_count,
            "delivery_address": r.delivery_address,
            "delivery_date": r.delivery_date.isoformat() if r.delivery_date else None,
            "contact_name": r.contact_name,
            "contact_phone": r.contact_phone,
            "created_at": r.created_at.isoformat()
        })
    return results

@router.get("/requirements/{requirement_id}")
def get_requirement_detail(requirement_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    if _is_vendor_user(user):
        raise HTTPException(status_code=403, detail="Access denied")
    r = db.query(Requirement).filter(Requirement.id == requirement_id, Requirement.org_id == user.org_id).first()
    if not r:
        # Check by requirement_code as well
        r = db.query(Requirement).filter(Requirement.requirement_code == requirement_id, Requirement.org_id == user.org_id).first()
    if not r:
        raise HTTPException(status_code=404, detail="Requirement not found or not accessible")

    items = db.query(RequirementLineItem).filter(RequirementLineItem.requirement_id == r.id).all()
    
    # Query active open RFQ mappings for these line items
    item_ids = [it.id for it in items]
    active_rfq_map = {}
    if item_ids:
        active_links = (
            db.query(RFQLineItem.requirement_line_item_id, RFQ.id, RFQ.rfq_number, RFQ.title)
            .join(RFQ, RFQLineItem.rfq_id == RFQ.id)
            .filter(
                RFQLineItem.requirement_line_item_id.in_(item_ids),
                RFQ.status == "open"
            )
            .all()
        )
        for rli_id, rfq_id, rfq_num, rfq_t in active_links:
            active_rfq_map[rli_id] = {
                "active_rfq_id": rfq_id,
                "active_rfq_number": rfq_num,
                "active_rfq_title": rfq_t
            }

    formatted_items = []
    for it in items:
        rfq_info = active_rfq_map.get(it.id, {})
        formatted_items.append({
            "id": it.id,
            "material_id": it.material_id,
            "service_id": it.service_id,
            "service_category_id": getattr(it, "service_category_id", None),
            "requirement_kind": getattr(it, "requirement_kind", "material"),
            "material_name": it.material_name,
            "subcategory_name": it.subcategory_name,
            "quantity": it.quantity,
            "unit": it.unit,
            "duration_text": getattr(it, "duration_text", None),
            "capacity_or_workers": getattr(it, "capacity_or_workers", None),
            "target_price_paise": it.target_price_paise,
            "spec_notes": it.spec_notes,
            "brand_id": getattr(it, "brand_id", None),
            "product_id": getattr(it, "product_id", None),
            "product_variant_id": getattr(it, "product_variant_id", None),
            "orderable_variant_id": getattr(it, "orderable_variant_id", None),
            "selected_product_label": getattr(it, "selected_product_label", None),
            "selected_variant_label": getattr(it, "selected_variant_label", None),
            "active_rfq_id": rfq_info.get("active_rfq_id"),
            "active_rfq_number": rfq_info.get("active_rfq_number"),
            "active_rfq_title": rfq_info.get("active_rfq_title"),
            "is_in_active_rfq": bool(rfq_info.get("active_rfq_id"))
        })

    return {
        "id": r.id,
        "requirement_code": r.requirement_code or r.id,
        "title": r.title,
        "requirement_type": getattr(r, "requirement_type", "material"),
        "source": r.source,
        "external_id": r.external_id,
        "status": r.status,
        "project_id": r.project_id,
        "project_name": r.project.name if r.project else "Unassigned Project",
        "project_code": r.project.project_code if r.project else "",
        "delivery_address": r.delivery_address,
        "delivery_date": r.delivery_date.isoformat() if r.delivery_date else None,
        "instructions": getattr(r, "instructions", None),
        "contact_name": r.contact_name,
        "contact_phone": r.contact_phone,
        "created_at": r.created_at.isoformat(),
        "items": formatted_items
    }

# --- RFQ & Supplier Matching Endpoints ---

@router.post("/requirements/{requirement_id}/match-vendors")
def match_vendors_for_requirement(
    requirement_id: str,
    req: MatchVendorsRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    """
    Match suppliers for selected line items in a purchase requirement.
    Uses multi-tier matching:
    1. Subcategory match (VendorCategoryMapping)
    2. Alias cross-reference (VendorAlias)
    3. Keyword candidate (Vendor.products_summary)
    Returns unique vendors ranked by match strength with badges, explanations and verification status.
    Phone numbers are included for vendor contact.
    """
    requirement = db.query(Requirement).filter(
        Requirement.id == requirement_id,
        Requirement.org_id == user.org_id
    ).first()
    if not requirement:
        # Check by requirement_code
        requirement = db.query(Requirement).filter(
            Requirement.requirement_code == requirement_id,
            Requirement.org_id == user.org_id
        ).first()
    if not requirement:
        raise HTTPException(status_code=404, detail="Requirement not found or access denied")

    if not req.line_item_ids:
        raise HTTPException(status_code=400, detail="At least one line item ID must be provided for matching")

    # Fetch line items
    line_items = db.query(RequirementLineItem).filter(
        RequirementLineItem.id.in_(req.line_item_ids),
        RequirementLineItem.requirement_id == requirement.id
    ).all()

    if len(line_items) != len(req.line_item_ids):
        found_ids = {it.id for it in line_items}
        missing = [lid for lid in req.line_item_ids if lid not in found_ids]
        raise HTTPException(status_code=400, detail=f"Line item(s) not found in requirement: {', '.join(missing)}")

    import re

    # Collect subcategories, materials, services and keywords from selected line items
    subcat_names = set()
    material_ids = set()
    service_ids = set()
    all_keywords = set()
    for item in line_items:
        if item.material_id:
            material_ids.add(item.material_id)
        if getattr(item, "service_id", None):
            service_ids.add(item.service_id)
        if item.subcategory_name and item.subcategory_name != "General":
            subcat_names.add(item.subcategory_name.strip())
        # Material name keywords
        kws = [
            w.lower() for w in re.findall(r'[a-zA-Z0-9]+', item.material_name or "")
            if len(w) >= 4 and w.lower() not in {"unit", "standard", "grade", "with", "from", "size", "type"}
        ]
        all_keywords.update(kws)

    matched_vendors = {} # vendor_id -> { vendor, match_types, match_explanations }

    def _add_match(vendor: Optional[Vendor], match_type: str, explanation: str):
        if not vendor or not vendor.is_active or not vendor.is_public_directory:
            return
        if vendor.id not in matched_vendors:
            matched_vendors[vendor.id] = {
                "vendor": vendor,
                "match_types": [match_type],
                "match_explanations": [explanation],
            }
        else:
            if match_type not in matched_vendors[vendor.id]["match_types"]:
                matched_vendors[vendor.id]["match_types"].append(match_type)
            if explanation not in matched_vendors[vendor.id]["match_explanations"]:
                matched_vendors[vendor.id]["match_explanations"].append(explanation)

    # Tier 0a: Direct material mapping match
    if material_ids:
        vmm_records = db.query(VendorMaterialMapping).filter(
            VendorMaterialMapping.material_id.in_(material_ids),
            VendorMaterialMapping.is_active == True,
            VendorMaterialMapping.mapping_status == "verified",
        ).all()
        for vmm in vmm_records:
            vendor = db.query(Vendor).filter(Vendor.id == vmm.vendor_id).first()
            _add_match(vendor, "material_match", f"Direct material mapping ({vmm.mapping_status})")

    # Tier 0b: Direct service mapping match
    if service_ids:
        vsm_records = db.query(VendorServiceMapping).filter(
            VendorServiceMapping.service_id.in_(service_ids),
            VendorServiceMapping.is_active == True,
            VendorServiceMapping.mapping_status != "rejected",
        ).all()
        for vsm in vsm_records:
            vendor = db.query(Vendor).filter(Vendor.id == vsm.vendor_id).first()
            _add_match(vendor, "service_match", f"Service mapping ({vsm.mapping_status})")

    # Tier 1: Subcategory match
    if subcat_names:
        vcm_records = db.query(VendorCategoryMapping).filter(
            VendorCategoryMapping.subcategory_name.in_(subcat_names)
        ).all()
        for vcm in vcm_records:
            vendor = db.query(Vendor).filter(Vendor.id == vcm.vendor_id).first()
            _add_match(vendor, "subcategory_match", f"Matches catalogue subcategory '{vcm.subcategory_name}'")

    # Tier 2: Alias match
    if subcat_names:
        alias_conditions = []
        for sname in subcat_names:
            alias_conditions.append(VendorAlias.subcategory_name.ilike(f"%{sname}%"))
            alias_conditions.append(VendorAlias.alias_target.ilike(f"%{sname}%"))
        if alias_conditions:
            alias_matches = db.query(VendorAlias).filter(or_(*alias_conditions)).all()
            for al in alias_matches:
                vendor = db.query(Vendor).filter(Vendor.id == al.vendor_id).first()
                _add_match(vendor, "alias_match", f"Cross-referenced via alias '{al.alias_target}'")

    # Tier 3: Keyword candidate match
    if all_keywords:
        kw_list = list(all_keywords)[:5]
        summary_conditions = [Vendor.products_summary.ilike(f"%{kw}%") for kw in kw_list]
        keyword_vendors = db.query(Vendor).filter(
            Vendor.is_active == True,
            Vendor.is_public_directory == True,
            or_(*summary_conditions),
        ).all()
        for vendor in keyword_vendors:
            matched_kws = [kw for kw in kw_list if vendor.products_summary and kw in vendor.products_summary.lower()]
            if matched_kws:
                _add_match(vendor, "keyword_candidate", f"Products summary mentions: {', '.join(matched_kws)}")

    # Rank vendors: material/service_match (12) > subcategory_match (10) > alias_match (5) > keyword_candidate (2)
    def rank_vendor(item):
        score = 0
        if "material_match" in item["match_types"] or "service_match" in item["match_types"]:
            score += 12
        if "subcategory_match" in item["match_types"]:
            score += 10
        if "alias_match" in item["match_types"]:
            score += 5
        if "keyword_candidate" in item["match_types"]:
            score += 2
        if item["vendor"].is_verified:
            score += 1
        return -score

    sorted_vendors = sorted(matched_vendors.values(), key=rank_vendor)

    results = []
    for item in sorted_vendors:
        v = item["vendor"]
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
            "match_type": item["match_types"][0],
            "match_types": item["match_types"],
            "match_explanation": "; ".join(item["match_explanations"]),
            "phone_masked": v.phone or "",
            "phone": v.phone or ""
        })

    return {
        "requirement_id": requirement.id,
        "line_item_ids": req.line_item_ids,
        "matched_count": len(results),
        "vendors": results
    }

@router.post("/rfqs")
def create_rfq(
    req: CreateRFQRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db)
):
    # 1. Validate Requirement Ownership
    requirement = db.query(Requirement).filter(
        Requirement.id == req.requirement_id,
        Requirement.org_id == user.org_id
    ).first()
    if not requirement:
        # Check by requirement_code
        requirement = db.query(Requirement).filter(
            Requirement.requirement_code == req.requirement_id,
            Requirement.org_id == user.org_id
        ).first()
    if not requirement:
        raise HTTPException(status_code=404, detail="Requirement not found or access denied")

    # 2. Validate Selected Line Items
    if req.line_item_ids is not None:
        if len(req.line_item_ids) == 0:
            raise HTTPException(status_code=400, detail="At least one line item must be selected to create an RFQ")
        line_items = db.query(RequirementLineItem).filter(
            RequirementLineItem.id.in_(req.line_item_ids),
            RequirementLineItem.requirement_id == requirement.id
        ).all()
        if len(line_items) != len(req.line_item_ids):
            found_ids = {it.id for it in line_items}
            missing = [lid for lid in req.line_item_ids if lid not in found_ids]
            raise HTTPException(status_code=400, detail=f"Line item(s) not found in requirement: {', '.join(missing)}")
    else:
        # Backward compatibility: if line_item_ids not specified, include all items from the requirement
        line_items = db.query(RequirementLineItem).filter(
            RequirementLineItem.requirement_id == requirement.id
        ).all()
        if not line_items:
            raise HTTPException(status_code=400, detail="Requirement contains no line items to create an RFQ")

    target_item_ids = [it.id for it in line_items]

    # 3. Concurrency Lock & Duplicate Prevention:
    # Acquire process-level lock to prevent concurrent requests in the same process from racing.
    # On PostgreSQL (e.g. Neon), take exclusive row-level locks on the selected requirement line items
    # to serialize concurrent RFQ creation requests attempting to claim the same items across distributed workers.
    with _rfq_line_item_lock:
        if db.bind and db.bind.dialect.name == "postgresql":
            db.query(RequirementLineItem).filter(
                RequirementLineItem.id.in_(target_item_ids)
            ).with_for_update().all()

        existing_open_links = (
            db.query(RFQLineItem.requirement_line_item_id, RFQ.rfq_number)
            .join(RFQ, RFQLineItem.rfq_id == RFQ.id)
            .filter(
                RFQLineItem.requirement_line_item_id.in_(target_item_ids),
                RFQ.status == "open"
            )
            .all()
        )

        if existing_open_links:
            conflict_details = [
                f"Item ID {rli_id} is already part of active {rfq_num}"
                for rli_id, rfq_num in existing_open_links
            ]
            raise HTTPException(
                status_code=400,
                detail=f"Cannot create RFQ: One or more selected materials already have an active open RFQ: {'; '.join(conflict_details)}"
            )

        # 4. Generate Unique Sequential RFQ Reference under Concurrency
        max_attempts = 10
        new_rfq = None
        rfq_title = req.title.strip() if req.title and req.title.strip() else f"RFQ for {line_items[0].material_name} (+{len(line_items)-1} items)" if len(line_items) > 1 else f"RFQ for {line_items[0].material_name}"
        deliv_addr = req.delivery_address.strip() if req.delivery_address and req.delivery_address.strip() else requirement.delivery_address

        for attempt in range(max_attempts):
            try:
                # Savepoint isolates rfq_number collision retries so the outer transaction
                # and its RequirementLineItem FOR UPDATE row locks stay intact.
                with db.begin_nested():
                    rfq_number = generate_rfq_number(db)
                    elig_mode = "all_eligible" if (req.eligibility_mode or "").strip().lower() == "all_eligible" else "invite_only"
                    elig_loc = req.eligibility_location.strip() if req.eligibility_location and req.eligibility_location.strip() else None
                    new_rfq = RFQ(
                        org_id=user.org_id,
                        requirement_id=requirement.id,
                        rfq_number=rfq_number,
                        title=rfq_title,
                        status="open",
                        submission_deadline=req.submission_deadline,
                        delivery_address=deliv_addr,
                        instructions=req.instructions.strip() if req.instructions else None,
                        eligibility_mode=elig_mode,
                        eligibility_location=elig_loc,
                    )
                    db.add(new_rfq)
                    db.flush()
                break
            except IntegrityError as exc:
                if not _is_unique_violation(exc, ("rfq_number", "ix_rfqs_rfq_number")):
                    db.rollback()
                    raise
                if attempt == max_attempts - 1:
                    db.rollback()
                    raise HTTPException(
                        status_code=500,
                        detail="Failed to allocate unique RFQ number after retries"
                    )

        # 5. Link RFQLineItems and establish atomic claims
        for it in line_items:
            rfq_li = RFQLineItem(
                rfq_id=new_rfq.id,
                requirement_line_item_id=it.id
            )
            db.add(rfq_li)
            claim = ActiveRFQLineItemClaim(
                requirement_line_item_id=it.id,
                rfq_id=new_rfq.id
            )
            db.add(claim)

        # 6. Link Vendor Invitations (Explicitly selected by builder)
        invited_vendor_ids = set(req.vendor_ids or [])
        for vid in invited_vendor_ids:
            # Verify vendor exists
            v_check = db.query(Vendor).filter(Vendor.id == vid).first()
            if v_check:
                inv = RFQVendorInvitation(
                    rfq_id=new_rfq.id,
                    vendor_id=vid,
                    status="invited"
                )
                db.add(inv)

        requirement.status = "rfq_created"
        try:
            db.commit()
            db.refresh(new_rfq)
        except IntegrityError as exc:
            db.rollback()
            if _is_unique_violation(
                exc,
                ("active_rfq_line_item_claims", "requirement_line_item_id"),
            ):
                raise HTTPException(
                    status_code=400,
                    detail="Cannot create RFQ: One or more selected materials already have an active open RFQ"
                )
            raise

    log_audit_event(
        db,
        "RFQ_CREATED",
        "rfq",
        new_rfq.id,
        user=user,
        details={
            "rfq_number": new_rfq.rfq_number,
            "line_items_count": len(line_items),
            "invited_vendors_count": len(invited_vendor_ids),
            "requirement_id": requirement.id
        }
    )

    # Portal-created RFQs must notify builder integrations exactly like inbound
    # requirement ingestion does. Emission happens after the RFQ commit and is
    # best-effort so a downstream webhook failure never rolls back procurement.
    emit_integration_event_best_effort(
        db,
        org_id=user.org_id,
        event_type="rfq.created",
        entity_type="rfq",
        entity_id=new_rfq.id,
        rfq=new_rfq,
        req_obj=requirement,
    )

    return {
        "status": "success",
        "rfq_id": new_rfq.id,
        "rfq_number": new_rfq.rfq_number,
        "title": new_rfq.title,
        "line_items_count": len(line_items),
        "invited_vendors_count": len(invited_vendor_ids),
        "submission_deadline": new_rfq.submission_deadline.isoformat() if new_rfq.submission_deadline else None
    }

def _normalize_loc_token(val: Optional[str]) -> str:
    return (val or "").strip().lower()


def _vendor_matches_rfq_location(
    vendor: Vendor,
    target_location: Optional[str],
    extra_locations: Optional[List[str]] = None,
) -> bool:
    loc = _normalize_loc_token(target_location)
    if not loc:
        return True
    haystacks = [
        _normalize_loc_token(vendor.town),
        _normalize_loc_token(vendor.district),
        _normalize_loc_token(vendor.address),
    ]
    for item in extra_locations or []:
        if isinstance(item, str) and item.strip():
            haystacks.append(_normalize_loc_token(item))
    return any(loc in h for h in haystacks if h)


def _get_rfq_catalogue_targets(db: Session, rfq_id: str) -> tuple[List[str], List[str]]:
    rows = (
        db.query(RequirementLineItem.material_id, RequirementLineItem.service_id)
        .join(RFQLineItem, RFQLineItem.requirement_line_item_id == RequirementLineItem.id)
        .filter(RFQLineItem.rfq_id == rfq_id)
        .all()
    )
    mat_ids = list(dict.fromkeys([m for m, _ in rows if m]))
    svc_ids = list(dict.fromkeys([s for _, s in rows if s]))
    return mat_ids, svc_ids


def _parse_json_str_list(val) -> List[str]:
    if isinstance(val, list):
        return [str(x) for x in val if x]
    if isinstance(val, str) and val.strip():
        try:
            parsed = json.loads(val)
            if isinstance(parsed, list):
                return [str(x) for x in parsed if x]
        except Exception:
            return [x.strip() for x in val.split(",") if x.strip()]
    return []


def _check_vendor_eligibility_for_rfq(db: Session, rfq: RFQ, vendor: Optional[Vendor]) -> tuple[bool, str]:
    if not vendor or not vendor.is_active:
        return False, "Vendor profile is inactive."
    if not vendor.is_verified:
        return False, "Your vendor account must be verified before quoting on eligible RFQs."

    mat_ids, svc_ids = _get_rfq_catalogue_targets(db, rfq.id)
    if not mat_ids and not svc_ids:
        return False, "This RFQ contains custom items with no catalogue material/service match; explicit invitation is required."

    matched_sources: List[str] = []
    extra_locs: List[str] = []

    if mat_ids:
        vmm_rows = (
            db.query(VendorMaterialMapping)
            .filter(
                VendorMaterialMapping.vendor_id == vendor.id,
                VendorMaterialMapping.material_id.in_(mat_ids),
                VendorMaterialMapping.is_active == True,
                VendorMaterialMapping.mapping_status == "verified",
            )
            .all()
        )
        if vmm_rows:
            matched_sources.append("verified_material_mapping")

        vpl_rows = (
            db.query(VendorProductListing)
            .filter(
                VendorProductListing.vendor_id == vendor.id,
                VendorProductListing.material_id.in_(mat_ids),
                VendorProductListing.is_active == True,
                VendorProductListing.listing_status == "approved",
            )
            .all()
        )
        if vpl_rows:
            matched_sources.append("approved_product_listing")
            for pl in vpl_rows:
                extra_locs.extend(_parse_json_str_list(pl.delivery_locations))

    if svc_ids:
        vsm_rows = (
            db.query(VendorServiceMapping)
            .filter(
                VendorServiceMapping.vendor_id == vendor.id,
                VendorServiceMapping.service_id.in_(svc_ids),
                VendorServiceMapping.is_active == True,
                VendorServiceMapping.mapping_status == "verified",
            )
            .all()
        )
        if vsm_rows:
            matched_sources.append("verified_service_mapping")
            for sm in vsm_rows:
                if sm.service_area:
                    extra_locs.append(sm.service_area)

    if not matched_sources:
        return (
            False,
            "Your vendor organisation has no approved product listing or verified material/service mapping matching this RFQ.",
        )

    elig_loc = getattr(rfq, "eligibility_location", None)
    if elig_loc and not _vendor_matches_rfq_location(vendor, elig_loc, extra_locs):
        return (
            False,
            f"Your location/service coverage does not match this RFQ's location requirement ({elig_loc}).",
        )

    return True, ",".join(matched_sources)


def _find_all_eligible_vendors_for_rfq(db: Session, rfq: RFQ) -> List[dict]:
    mat_ids, svc_ids = _get_rfq_catalogue_targets(db, rfq.id)
    if not mat_ids and not svc_ids:
        return []

    candidate_ids = set()
    if mat_ids:
        for (vid,) in (
            db.query(VendorMaterialMapping.vendor_id)
            .filter(
                VendorMaterialMapping.material_id.in_(mat_ids),
                VendorMaterialMapping.is_active == True,
                VendorMaterialMapping.mapping_status == "verified",
            )
            .all()
        ):
            candidate_ids.add(vid)
        for (vid,) in (
            db.query(VendorProductListing.vendor_id)
            .filter(
                VendorProductListing.material_id.in_(mat_ids),
                VendorProductListing.is_active == True,
                VendorProductListing.listing_status == "approved",
            )
            .all()
        ):
            candidate_ids.add(vid)
    if svc_ids:
        for (vid,) in (
            db.query(VendorServiceMapping.vendor_id)
            .filter(
                VendorServiceMapping.service_id.in_(svc_ids),
                VendorServiceMapping.is_active == True,
                VendorServiceMapping.mapping_status == "verified",
            )
            .all()
        ):
            candidate_ids.add(vid)

    if not candidate_ids:
        return []

    vendors = (
        db.query(Vendor)
        .filter(Vendor.id.in_(list(candidate_ids)), Vendor.is_active == True, Vendor.is_verified == True)
        .order_by(Vendor.name.asc())
        .all()
    )
    results: List[dict] = []
    for v in vendors:
        ok, source = _check_vendor_eligibility_for_rfq(db, rfq, v)
        if ok:
            results.append({
                "vendor_id": v.id,
                "name": v.name,
                "town": v.town,
                "district": v.district,
                "is_verified": bool(v.is_verified),
                "match_source": source,
            })
    return results


def _ensure_vendor_invitation_exists(
    db: Session,
    rfq_id: str,
    vendor_id: str,
    initial_status: str = "viewed",
) -> RFQVendorInvitation:
    existing = (
        db.query(RFQVendorInvitation)
        .filter(RFQVendorInvitation.rfq_id == rfq_id, RFQVendorInvitation.vendor_id == vendor_id)
        .first()
    )
    if existing:
        return existing
    now = datetime.now(timezone.utc)
    try:
        with db.begin_nested():
            inv = RFQVendorInvitation(
                rfq_id=rfq_id,
                vendor_id=vendor_id,
                status=initial_status,
                first_opened_at=now if initial_status in {"viewed", "quoted"} else None,
            )
            db.add(inv)
            db.flush()
            return inv
    except IntegrityError:
        existing = (
            db.query(RFQVendorInvitation)
            .filter(RFQVendorInvitation.rfq_id == rfq_id, RFQVendorInvitation.vendor_id == vendor_id)
            .first()
        )
        if existing:
            return existing
        raise


@router.get("/rfqs")
def list_rfqs(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    vendor_caller = _is_vendor_user(user)
    vnd = None
    invited_id_set = set()
    if vendor_caller:
        vnd = _resolve_vendor_for_user(db, user)
        if not vnd or not vnd.is_active or not vnd.is_verified:
            return []
        invs = (
            db.query(RFQVendorInvitation)
            .filter(RFQVendorInvitation.vendor_id == vnd.id)
            .all()
        )
        declined_ids = {inv.rfq_id for inv in invs if inv.status == "declined"}
        invited_id_set = {inv.rfq_id for inv in invs if inv.status != "declined"}

        invited_rfqs = (
            db.query(RFQ)
            .filter(
                RFQ.id.in_(list(invited_id_set)),
                RFQ.status.in_(list(_OPEN_RFQ_STATUSES)),
            )
            .order_by(RFQ.created_at.desc())
            .all()
            if invited_id_set
            else []
        )
        broadcast_candidates = (
            db.query(RFQ)
            .filter(
                RFQ.eligibility_mode == "all_eligible",
                RFQ.status.in_(list(_OPEN_RFQ_STATUSES)),
            )
            .order_by(RFQ.created_at.desc())
            .all()
        )
        seen_ids = {r.id for r in invited_rfqs}
        rfqs = list(invited_rfqs)
        for cand in broadcast_candidates:
            if cand.id in seen_ids or cand.id in declined_ids:
                continue
            ok, _ = _check_vendor_eligibility_for_rfq(db, cand, vnd)
            if ok:
                rfqs.append(cand)
                seen_ids.add(cand.id)
        rfqs.sort(key=lambda r: r.created_at, reverse=True)
    elif user.role in ["platform_admin", "admin"]:
        rfqs = db.query(RFQ).order_by(RFQ.created_at.desc()).all()
    else:
        rfqs = db.query(RFQ).filter(RFQ.org_id == user.org_id).order_by(RFQ.created_at.desc()).all()
    results = []
    for rfq in rfqs:
        if vendor_caller and vnd:
            invites_count = 1
            quotes_count = db.query(Quote).filter(Quote.rfq_id == rfq.id, Quote.vendor_id == vnd.id).count()
        else:
            invites_count = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq.id).count()
            quotes_count = db.query(Quote).filter(Quote.rfq_id == rfq.id).count()
        line_items_count = db.query(RFQLineItem).filter(RFQLineItem.rfq_id == rfq.id).count()
        results.append({
            "id": rfq.id,
            "rfq_number": rfq.rfq_number,
            "title": rfq.title or f"RFQ {rfq.rfq_number}",
            "requirement_id": rfq.requirement_id,
            "requirement_code": rfq.requirement.requirement_code if rfq.requirement else None,
            "project_name": rfq.requirement.project.name if rfq.requirement and rfq.requirement.project else None,
            "status": rfq.status,
            "eligibility_mode": getattr(rfq, "eligibility_mode", "invite_only") or "invite_only",
            "eligibility_location": getattr(rfq, "eligibility_location", None),
            "access_type": (
                "invited" if (vendor_caller and rfq.id in invited_id_set)
                else ("all_eligible" if vendor_caller else "owner")
            ),
            "line_items_count": line_items_count,
            "invites_count": invites_count,
            "quotes_count": quotes_count,
            "submission_deadline": rfq.submission_deadline.isoformat() if rfq.submission_deadline else None,
            "delivery_address": rfq.delivery_address,
            "created_at": rfq.created_at.isoformat()
        })
    return results


@router.get("/rfqs/{rfq_id}/eligible-vendors")
def get_rfq_eligible_vendors(
    rfq_id: str,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    q = db.query(RFQ).filter(or_(RFQ.id == rfq_id, RFQ.rfq_number == rfq_id))
    if user.role not in ["platform_admin", "admin"]:
        q = q.filter(RFQ.org_id == user.org_id)
    rfq = q.first()
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found or access denied")

    eligible = _find_all_eligible_vendors_for_rfq(db, rfq)
    return {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "eligibility_mode": getattr(rfq, "eligibility_mode", "invite_only") or "invite_only",
        "eligibility_location": getattr(rfq, "eligibility_location", None),
        "eligible_count": len(eligible),
        "eligible_vendors": eligible,
    }

@router.get("/rfqs/{rfq_id}")
def get_rfq_detail(
    rfq_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    vendor_caller = _is_vendor_user(user)
    query = db.query(RFQ).filter(RFQ.id == rfq_id)
    if not vendor_caller and user.role not in ["platform_admin", "admin"]:
        query = query.filter(RFQ.org_id == user.org_id)

    rfq = query.first()
    if not rfq:
        query_by_num = db.query(RFQ).filter(RFQ.rfq_number == rfq_id)
        if not vendor_caller and user.role not in ["platform_admin", "admin"]:
            query_by_num = query_by_num.filter(RFQ.org_id == user.org_id)
        rfq = query_by_num.first()

    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found or access denied")

    rfq_items = db.query(RFQLineItem).filter(RFQLineItem.rfq_id == rfq.id).all()
    if vendor_caller:
        vnd = _resolve_vendor_for_user(db, user)
        if not vnd or not vnd.is_active or not vnd.is_verified:
            raise HTTPException(status_code=403, detail="A verified vendor account is required to access RFQ details.")
        inv_check = (
            db.query(RFQVendorInvitation)
            .filter(RFQVendorInvitation.rfq_id == rfq.id, RFQVendorInvitation.vendor_id == vnd.id)
            .first()
        )
        if inv_check and inv_check.status == "declined":
            raise HTTPException(status_code=403, detail="Access denied: invitation was declined.")
        if not inv_check:
            if (getattr(rfq, "eligibility_mode", "invite_only") or "invite_only") != "all_eligible" or (rfq.status or "").strip().lower() not in _OPEN_RFQ_STATUSES:
                raise HTTPException(status_code=403, detail="Access denied: your vendor organisation is not invited to this RFQ.")
            ok_elig, reason_elig = _check_vendor_eligibility_for_rfq(db, rfq, vnd)
            if not ok_elig:
                raise HTTPException(status_code=403, detail=reason_elig)
        invited_vendors = _serialize_rfq_invitations(db, rfq.id, vendor_id_filter=vnd.id)
        quotes_count = db.query(Quote).filter(Quote.rfq_id == rfq.id, Quote.vendor_id == vnd.id).count()
    else:
        invited_vendors = _serialize_rfq_invitations(db, rfq.id)
        quotes_count = db.query(Quote).filter(Quote.rfq_id == rfq.id).count()

    items_data = []
    for ri in rfq_items:
        rli = ri.requirement_line_item
        if rli:
            items_data.append({
                "rfq_line_item_id": ri.id,
                "requirement_line_item_id": rli.id,
                "material_id": rli.material_id,
                "service_id": rli.service_id,
                "service_category_id": getattr(rli, "service_category_id", None),
                "requirement_kind": getattr(rli, "requirement_kind", "material"),
                "material_name": rli.material_name,
                "subcategory_name": rli.subcategory_name,
                "quantity": rli.quantity,
                "unit": rli.unit,
                "duration_text": getattr(rli, "duration_text", None),
                "capacity_or_workers": getattr(rli, "capacity_or_workers", None),
                "target_price_paise": rli.target_price_paise,
                "spec_notes": rli.spec_notes,
                "brand_id": getattr(rli, "brand_id", None),
                "product_id": getattr(rli, "product_id", None),
                "product_variant_id": getattr(rli, "product_variant_id", None),
                "orderable_variant_id": getattr(rli, "orderable_variant_id", None),
                "selected_product_label": getattr(rli, "selected_product_label", None),
                "selected_variant_label": getattr(rli, "selected_variant_label", None),
            })

    return {
        "id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "revision": getattr(rfq, "revision", 1) or 1,
        "title": rfq.title or f"RFQ {rfq.rfq_number}",
        "status": rfq.status,
        "eligibility_mode": getattr(rfq, "eligibility_mode", "invite_only"),
        "eligibility_location": getattr(rfq, "eligibility_location", None),
        "requirement_id": rfq.requirement_id,
        "requirement_code": rfq.requirement.requirement_code if rfq.requirement else None,
        "project_name": rfq.requirement.project.name if rfq.requirement and rfq.requirement.project else None,
        "project_code": rfq.requirement.project.project_code if rfq.requirement and rfq.requirement.project else None,
        "submission_deadline": rfq.submission_deadline.isoformat() if rfq.submission_deadline else None,
        "delivery_address": rfq.delivery_address or (rfq.requirement.delivery_address if rfq.requirement else None),
        "instructions": rfq.instructions,
        "created_at": rfq.created_at.isoformat(),
        "line_items": items_data,
        "items": items_data,
        "invited_vendors": invited_vendors,
        "quotes_count": quotes_count
    }

@router.post("/rfqs/{rfq_id}/close")
def close_rfq(
    rfq_id: str,
    user: User = Depends(require_roles("buyer", "admin")),
    db: Session = Depends(get_db)
):
    """
    Close an RFQ and release all its active line item claims atomically,
    allowing the requirement line items to be re-quoted in a new RFQ.
    Acquires locks in canonical order (RFQ -> Requirement) and rejects closing awarded RFQs.
    """
    rfq_lookup = db.query(RFQ.id).filter(or_(RFQ.id == rfq_id, RFQ.rfq_number == rfq_id)).first()
    if not rfq_lookup:
        raise HTTPException(status_code=404, detail="RFQ not found")
    target_rfq_id = rfq_lookup[0]

    with _quote_submit_lock:
        try:
            rfq = _lock_rfq(db, target_rfq_id)
            if not rfq:
                db.rollback()
                raise HTTPException(status_code=404, detail="RFQ not found")
            if user.role not in {"platform_admin", "admin"} and rfq.org_id != user.org_id:
                db.rollback()
                raise HTTPException(status_code=403, detail="Access denied")

            _lock_requirement(db, rfq.requirement_id)

            current_status = (rfq.status or "").strip().lower()
            if current_status == "awarded":
                db.rollback()
                raise HTTPException(status_code=400, detail="Cannot close an RFQ that has already been awarded.")
            if current_status == "cancelled":
                db.rollback()
                raise HTTPException(status_code=400, detail="Cannot close a cancelled RFQ.")

            updated_rows = (
                db.query(RFQ)
                .filter(
                    RFQ.id == rfq.id,
                    func.lower(RFQ.status).notin_(["awarded", "cancelled"]),
                )
                .update(
                    {"status": "closed", "updated_at": datetime.now(timezone.utc)},
                    synchronize_session=False,
                )
            )
            if updated_rows != 1:
                db.rollback()
                raise HTTPException(status_code=400, detail="RFQ state changed concurrently and could not be closed.")

            released_count = db.query(ActiveRFQLineItemClaim).filter(
                ActiveRFQLineItemClaim.rfq_id == rfq.id
            ).delete(synchronize_session=False)
            rfq_number = rfq.rfq_number
            rfq_org_id = rfq.org_id
            db.commit()
        except HTTPException:
            raise
        except Exception:
            db.rollback()
            raise

    log_audit_event(
        db,
        "RFQ_CLOSED",
        "rfq",
        target_rfq_id,
        user=user,
        details={"rfq_number": rfq_number, "released_claims": released_count}
    )

    committed_rfq = db.query(RFQ).filter(RFQ.id == target_rfq_id).first()
    committed_req = (
        db.query(Requirement).filter(Requirement.id == committed_rfq.requirement_id).first()
        if committed_rfq
        else None
    )
    emit_integration_event_best_effort(
        db,
        org_id=rfq_org_id,
        event_type="rfq.completed",
        entity_type="rfq",
        entity_id=target_rfq_id,
        rfq=committed_rfq,
        req_obj=committed_req,
    )

    # Comparison readiness is either delayed by the configured notification
    # window (scheduled job) or emitted immediately when no delay is configured.
    # This keeps the contract honest: we never label an immediate event delayed.
    scheduled_jobs = schedule_comparison_window_if_configured(
        db, org_id=rfq_org_id, rfq=committed_rfq, start_now=True
    )
    if not scheduled_jobs:
        emit_integration_event_best_effort(
            db,
            org_id=rfq_org_id,
            event_type="rfq.comparison_ready",
            entity_type="rfq",
            entity_id=target_rfq_id,
            rfq=committed_rfq,
            req_obj=committed_req,
        )

    return {
        "status": "success",
        "message": f"RFQ {rfq_number} closed successfully",
        "released_claims_count": released_count,
        "comparison_notification": "scheduled" if scheduled_jobs else "immediate",
        "scheduled_jobs": scheduled_jobs,
    }

# --- Quotes & Deterministic Comparison Matrix ---

def _is_vendor_user(user: Optional[User]) -> bool:
    if not user:
        return False
    org_type = getattr(user.organization, "org_type", None) if getattr(user, "organization", None) else None
    return user.role in {"vendor", "vendor_admin"} or org_type == "vendor"


def _resolve_vendor_for_user(db: Session, user: User) -> Optional[Vendor]:
    if not getattr(user, "org_id", None):
        return None
    vendor = (
        db.query(Vendor)
        .filter(Vendor.org_id == user.org_id)
        .order_by(Vendor.created_at.asc())
        .first()
    )
    return vendor


def _serialize_rfq_invitations(db: Session, rfq_id: str, vendor_id_filter: Optional[str] = None) -> List[dict]:
    from urllib.parse import quote as url_quote

    query = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq_id)
    if vendor_id_filter:
        query = query.filter(RFQVendorInvitation.vendor_id == vendor_id_filter)
    invitations = query.order_by(RFQVendorInvitation.updated_at.desc()).all()
    results = []
    for inv in invitations:
        v = inv.vendor
        if not v:
            continue
        tok = create_vendor_invite_token(rfq_id, v.id)
        results.append({
            "invitation_id": inv.id,
            "vendor_id": v.id,
            "vendor_name": v.name,
            "town": v.town,
            "phone": v.phone,
            "is_verified": bool(v.is_verified),
            "status": inv.status,
            "invited_at": inv.created_at.isoformat() if inv.created_at else None,
            "first_opened_at": inv.first_opened_at.isoformat() if getattr(inv, "first_opened_at", None) else None,
            "first_responded_at": inv.first_responded_at.isoformat() if getattr(inv, "first_responded_at", None) else None,
            "updated_at": inv.updated_at.isoformat() if inv.updated_at else None,
            "signed_path": f"/quote/{rfq_id}?t={url_quote(tok, safe='')}",
            "revoked_at": inv.revoked_at.isoformat() if getattr(inv, "revoked_at", None) else None,
            "token_expires_at": inv.token_expires_at.isoformat() if getattr(inv, "token_expires_at", None) else None,
            "notify_status": getattr(inv, "notify_status", None),
            "notify_attempts": int(getattr(inv, "notify_attempts", 0) or 0),
            "notified_at": inv.notified_at.isoformat() if getattr(inv, "notified_at", None) else None,
            "notify_error": getattr(inv, "notify_error", None),
            "notify_message_id": getattr(inv, "notify_message_id", None),
        })
    return results


def _record_invitation_opened(db: Session, rfq_id: str, vendor_id: str) -> RFQVendorInvitation:
    now = datetime.now(timezone.utc)
    inv = (
        db.query(RFQVendorInvitation)
        .filter(RFQVendorInvitation.rfq_id == rfq_id, RFQVendorInvitation.vendor_id == vendor_id)
        .first()
    )
    if not inv:
        inv = RFQVendorInvitation(
            rfq_id=rfq_id,
            vendor_id=vendor_id,
            status="viewed",
            first_opened_at=now,
        )
        db.add(inv)
    else:
        if inv.status == "invited":
            inv.status = "viewed"
        if inv.first_opened_at is None:
            inv.first_opened_at = now
        inv.updated_at = now
    db.flush()
    return inv


def _record_invitation_quoted(
    db: Session,
    rfq_id: str,
    vendor_id: str,
    locked_inv: Optional[RFQVendorInvitation] = None,
) -> RFQVendorInvitation:
    now = datetime.now(timezone.utc)
    inv = locked_inv or _lock_invitation(db, rfq_id, vendor_id)
    if not inv:
        inv = RFQVendorInvitation(
            rfq_id=rfq_id,
            vendor_id=vendor_id,
            status="quoted",
            first_opened_at=now,
            first_responded_at=now,
        )
        db.add(inv)
    else:
        inv.status = "quoted"
        if inv.first_opened_at is None:
            inv.first_opened_at = now
        if inv.first_responded_at is None:
            inv.first_responded_at = now
        inv.updated_at = now
    db.flush()
    return inv


INVITE_TEMPLATE_NAME = "vendor_rfq_invite"
INVITE_LINK_TTL_DAYS = 30


def _invitation_quote_link(rfq: RFQ, vendor: Vendor) -> tuple[str, str]:
    from urllib.parse import quote as _url_quote

    tok = create_vendor_invite_token(rfq.id, vendor.id)
    path = f"/quote/{rfq.id}?t={_url_quote(tok, safe='')}"
    base = (_public_base_url() or "").rstrip("/")
    return path, f"{base}{path}"


def _dispatch_invitation_notification(
    db: Session,
    *,
    rfq: RFQ,
    inv: RFQVendorInvitation,
    vendor: Vendor,
    builder_name: str,
    rfq_title: str,
    quote_link: str,
) -> dict:
    """Send the existing RFQ invite template for one invitation.

    Never raises to the caller: consent/provider failures are recorded on the
    invitation so distribution still succeeds and the notification can be retried.
    Provider acceptance (mock_sent/sent/queued) is recorded as queued/sent — never
    as handset ``delivered``; that only arrives via a provider delivery receipt.
    """
    inv.notify_attempts = int(inv.notify_attempts or 0) + 1
    inv.notified_at = datetime.now(timezone.utc)

    recipient = (getattr(vendor, "phone", "") or "").strip()
    placeholder_phone = (
        not recipient
        or recipient.lower() == "external"
        or recipient.lower().startswith("external")
    )
    if placeholder_phone:
        inv.notify_status = "skipped"
        inv.notify_error = "No direct supplier phone/consent; link delivered via builder integration."
        return {"channel": "builder_link", "status": "skipped", "error": inv.notify_error}

    params = {
        "vendor_name": vendor.name or "Supplier",
        "builder_name": builder_name,
        "rfq_title": rfq_title or rfq.rfq_number,
        "quote_link": quote_link,
    }
    try:
        result = send_template_message(
            db,
            template_name=INVITE_TEMPLATE_NAME,
            recipient=recipient,
            parameters=params,
            vendor_id=vendor.id,
            require_consent=True,
            purpose="rfq_invitation",
        )
    except Exception as exc:
        inv.notify_status = "failed"
        inv.notify_error = str(exc)[:500]
        return {"channel": "whatsapp", "status": "failed", "error": inv.notify_error}

    status = (result.get("status") or "").lower()
    inv.notify_message_id = result.get("message_id")
    if result.get("error"):
        inv.notify_error = str(result["error"])[:500]

    if status == "failed" or result.get("error"):
        inv.notify_status = "failed"
    elif status in {"delivered", "read"}:
        inv.notify_status = "delivered"
    elif status == "queued":
        inv.notify_status = "queued"
    else:
        # mock_sent / sent / accepted: accepted by the provider, not yet delivered.
        inv.notify_status = "sent"
    return {
        "channel": "whatsapp",
        "status": inv.notify_status,
        "provider": result.get("provider"),
        "error": inv.notify_error,
    }


@router.post("/rfqs/{rfq_id}/invite-links")
def invite_vendors_for_rfq(
    rfq_id: str,
    req: InviteVendorsRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    rfq = db.query(RFQ).filter(or_(RFQ.id == rfq_id, RFQ.rfq_number == rfq_id)).first()
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")
    if user.role not in {"platform_admin", "admin"} and rfq.org_id != user.org_id:
        raise HTTPException(status_code=403, detail="Access denied to invite vendors for this RFQ")

    org = db.query(Organization).filter(Organization.id == rfq.org_id).first()
    builder_name = org.name if org else "Connect and Builds"
    rfq_title = rfq.title or f"RFQ {rfq.rfq_number}"

    external_ids: List[str] = []
    if req.external_vendors:
        # Lazy import avoids a procurement <-> integrations module import cycle.
        from apps.api.src.modules.integrations import _resolve_or_create_external_vendor

        intg = (
            db.query(Integration)
            .filter(Integration.org_id == rfq.org_id)
            .order_by(Integration.created_at.asc())
            .first()
        )
        for ext in req.external_vendors:
            shadow = _resolve_or_create_external_vendor(
                db, rfq.org_id, intg.id if intg else None, ext
            )
            external_ids.append(shadow.id)

    platform_ids = [vid.strip() for vid in (req.vendor_ids or []) if vid and vid.strip()]
    vendor_ids = list(dict.fromkeys(platform_ids + external_ids))
    if not vendor_ids and req.auto_match:
        subcats = [
            ri.requirement_line_item.subcategory_name.lower()
            for ri in rfq.line_items
            if ri.requirement_line_item and ri.requirement_line_item.subcategory_name and ri.requirement_line_item.subcategory_name != "General"
        ]
        mat_ids = [ri.requirement_line_item.material_id for ri in rfq.line_items if ri.requirement_line_item and ri.requirement_line_item.material_id]
        svc_ids = [ri.requirement_line_item.service_id for ri in rfq.line_items if ri.requirement_line_item and getattr(ri.requirement_line_item, "service_id", None)]

        matched_ids = []
        if mat_ids:
            m_vendors = (
                db.query(Vendor)
                .join(VendorMaterialMapping, VendorMaterialMapping.vendor_id == Vendor.id)
                .filter(
                    Vendor.is_active == True,
                    Vendor.is_public_directory == True,
                    VendorMaterialMapping.material_id.in_(mat_ids),
                    VendorMaterialMapping.is_active == True,
                    VendorMaterialMapping.mapping_status == "verified",
                )
                .order_by(Vendor.is_verified.desc(), Vendor.id.asc())
                .limit(8)
                .all()
            )
            matched_ids.extend([v.id for v in m_vendors])
        if svc_ids and len(matched_ids) < 8:
            s_vendors = (
                db.query(Vendor)
                .join(VendorServiceMapping, VendorServiceMapping.vendor_id == Vendor.id)
                .filter(
                    Vendor.is_active == True,
                    Vendor.is_public_directory == True,
                    VendorServiceMapping.service_id.in_(svc_ids),
                    VendorServiceMapping.is_active == True,
                    VendorServiceMapping.mapping_status != "rejected",
                )
                .order_by(Vendor.is_verified.desc(), Vendor.id.asc())
                .limit(8)
                .all()
            )
            matched_ids.extend([v.id for v in s_vendors])
        if subcats and len(matched_ids) < 8:
            matched = (
                db.query(Vendor)
                .join(VendorCategoryMapping, VendorCategoryMapping.vendor_id == Vendor.id)
                .filter(
                    Vendor.is_active == True,
                    Vendor.is_public_directory == True,
                    VendorCategoryMapping.subcategory_name.ilike(subcats[0])
                    if len(subcats) == 1
                    else or_(*[VendorCategoryMapping.subcategory_name.ilike(s) for s in subcats]),
                )
                .order_by(Vendor.is_verified.desc(), Vendor.id.asc())
                .limit(8)
                .all()
            )
            matched_ids.extend([v.id for v in matched])
        vendor_ids = list(dict.fromkeys(matched_ids))[:8]

    own_shadow_ids = {
        r.shadow_vendor_id
        for r in db.query(ExternalVendorReference).filter(
            ExternalVendorReference.org_id == rfq.org_id,
            ExternalVendorReference.shadow_vendor_id.in_(vendor_ids),
        ).all()
    } if vendor_ids else set()

    new_pairs: List[tuple] = []
    for vid in vendor_ids:
        vendor = db.query(Vendor).filter(Vendor.id == vid).first()
        if not vendor:
            continue
        # Only platform directory vendors or this builder's own external shadow
        # suppliers may be invited; never expose or invite another org's vendor.
        is_public_vendor = bool(vendor.is_public_directory) and getattr(vendor, "lead_origin", None) != "BUILDER_EXTERNAL"
        is_own_vendor = vid in own_shadow_ids or (vendor.org_id is not None and vendor.org_id == rfq.org_id)
        if not (is_public_vendor or is_own_vendor):
            continue
        existing = (
            db.query(RFQVendorInvitation)
            .filter(RFQVendorInvitation.rfq_id == rfq.id, RFQVendorInvitation.vendor_id == vid)
            .first()
        )
        if not existing:
            inv = RFQVendorInvitation(rfq_id=rfq.id, vendor_id=vid, status="invited")
            db.add(inv)
            db.flush()
            new_pairs.append((inv, vendor))

    db.flush()

    notify_results: List[dict] = []
    if req.send_notifications:
        for inv, vendor in new_pairs:
            _path, link = _invitation_quote_link(rfq, vendor)
            result = _dispatch_invitation_notification(
                db,
                rfq=rfq,
                inv=inv,
                vendor=vendor,
                builder_name=builder_name,
                rfq_title=rfq_title,
                quote_link=link,
            )
            notify_results.append({"invitation_id": inv.id, "vendor_id": vendor.id, **result})

    invited = _serialize_rfq_invitations(db, rfq.id)
    db.commit()
    log_audit_event(
        db,
        "RFQ_VENDOR_LINKS_GENERATED",
        "rfq",
        rfq.id,
        user=user,
        org_id=rfq.org_id,
        details={"invited_count": len(invited), "new_invitations": len(new_pairs)},
    )
    return {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "invited_vendors": invited,
        "new_invitations": len(new_pairs),
        "notifications": notify_results,
    }


@router.post("/rfqs/{rfq_id}/invitations/{invitation_id}/resend")
def resend_invitation(
    rfq_id: str,
    invitation_id: str,
    req: ResendInvitationRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    """Explicit resend / reissue for an existing invitation.

    Never creates a duplicate invitation row: the same (rfq, vendor) invitation is
    reused. A non-failed notification is not re-sent on an accidental retry unless
    ``force`` or ``reissue`` is set. Revoked links cannot be resent (revocation is
    the hard invalidation); ``reissue`` extends link expiry and mints a fresh link.
    """
    rfq = db.query(RFQ).filter(or_(RFQ.id == rfq_id, RFQ.rfq_number == rfq_id)).first()
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")
    if user.role not in {"platform_admin", "admin"} and rfq.org_id != user.org_id:
        raise HTTPException(status_code=403, detail="Access denied to invitations for this RFQ")

    inv = (
        db.query(RFQVendorInvitation)
        .filter(RFQVendorInvitation.id == invitation_id, RFQVendorInvitation.rfq_id == rfq.id)
        .first()
    )
    if not inv:
        raise HTTPException(status_code=404, detail="Invitation not found")
    if inv.revoked_at is not None:
        raise HTTPException(status_code=409, detail="Revoked invitation links cannot be resent.")

    vendor = db.query(Vendor).filter(Vendor.id == inv.vendor_id).first()
    if not vendor:
        raise HTTPException(status_code=404, detail="Invited vendor record not found")

    already_active = (inv.notify_status or "") in {"queued", "sent", "delivered"}
    if not req.force and not req.reissue and already_active:
        path, link = _invitation_quote_link(rfq, vendor)
        return {
            "status": "idempotent",
            "resent": False,
            "duplicate": True,
            "invitation_id": inv.id,
            "vendor_id": vendor.id,
            "notify_status": inv.notify_status,
            "notify_attempts": int(inv.notify_attempts or 0),
            "signed_path": path,
            "quote_link": link,
        }

    if req.reissue:
        inv.token_expires_at = datetime.now(timezone.utc) + timedelta(days=INVITE_LINK_TTL_DAYS)

    org = db.query(Organization).filter(Organization.id == rfq.org_id).first()
    builder_name = org.name if org else "Connect and Builds"
    rfq_title = rfq.title or f"RFQ {rfq.rfq_number}"
    path, link = _invitation_quote_link(rfq, vendor)
    result = _dispatch_invitation_notification(
        db,
        rfq=rfq,
        inv=inv,
        vendor=vendor,
        builder_name=builder_name,
        rfq_title=rfq_title,
        quote_link=link,
    )
    db.commit()
    log_audit_event(
        db,
        "RFQ_INVITATION_RESENT",
        "rfq_vendor_invitation",
        inv.id,
        user=user,
        org_id=rfq.org_id,
        details={"vendor_id": vendor.id, "reissue": bool(req.reissue), "notify_status": result.get("status")},
    )
    return {
        "status": "resent",
        "resent": True,
        "reissue": bool(req.reissue),
        "invitation_id": inv.id,
        "vendor_id": vendor.id,
        "notify_status": result.get("status"),
        "notify_attempts": int(inv.notify_attempts or 0),
        "signed_path": path,
        "quote_link": link,
        "error": result.get("error"),
    }


@router.get("/public-form/{rfq_ref}")
def get_public_quote_form(
    rfq_ref: str,
    t: Optional[str] = Query(None),
    current_user: Optional[User] = Depends(get_optional_current_user),
    db: Session = Depends(get_db),
):
    rfq = db.query(RFQ).filter(or_(RFQ.id == rfq_ref, RFQ.rfq_number == rfq_ref)).first()
    if not rfq:
        raise HTTPException(status_code=404, detail="Vendor quote form not found")

    invited_vendor = None
    token_warning = None
    can_submit = False
    submission_mode = "read_only"
    eligibility_error = _get_rfq_submission_rejection_reason(rfq, rfq.requirement)

    if t:
        verified = verify_vendor_invite_token(t, expected_rfq_id=rfq.id)
        if verified:
            v_row = db.query(Vendor).filter(Vendor.id == verified["vendor_id"]).first()
            inv_row = (
                db.query(RFQVendorInvitation)
                .filter(RFQVendorInvitation.rfq_id == rfq.id, RFQVendorInvitation.vendor_id == v_row.id)
                .first()
                if v_row
                else None
            )
            if not v_row:
                token_warning = "Invited supplier record was not found. Submission is disabled."
            elif not inv_row or inv_row.status == "declined":
                token_warning = "No active invitation exists for this supplier on this RFQ. Submission is disabled."
            else:
                _link_blocked = _invitation_link_access_revoked_reason(inv_row)
                if _link_blocked:
                    token_warning = f"{_link_blocked} Submission is disabled."

            if not token_warning and _is_vendor_user(current_user):
                auth_vendor = _resolve_vendor_for_user(db, current_user)
                if not auth_vendor or auth_vendor.id != v_row.id or (v_row.org_id and v_row.org_id != current_user.org_id):
                    token_warning = "Authenticated vendor account does not match the signed invitation link. Submission is disabled."

            if not token_warning and v_row and eligibility_error:
                token_warning = eligibility_error
            elif not token_warning and v_row:
                invited_vendor = {
                    "id": v_row.id,
                    "name": v_row.name,
                    "town": v_row.town,
                    "phone": v_row.phone,
                    "contact_person": v_row.contact_person or v_row.name,
                    "is_verified": bool(v_row.is_verified),
                    "locked": True,
                }
                can_submit = True
                submission_mode = "signed_link"
                _record_invitation_opened(db, rfq.id, v_row.id)
                db.commit()
                log_audit_event(
                    db,
                    "RFQ_VENDOR_LINK_OPENED",
                    "rfq",
                    rfq.id,
                    org_id=rfq.org_id,
                    details={"vendor_id": v_row.id, "vendor_name": v_row.name},
                )
        else:
            token_warning = "Vendor invitation link signature is invalid or expired. Read-only preview mode enabled; quotation submission is disabled."
    elif _is_vendor_user(current_user):
        v_row = _resolve_vendor_for_user(db, current_user)
        if not v_row:
            token_warning = "No authorized vendor profile is linked to this account."
        elif not v_row.is_verified:
            token_warning = "Your vendor account must be verified before quoting directly on RFQs."
        else:
            inv_row = (
                db.query(RFQVendorInvitation)
                .filter(RFQVendorInvitation.rfq_id == rfq.id, RFQVendorInvitation.vendor_id == v_row.id)
                .first()
            )
            if inv_row and inv_row.status == "declined":
                token_warning = "Your vendor organisation declined this RFQ invitation."
            elif not inv_row:
                if (getattr(rfq, "eligibility_mode", "invite_only") or "invite_only") != "all_eligible":
                    token_warning = "Your vendor organisation has not been invited to quote on this RFQ."
                else:
                    ok_elig, reason_elig = _check_vendor_eligibility_for_rfq(db, rfq, v_row)
                    if not ok_elig:
                        token_warning = reason_elig
                    elif eligibility_error:
                        token_warning = eligibility_error
                    else:
                        _ensure_vendor_invitation_exists(db, rfq.id, v_row.id, "viewed")
                        _record_invitation_opened(db, rfq.id, v_row.id)
                        db.commit()
                        invited_vendor = {
                            "id": v_row.id,
                            "name": v_row.name,
                            "town": v_row.town,
                            "phone": v_row.phone,
                            "contact_person": v_row.contact_person or v_row.name,
                            "is_verified": bool(v_row.is_verified),
                            "locked": True,
                        }
                        can_submit = True
                        submission_mode = "eligible_vendor"
            elif eligibility_error:
                token_warning = eligibility_error
            else:
                invited_vendor = {
                    "id": v_row.id,
                    "name": v_row.name,
                    "town": v_row.town,
                    "phone": v_row.phone,
                    "contact_person": v_row.contact_person or v_row.name,
                    "is_verified": bool(v_row.is_verified),
                    "locked": True,
                }
                can_submit = True
                submission_mode = "authenticated_vendor"
    elif eligibility_error:
        token_warning = eligibility_error
    else:
        token_warning = "Read-only RFQ preview. A valid supplier-specific signed invitation link or verified invited vendor sign-in is required to submit a quotation."

    if invited_vendor is not None:
        _pub_ext_ref = (
            db.query(ExternalVendorReference)
            .filter(ExternalVendorReference.shadow_vendor_id == invited_vendor["id"])
            .first()
        )
        invited_vendor["vendor_source"] = "external" if _pub_ext_ref else "nanjilbuilds"
        invited_vendor["external_vendor_ref"] = (
            _pub_ext_ref.external_vendor_ref if _pub_ext_ref else None
        )

    line_items = []
    for ri in rfq.line_items:
        rli = ri.requirement_line_item
        if not rli:
            continue
        line_items.append({
            "rfq_line_item_id": ri.id,
            "requirement_line_item_id": rli.id,
            "material_id": rli.material_id,
            "service_id": rli.service_id,
            "service_category_id": getattr(rli, "service_category_id", None),
            "requirement_kind": getattr(rli, "requirement_kind", None) or ("service" if rli.service_id else "material"),
            "duration_text": getattr(rli, "duration_text", None),
            "capacity_or_workers": getattr(rli, "capacity_or_workers", None),
            "material_name": rli.material_name,
            "subcategory_name": rli.subcategory_name or "General",
            "quantity": rli.quantity,
            "unit": rli.unit,
            "spec_notes": rli.spec_notes,
            "brand_id": getattr(rli, "brand_id", None),
            "product_id": getattr(rli, "product_id", None),
            "product_variant_id": getattr(rli, "product_variant_id", None),
            "orderable_variant_id": getattr(rli, "orderable_variant_id", None),
            "selected_product_label": getattr(rli, "selected_product_label", None),
            "selected_variant_label": getattr(rli, "selected_variant_label", None),
            "prefill_unit_price_inr": None,
            "prefill_tax_rate_bps": None,
            "prefill_source_quote": None,
        })

    req_obj = rfq.requirement
    return {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "title": rfq.title or (req_obj.title if req_obj else f"RFQ {rfq.rfq_number}"),
        "status": rfq.status,
        "eligibility_mode": getattr(rfq, "eligibility_mode", None) or "invite_only",
        "eligibility_location": getattr(rfq, "eligibility_location", None),
        "requirement_id": req_obj.id if req_obj else rfq.requirement_id,
        "requirement_code": req_obj.requirement_code if req_obj else rfq.requirement_id,
        "requirement_type": getattr(req_obj, "requirement_type", None) if req_obj else None,
        "project_name": req_obj.project.name if req_obj and req_obj.project else "Direct Requirement",
        "project_code": req_obj.project.project_code if req_obj and req_obj.project else "",
        "builder_org_name": rfq.requirement.project.organization.name if req_obj and req_obj.project and getattr(req_obj.project, "organization", None) else "Connect and Builds Builder",
        "submission_deadline": rfq.submission_deadline.isoformat() if rfq.submission_deadline else None,
        "delivery_address": rfq.delivery_address or (req_obj.delivery_address if req_obj else ""),
        "instructions": rfq.instructions or "Please submit unit rates, GST %, and delivery timeline.",
        "existing_quotes_count": 0,
        "can_submit": can_submit,
        "submission_mode": submission_mode,
        "invited_vendor": invited_vendor,
        "token_warning": token_warning,
        "last_payment_terms": None,
        "last_delivery_inr": 0,
        "line_items": line_items,
        "vendors": [],
    }


# --- Quotation submission fingerprint (parity with Next.js route.ts) ---
# Canonical contract (Next apps/web/src/app/api/v1/[...path]/route.ts):
#   line key fields/order:
#     requirement_line_item_id | material_name | trunc(quantity) | unit |
#     trunc(unit_price_paise) | trunc(tax_rate_bps) | tax_source | tax_notes
#   lines fingerprint = sorted(line keys).join("\n")
#   submission fingerprint = sha256(compact JSON of the fixed-order payload).hex()
# Revisions (changed commercial content) are new Quote rows; only an exact active
# duplicate retry is an idempotent conflict (409). The partial unique index
# uq_quotes_rfq_vendor_fingerprint is the cross-worker backstop.
import hashlib as _quote_hashlib  # noqa: E402
import json as _quote_json  # noqa: E402
import math as _quote_math  # noqa: E402

_QUOTE_FP_EXCLUDED_STATUSES = {"rejected", "cancelled", "withdrawn"}


def _fp_num(v):
    if v is None or v == "":
        return 0
    try:
        f = float(v)
    except (TypeError, ValueError):
        return 0
    return f if _quote_math.isfinite(f) else 0


def _fp_trunc_str(v):
    # JS: String(Math.trunc(num(v)))
    return str(_quote_math.trunc(_fp_num(v)))


def _fp_str(v):
    # JS: String(x || "") for nullable string fields.
    if v is None or v is False or v == "":
        return ""
    return str(v)


def _quote_line_field(line, name, numeric=False):
    if isinstance(line, dict):
        val = line.get(name)
    else:
        val = getattr(line, name, None)
    return _fp_trunc_str(val) if numeric else _fp_str(val)


def _quote_line_key(line) -> str:
    return "|".join([
        _quote_line_field(line, "requirement_line_item_id"),
        _quote_line_field(line, "material_name"),
        _quote_line_field(line, "quantity", numeric=True),
        _quote_line_field(line, "unit"),
        _quote_line_field(line, "unit_price_paise", numeric=True),
        _quote_line_field(line, "tax_rate_bps", numeric=True),
        _quote_line_field(line, "tax_source"),
        _quote_line_field(line, "tax_notes"),
    ])


def _quote_lines_fingerprint(lines) -> str:
    keys = sorted(_quote_line_key(l) for l in (lines or []))
    return "\n".join(keys)


def _fp_date_only(v) -> str:
    if v is None or v == "":
        return ""
    if isinstance(v, datetime):
        return v.date().isoformat()
    if isinstance(v, date):
        return v.isoformat()
    return str(v)[:10]


def _quote_terms(payment_terms, delivery_timeline):
    terms = payment_terms.strip() if isinstance(payment_terms, str) else ""
    terms = terms or "30 days net"
    timeline = delivery_timeline.strip() if isinstance(delivery_timeline, str) else ""
    return terms, timeline


def _quote_submission_fingerprint(rfq_id, vendor_id, subtotal, tax, delivery, total,
                                  valid_until, payment_terms, delivery_timeline,
                                  lines_fp) -> str:
    terms, timeline = _quote_terms(payment_terms, delivery_timeline)
    payload = {
        "rfq_id": rfq_id,
        "vendor_id": vendor_id,
        "subtotal_paise": int(subtotal or 0),
        "tax_paise": int(tax or 0),
        "delivery_paise": int(delivery or 0),
        "total_paise": int(total or 0),
        "valid_until": _fp_date_only(valid_until),
        "payment_terms": terms,
        "delivery_timeline": timeline,
        "lines": lines_fp,
    }
    # JS JSON.stringify: compact separators, UTF-8, insertion-order keys, non-ASCII unescaped.
    canonical = _quote_json.dumps(payload, separators=(",", ":"), ensure_ascii=False)
    return _quote_hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def _quote_is_exact_duplicate(db, prior, new_lines_fp, subtotal, tax, delivery, total,
                              valid_until, payment_terms, delivery_timeline) -> bool:
    """Mirror Next.js prior-quote idempotency: same money + same terms + same lines."""
    if prior is None:
        return False
    prior_lines = (
        db.query(QuoteLineItem)
        .filter(QuoteLineItem.quote_id == prior.id)
        .all()
    )
    if _quote_lines_fingerprint(prior_lines) != new_lines_fp:
        return False
    same_money = (
        int(prior.subtotal_paise or 0) == int(subtotal or 0)
        and int(prior.tax_paise or 0) == int(tax or 0)
        and int(prior.delivery_paise or 0) == int(delivery or 0)
        and int(prior.total_paise or 0) == int(total or 0)
    )
    new_terms, new_timeline = _quote_terms(payment_terms, delivery_timeline)
    same_terms = (
        _fp_date_only(prior.valid_until) == _fp_date_only(valid_until)
        and (prior.payment_terms or "") == new_terms
        and (prior.delivery_timeline or "") == new_timeline
    )
    return same_money and same_terms


@router.post("/quotes")
def submit_quote(
    req: SubmitQuoteRequest,
    current_user: Optional[User] = Depends(get_optional_current_user),
    db: Session = Depends(get_db),
):
    """Vendor submits structured quote strictly via signed invitation token or authenticated vendor session."""
    rfq = db.query(RFQ).filter(RFQ.id == req.rfq_id).first()
    if not rfq:
        rfq = db.query(RFQ).filter(RFQ.rfq_number == req.rfq_id).first()
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")

    raw_token = (req.invite_token or "").strip()
    requested_vendor_id = (req.vendor_id or "").strip()
    vendor: Optional[Vendor] = None
    auth_mode = "signed_link"

    if raw_token:
        verified = verify_vendor_invite_token(raw_token, expected_rfq_id=rfq.id)
        if not verified:
            raise HTTPException(status_code=403, detail="Invalid or expired vendor invitation signature.")
        vendor = db.query(Vendor).filter(Vendor.id == verified["vendor_id"]).first()
        if not vendor:
            raise HTTPException(status_code=404, detail="Invited vendor record not found")
        if requested_vendor_id and requested_vendor_id != vendor.id:
            raise HTTPException(
                status_code=403,
                detail="Signed vendor invitation token does not match the requested vendor identity.",
            )
        inv_row = (
            db.query(RFQVendorInvitation)
            .filter(RFQVendorInvitation.rfq_id == rfq.id, RFQVendorInvitation.vendor_id == vendor.id)
            .first()
        )
        if not inv_row or inv_row.status == "declined":
            raise HTTPException(status_code=403, detail="No active invitation exists for this vendor on this RFQ.")
        _early_link_blocked = _invitation_link_access_revoked_reason(inv_row)
        if _early_link_blocked:
            raise HTTPException(status_code=403, detail=_early_link_blocked)
        if _is_vendor_user(current_user):
            auth_vendor = _resolve_vendor_for_user(db, current_user)
            if not auth_vendor or auth_vendor.id != vendor.id or (vendor.org_id and vendor.org_id != current_user.org_id):
                raise HTTPException(
                    status_code=403,
                    detail="Authenticated vendor account does not match the signed invitation link.",
                )
        auth_mode = "signed_link"
    else:
        if not current_user:
            raise HTTPException(
                status_code=401,
                detail="Valid signed vendor invitation link or vendor sign-in is required to submit a quotation.",
            )
        if not _is_vendor_user(current_user):
            raise HTTPException(
                status_code=403,
                detail="Only authorized vendor accounts or invited suppliers with a signed link can submit quotations.",
            )
        vendor = _resolve_vendor_for_user(db, current_user)
        if not vendor:
            raise HTTPException(status_code=403, detail="No authorized vendor profile is linked to this account.")
        if not vendor.is_verified:
            raise HTTPException(
                status_code=403,
                detail="A verified vendor account is required to submit quotations without an invitation link.",
            )
        if requested_vendor_id and requested_vendor_id != vendor.id:
            raise HTTPException(
                status_code=403,
                detail="Authenticated vendor account is not authorized to submit a quotation for another vendor.",
            )
        inv_row = (
            db.query(RFQVendorInvitation)
            .filter(RFQVendorInvitation.rfq_id == rfq.id, RFQVendorInvitation.vendor_id == vendor.id)
            .first()
        )
        if inv_row and inv_row.status == "declined":
            raise HTTPException(
                status_code=403,
                detail="Your vendor organisation has declined the invitation to quote on this RFQ.",
            )
        if not inv_row:
            if (getattr(rfq, "eligibility_mode", "invite_only") or "invite_only") != "all_eligible":
                raise HTTPException(
                    status_code=403,
                    detail="Your vendor organisation has not been invited to quote on this RFQ.",
                )
            ok_elig, reason_elig = _check_vendor_eligibility_for_rfq(db, rfq, vendor)
            if not ok_elig:
                raise HTTPException(status_code=403, detail=reason_elig)
            pre_elig_err = _get_rfq_submission_rejection_reason(rfq, rfq.requirement)
            if pre_elig_err:
                raise HTTPException(status_code=400, detail=pre_elig_err)
            _ensure_vendor_invitation_exists(db, rfq.id, vendor.id, "viewed")
            db.commit()
            auth_mode = "eligible_vendor"
        else:
            auth_mode = "authenticated_vendor"

    if not req.items:
        raise HTTPException(status_code=400, detail="At least one quote line item is required")
    if req.delivery_paise < 0:
        raise HTTPException(status_code=400, detail="Delivery charges cannot be negative")
    if req.valid_until is not None and req.valid_until < date.today():
        raise HTTPException(status_code=400, detail="valid_until cannot be in the past.")

    # Lock material name, quantity, and unit against the RFQ's canonical requirement line items
    rfq_rli_by_id = {}
    rfq_rli_by_name = {}
    for ri in rfq.line_items:
        rli = ri.requirement_line_item
        if rli:
            rfq_rli_by_id[rli.id] = rli
            key = (rli.material_name or "").strip().lower()
            rfq_rli_by_name.setdefault(key, []).append(rli)

    # Calculate line totals with integer basis points (pure validation before acquiring DB locks)
    calc_subtotal_paise = 0
    calc_tax_paise = 0
    prepared_lines = []
    seen_rli_ids: set[str] = set()

    for item in req.items:
        _validate_catalogue_selection(db, item)
        if item.quantity <= 0:
            raise HTTPException(status_code=400, detail=f"Quantity for {item.material_name} must be greater than zero.")
        if item.unit_price_paise < 0:
            raise HTTPException(status_code=400, detail=f"Unit price for {item.material_name} cannot be negative.")
        if item.tax_rate_bps < 0 or item.tax_rate_bps > 10000:
            raise HTTPException(
                status_code=400,
                detail=f"Tax rate for {item.material_name} must be between 0 and 10000 basis points.",
            )

        matched_rli = None
        if rfq_rli_by_id:
            if item.requirement_line_item_id:
                matched_rli = rfq_rli_by_id.get(item.requirement_line_item_id)
                if not matched_rli:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Line item '{item.requirement_line_item_id}' does not belong to this RFQ.",
                    )
            else:
                candidates = rfq_rli_by_name.get((item.material_name or "").strip().lower(), [])
                if not candidates:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Material '{item.material_name}' is not part of this RFQ.",
                    )
                if len(candidates) > 1:
                    raise HTTPException(
                        status_code=400,
                        detail=f"Specify requirement_line_item_id for line item '{item.material_name}'.",
                    )
                matched_rli = candidates[0]

            if int(item.quantity) != int(matched_rli.quantity):
                raise HTTPException(
                    status_code=400,
                    detail=f"Requested quantity for '{matched_rli.material_name}' is locked at {matched_rli.quantity} {matched_rli.unit}.",
                )
            if normalize_unit(item.unit) != normalize_unit(matched_rli.unit):
                raise HTTPException(
                    status_code=400,
                    detail=f"Unit for '{matched_rli.material_name}' is locked as '{matched_rli.unit}'.",
                )

        if matched_rli is not None:
            if matched_rli.id in seen_rli_ids:
                raise HTTPException(
                    status_code=400,
                    detail=f"Duplicate quotation line item for '{matched_rli.material_name}'.",
                )
            seen_rli_ids.add(matched_rli.id)

        canonical_name = matched_rli.material_name if matched_rli else item.material_name
        canonical_qty = int(matched_rli.quantity) if matched_rli else int(item.quantity)
        canonical_unit = matched_rli.unit if matched_rli else item.unit
        canonical_rli_id = matched_rli.id if matched_rli else item.requirement_line_item_id

        line_subtotal = canonical_qty * item.unit_price_paise
        # tax_rate_bps 1800 = 18.00% -> (line_subtotal * 1800) // 10000
        line_tax = (line_subtotal * item.tax_rate_bps) // 10000
        line_total = line_subtotal + line_tax

        calc_subtotal_paise += line_subtotal
        calc_tax_paise += line_tax

        # Catalogue selection is locked from the requirement line item. Vendor-submitted
        # quote payloads must never override it (schema excludes these fields; enforce server-side too).
        locked_selection = {
            "brand_id": getattr(matched_rli, "brand_id", None) if matched_rli else None,
            "product_id": getattr(matched_rli, "product_id", None) if matched_rli else None,
            "product_variant_id": getattr(matched_rli, "product_variant_id", None) if matched_rli else None,
            "orderable_variant_id": getattr(matched_rli, "orderable_variant_id", None) if matched_rli else None,
            "selected_product_label": getattr(matched_rli, "selected_product_label", None) if matched_rli else None,
            "selected_variant_label": getattr(matched_rli, "selected_variant_label", None) if matched_rli else None,
        }
        for _sel_field in ("brand_id", "product_id", "product_variant_id", "orderable_variant_id", "selected_product_label", "selected_variant_label"):
            _submitted = getattr(item, _sel_field, None)
            if _submitted is not None and _submitted != locked_selection.get(_sel_field):
                raise HTTPException(status_code=400, detail=f"Catalogue selection field '{_sel_field}' is locked to the requirement line and cannot be overridden by vendor quote submission.")

        prepared_lines.append({
            "material_name": canonical_name,
            "brand": item.brand.strip() if item.brand and item.brand.strip() else None,
            "requirement_line_item_id": canonical_rli_id,
            "quantity": canonical_qty,
            "unit": canonical_unit,
            "unit_price_paise": item.unit_price_paise,
            "tax_rate_bps": item.tax_rate_bps,
            "tax_basis_paise": line_subtotal,
            "tax_source": item.tax_source or "vendor_declared",
            "tax_notes": item.tax_notes,
            "tax_paise": line_tax,
            "total_paise": line_total,
            # authoritative locked selection (never vendor-supplied)
            "brand_id": locked_selection["brand_id"],
            "product_id": locked_selection["product_id"],
            "product_variant_id": locked_selection["product_variant_id"],
            "orderable_variant_id": locked_selection["orderable_variant_id"],
            "selected_product_label": locked_selection["selected_product_label"],
            "selected_variant_label": locked_selection["selected_variant_label"],
        })

    shop_name = (req.vendor_name or req.business_name or "").strip()
    contact_person = (req.contact_person or "").strip()
    contact_phone = (req.contact_phone or req.phone or "").strip()
    gstin = (req.gstin or "").strip().upper()

    if contact_phone:
        phone_digits = "".join(ch for ch in contact_phone if ch.isdigit())
        if not (10 <= len(phone_digits) <= 15):
            raise HTTPException(status_code=422, detail="Enter a valid vendor contact phone number (10-15 digits).")
    if gstin and (len(gstin) != 15 or not gstin.isalnum()):
        raise HTTPException(status_code=422, detail="Enter a valid 15-character GSTIN, or leave GST details blank.")

    ext_ref_row = (
        db.query(ExternalVendorReference)
        .filter(ExternalVendorReference.shadow_vendor_id == vendor.id)
        .first()
    )
    is_external_vendor = ext_ref_row is not None
    if is_external_vendor:
        if not shop_name:
            raise HTTPException(status_code=400, detail="Business or shop name is required for external suppliers submitting a quotation.")
        if not contact_person:
            raise HTTPException(status_code=400, detail="Contact person name is required for external suppliers submitting a quotation.")
        if not contact_phone:
            raise HTTPException(status_code=400, detail="Phone number is required for external suppliers submitting a quotation.")
        if len(shop_name) > 255 or len(contact_person) > 255:
            raise HTTPException(status_code=400, detail="Business name and contact person name must be 255 characters or fewer.")
        name_changed = shop_name != (vendor.name or "")
        phone_changed = contact_phone != (vendor.phone or "")
        contact_changed = contact_person != (vendor.contact_person or "")
        if (name_changed or phone_changed) and (
            bool(vendor.is_verified) or (getattr(vendor, "verification_status", "") or "") == "verified"
        ):
            log_audit_event(
                db,
                "VENDOR_IDENTITY_CHANGE_REJECTED",
                "vendor",
                vendor.id,
                user=current_user,
                org_id=rfq.org_id,
                details={
                    "source": "external_quote_submission",
                    "fields": [
                        *(["name"] if name_changed else []),
                        *(["phone"] if phone_changed else []),
                    ],
                    "rejected": True,
                    "admin_intervention_required": True,
                },
            )
            raise HTTPException(
                status_code=409,
                detail="This supplier profile is verified. Name and phone changes require an administrative review and cannot be applied directly.",
            )
        if name_changed or phone_changed or contact_changed:
            vendor.name = shop_name[:255]
            vendor.contact_person = contact_person[:255]
            if phone_changed:
                vendor.whatsapp_opt_in = False
            vendor.phone = contact_phone[:100]
            if gstin:
                vendor.gstin = gstin[:20]
            vendor.updated_at = datetime.now(timezone.utc)
            db.flush()
            log_audit_event(
                db,
                "VENDOR_IDENTITY_UPDATED",
                "vendor",
                vendor.id,
                user=current_user,
                org_id=rfq.org_id,
                details={
                    "source": "external_quote_submission",
                    "fields": [
                        *(["name"] if name_changed else []),
                        *(["phone"] if phone_changed else []),
                        *(["contact_person"] if contact_changed else []),
                    ],
                    "whatsapp_consent_reset": phone_changed,
                },
            )
        elif gstin:
            vendor.gstin = gstin[:20]
            db.flush()
    else:
        if shop_name:
            vendor.name = shop_name[:255]
        if contact_person:
            vendor.contact_person = contact_person[:255]
        if contact_phone:
            vendor.phone = contact_phone[:100]
        if gstin:
            vendor.gstin = gstin[:20]
        db.flush()

    total_paise = calc_subtotal_paise + calc_tax_paise + req.delivery_paise
    target_rfq_id = rfq.id
    target_rfq_org_id = rfq.org_id
    target_vendor_id = vendor.id

    max_attempts = 5
    new_quote_id = None
    new_quote_number = None
    submission_outcome = "created"

    for attempt in range(max_attempts):
        with _quote_submit_lock:
            try:
                # Canonical lock order: RFQ -> Requirement -> RFQVendorInvitation
                locked_rfq = _lock_rfq(db, target_rfq_id)
                if not locked_rfq:
                    db.rollback()
                    raise HTTPException(status_code=404, detail="RFQ not found")

                locked_req = _lock_requirement(db, locked_rfq.requirement_id)
                locked_inv = _lock_invitation(db, locked_rfq.id, target_vendor_id)
                if not locked_inv or (locked_inv.status or "").strip().lower() == "declined":
                    db.rollback()
                    raise HTTPException(
                        status_code=403,
                        detail="No active invitation exists for this vendor on this RFQ.",
                    )

                _locked_link_blocked = _invitation_link_access_revoked_reason(locked_inv)
                if _locked_link_blocked:
                    db.rollback()
                    raise HTTPException(status_code=403, detail=_locked_link_blocked)

                eligibility_error = _get_rfq_submission_rejection_reason(locked_rfq, locked_req)
                if eligibility_error:
                    db.rollback()
                    raise HTTPException(status_code=400, detail=eligibility_error)

                # --- Idempotency / revision policy (parity with Next.js) ---
                # Revisions (changed money/terms/lines) are allowed as new Quote rows;
                # an exact active duplicate retry returns the existing quote unchanged.
                # The row locks above (RFQ -> Requirement -> Invitation) serialize
                # concurrent same-vendor submits; the partial unique fingerprint index
                # is the cross-worker backstop. Invitation status "quoted" is NOT a rejection.
                fp_lines = _quote_lines_fingerprint(prepared_lines)
                base_submission_fp = _quote_submission_fingerprint(
                    locked_rfq.id,
                    target_vendor_id,
                    calc_subtotal_paise,
                    calc_tax_paise,
                    req.delivery_paise,
                    total_paise,
                    req.valid_until,
                    req.payment_terms,
                    req.delivery_timeline,
                    fp_lines,
                )

                prior_active = None
                prior_candidates = (
                    db.query(Quote)
                    .filter(Quote.rfq_id == locked_rfq.id, Quote.vendor_id == target_vendor_id)
                    .order_by(Quote.created_at.desc())
                    .all()
                )
                for _prior in prior_candidates:
                    if (_prior.status or "").strip().lower() not in _QUOTE_FP_EXCLUDED_STATUSES:
                        prior_active = _prior
                        break
                latest_prior_any = prior_candidates[0] if prior_candidates else None
                # Salt revision fingerprints with the prior active quote id so
                # A -> B -> A revisions never collide with the original row.
                submission_fp = (
                    _quote_hashlib.sha256(
                        f"{base_submission_fp}|rev:{prior_active.id}".encode("utf-8")
                    ).hexdigest()
                    if prior_active is not None
                    else base_submission_fp
                )
                next_revision_number = (
                    max(int(getattr(q, "revision_number", 1) or 1) for q in prior_candidates) + 1
                    if prior_candidates else 1
                )

                if prior_active is not None and _quote_is_exact_duplicate(
                    db,
                    prior_active,
                    fp_lines,
                    calc_subtotal_paise,
                    calc_tax_paise,
                    req.delivery_paise,
                    total_paise,
                    req.valid_until,
                    req.payment_terms,
                    req.delivery_timeline,
                ):
                    # Exact active duplicate: no new quote row or webhook event.
                    # Persist the unchanged outcome and return the existing quote.
                    prior_active.submission_outcome = "unchanged"
                    prior_active.updated_at = datetime.now(timezone.utc)
                    db.commit()
                    log_audit_event(
                        db,
                        "QUOTE_SUBMISSION_UNCHANGED",
                        "quote",
                        prior_active.id,
                        user=current_user,
                        org_id=target_rfq_org_id,
                        details={
                            "submission_outcome": "unchanged",
                            "vendor_id": target_vendor_id,
                            "auth_mode": auth_mode,
                            "quote_number": prior_active.quote_number,
                        },
                    )
                    prior_line_count = (
                        db.query(QuoteLineItem).filter(QuoteLineItem.quote_id == prior_active.id).count()
                    )
                    return {
                        "status": "success",
                        "id": prior_active.id,
                        "quote_id": prior_active.id,
                        "quote_number": prior_active.quote_number,
                        "submission_outcome": "unchanged",
                        "unchanged": True,
                        "duplicate": True,
                        "message": "No changes detected. Your existing quotation remains active.",
                        "revision_number": int(getattr(prior_active, "revision_number", 1) or 1),
                        "previous_quote_id": getattr(prior_active, "previous_quote_id", None),
                        "subtotal_paise": int(prior_active.subtotal_paise or 0),
                        "tax_paise": int(prior_active.tax_paise or 0),
                        "delivery_paise": int(prior_active.delivery_paise or 0),
                        "total_paise": int(prior_active.total_paise or 0),
                        "total_inr": f"₹{int(prior_active.total_paise or 0) / 100:,.2f}",
                        "payment_terms": prior_active.payment_terms,
                        "delivery_timeline": getattr(prior_active, "delivery_timeline", None),
                        "valid_until": prior_active.valid_until.isoformat() if prior_active.valid_until else None,
                        "line_items_count": int(prior_line_count),
                    }

                quote_number = generate_quote_number(db)
                submission_outcome = "revised" if prior_active is not None else "created"

                new_quote = Quote(
                    rfq_id=locked_rfq.id,
                    vendor_id=target_vendor_id,
                    quote_number=quote_number,
                    status="submitted",
                    revision_number=next_revision_number,
                    previous_quote_id=(latest_prior_any.id if latest_prior_any is not None else None),
                    submission_fingerprint=submission_fp,
                    submission_outcome=submission_outcome,
                    subtotal_paise=calc_subtotal_paise,
                    tax_paise=calc_tax_paise,
                    delivery_paise=req.delivery_paise,
                    total_paise=total_paise,
                    valid_until=req.valid_until,
                    payment_terms=req.payment_terms,
                    delivery_timeline=req.delivery_timeline.strip() if req.delivery_timeline and req.delivery_timeline.strip() else None,
                    notes=req.notes
                )
                db.add(new_quote)
                db.flush()

                for line_data in prepared_lines:
                    # Carry locked requirement-line selection/material (authoritative; never vendor-overridden).
                    _req_li = db.query(RequirementLineItem).filter(RequirementLineItem.id == line_data.get("requirement_line_item_id")).first() if line_data.get("requirement_line_item_id") else None
                    if _req_li:
                        line_data["material_id"] = getattr(_req_li, "material_id", None)
                        line_data["brand_id"] = getattr(_req_li, "brand_id", None)
                        line_data["product_id"] = getattr(_req_li, "product_id", None)
                        line_data["product_variant_id"] = getattr(_req_li, "product_variant_id", None)
                        line_data["orderable_variant_id"] = getattr(_req_li, "orderable_variant_id", None)
                        line_data["selected_product_label"] = getattr(_req_li, "selected_product_label", None)
                        line_data["selected_variant_label"] = getattr(_req_li, "selected_variant_label", None)
                    db.add(QuoteLineItem(quote_id=new_quote.id, **line_data))
                db.flush()

                _record_invitation_quoted(db, locked_rfq.id, target_vendor_id, locked_inv=locked_inv)

                if locked_req and (locked_req.status or "").strip().lower() in {"submitted", "rfq_created"}:
                    locked_req.status = "quoted"

                new_quote_id = new_quote.id
                new_quote_number = new_quote.quote_number
                db.commit()
                break
            except HTTPException:
                raise
            except IntegrityError as exc:
                db.rollback()
                if _is_unique_violation(exc, ("quote_number", "ix_quotes_quote_number")):
                    if attempt < max_attempts - 1:
                        continue
                    raise HTTPException(
                        status_code=409,
                        detail="Could not persist quotation due to a concurrent numbering conflict. Please retry.",
                    )
                if _is_unique_violation(
                    exc, ("uq_quotes_rfq_vendor_fingerprint", "submission_fingerprint")
                ):
                    # Cross-worker / concurrent exact-duplicate backstop. Re-check the
                    # active row and return the same unchanged response contract.
                    dup_prior = (
                        db.query(Quote)
                        .filter(
                            Quote.rfq_id == target_rfq_id,
                            Quote.vendor_id == target_vendor_id,
                            Quote.submission_fingerprint == submission_fp,
                        )
                        .order_by(Quote.created_at.desc())
                        .first()
                    )
                    if dup_prior is not None:
                        dup_prior.submission_outcome = "unchanged"
                        dup_prior.updated_at = datetime.now(timezone.utc)
                        db.commit()
                        log_audit_event(
                            db,
                            "QUOTE_SUBMISSION_UNCHANGED",
                            "quote",
                            dup_prior.id,
                            user=current_user,
                            org_id=target_rfq_org_id,
                            details={
                                "submission_outcome": "unchanged",
                                "vendor_id": target_vendor_id,
                                "auth_mode": auth_mode,
                                "quote_number": dup_prior.quote_number,
                            },
                        )
                        return {
                            "status": "success",
                            "id": dup_prior.id,
                            "quote_id": dup_prior.id,
                            "quote_number": dup_prior.quote_number,
                            "submission_outcome": "unchanged",
                            "unchanged": True,
                            "duplicate": True,
                            "message": "No changes detected. Your existing quotation remains active.",
                            "revision_number": int(getattr(dup_prior, "revision_number", 1) or 1),
                            "previous_quote_id": getattr(dup_prior, "previous_quote_id", None),
                            "subtotal_paise": int(dup_prior.subtotal_paise or 0),
                            "tax_paise": int(dup_prior.tax_paise or 0),
                            "delivery_paise": int(dup_prior.delivery_paise or 0),
                            "total_paise": int(dup_prior.total_paise or 0),
                            "total_inr": f"₹{int(dup_prior.total_paise or 0) / 100:,.2f}",
                            "payment_terms": dup_prior.payment_terms,
                            "delivery_timeline": getattr(dup_prior, "delivery_timeline", None),
                            "valid_until": dup_prior.valid_until.isoformat() if dup_prior.valid_until else None,
                        }
                    raise HTTPException(
                        status_code=409,
                        detail="This exact quotation was already submitted for this RFQ. Change at least one value to submit a revision.",
                    )
                raise
            except Exception:
                db.rollback()
                raise

    log_audit_event(
        db,
        "QUOTE_SUBMITTED",
        "quote",
        new_quote_id,
        user=current_user,
        org_id=target_rfq_org_id,
        details={"total_paise": total_paise, "vendor_id": target_vendor_id, "auth_mode": auth_mode, "submission_outcome": submission_outcome},
    )

    committed_rfq = db.query(RFQ).filter(RFQ.id == target_rfq_id).first()
    committed_quote = db.query(Quote).filter(Quote.id == new_quote_id).first()
    committed_req = (
        db.query(Requirement).filter(Requirement.id == committed_rfq.requirement_id).first()
        if committed_rfq
        else None
    )
    emit_integration_event_best_effort(
        db,
        org_id=target_rfq_org_id,
        event_type="quote.received",
        entity_type="quote",
        entity_id=new_quote_id,
        # Stable per-quote identity: webhook delivery idempotency/outbox dedupes
        # recovery/re-drive instead of minting a second event for the same submission.
        event_id=f"evt_quote_{new_quote_id}",
        rfq=committed_rfq,
        req_obj=committed_req,
        quote=committed_quote,
    )
    schedule_comparison_window_if_configured(db, org_id=target_rfq_org_id, rfq=committed_rfq)

    return {
        "status": "success",
        "id": new_quote_id,
        "quote_id": new_quote_id,
        "quote_number": new_quote_number,
        "submission_outcome": submission_outcome,
        "revision_number": next_revision_number,
        "previous_quote_id": (latest_prior_any.id if latest_prior_any is not None else None),
        "subtotal_paise": calc_subtotal_paise,
        "tax_paise": calc_tax_paise,
        "delivery_paise": req.delivery_paise,
        "total_paise": total_paise,
        "total_inr": f"₹{total_paise / 100:,.2f}",
        "payment_terms": req.payment_terms,
        "delivery_timeline": req.delivery_timeline,
    }

@router.get("/quotes/compare/{rfq_id}")
@router.get("/rfqs/{rfq_id}/quotes")
def compare_quotes(rfq_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    """Side-by-side deterministic comparison matrix for builder decision-making"""
    rfq = db.query(RFQ).filter(RFQ.id == rfq_id, RFQ.org_id == user.org_id).first()
    if not rfq:
        raise HTTPException(status_code=404, detail="RFQ not found")

    return build_rfq_comparison_data(db, rfq)

# --- Awards & Purchase Orders Endpoints ---

def _approval_requirement_for_org(org: Optional[Organization], total_paise: int) -> tuple[int, int, int]:
    """Return (required_approvals, auto_limit_paise, second_limit_paise).

    Safe defaults per the approved policy:
      <= ₹50,000                 -> automatic (0 approvals)
      ₹50,001 .. ₹5,00,000       -> 1 approver
      > ₹5,00,000                -> 2 distinct approvers
    """
    auto_limit = int(getattr(org, "auto_approve_under_paise", 5000000) or 5000000) if org else 5000000
    second_limit = int(getattr(org, "second_approval_above_paise", 50000000) or 50000000) if org else 50000000
    if second_limit < auto_limit:
        second_limit = auto_limit
    if total_paise <= auto_limit:
        required = 0
    elif total_paise <= second_limit:
        required = 1
    else:
        required = 2
    return required, auto_limit, second_limit


def _po_snapshot(db: Session, po: PurchaseOrder) -> dict:
    items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).order_by(PurchaseOrderItem.id.asc()).all()
    return {
        "po_number": po.po_number,
        "status": po.status,
        "revision": po.revision,
        "subtotal_paise": int(po.subtotal_paise or 0),
        "tax_paise": int(po.tax_paise or 0),
        "delivery_paise": int(po.delivery_paise or 0),
        "total_paise": int(po.total_paise or 0),
        "delivery_address": po.delivery_address,
        "delivery_date": po.delivery_date.isoformat() if po.delivery_date else None,
        "expected_delivery_date": po.expected_delivery_date.isoformat() if po.expected_delivery_date else None,
        "payment_terms": po.payment_terms,
        "notes": po.notes,
        "items": [
            {
                "id": it.id,
                "material_id": getattr(it, "material_id", None),
                "material_name": it.material_name,
                "quantity": int(it.quantity),
                "unit": it.unit,
                "unit_price_paise": int(it.unit_price_paise),
                "tax_rate_bps": int(it.tax_rate_bps),
                "tax_paise": int(it.tax_paise),
                "total_paise": int(it.total_paise),
                "brand_id": getattr(it, "brand_id", None) if hasattr(it, "brand_id") else None,
                "product_id": getattr(it, "product_id", None),
                "product_variant_id": getattr(it, "product_variant_id", None),
                "orderable_variant_id": getattr(it, "orderable_variant_id", None),
                "selected_product_label": getattr(it, "selected_product_label", None),
                "selected_variant_label": getattr(it, "selected_variant_label", None),
            }
            for it in items
        ],
    }


def _notify_vendor_purchase_order_issued(
    db: Session, po: PurchaseOrder, rfq: Optional[RFQ]
) -> dict:
    """Best-effort consented WhatsApp notice to the awarded supplier.

    Delivery is never claimed from provider acceptance; mock/sent stay
    sent/queued until a provider receipt arrives. Never raises to the award flow.
    """
    vendor = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
    if not vendor:
        return {"channel": "whatsapp", "status": "skipped", "reason": "vendor_not_found"}
    recipient = (getattr(vendor, "phone", "") or "").strip()
    if not recipient or recipient.lower() == "external" or recipient.lower().startswith("external"):
        return {"channel": "whatsapp", "status": "skipped", "reason": "no_direct_supplier_phone"}
    try:
        result = send_template_message(
            db,
            template_name="purchase_order_issued",
            recipient=recipient,
            parameters={
                "po_number": po.po_number,
                "rfq_title": (rfq.title if rfq and rfq.title else po.po_number),
            },
            vendor_id=vendor.id,
            require_consent=True,
            purpose="purchase_order_issued",
        )
    except Exception as exc:
        return {"channel": "whatsapp", "status": "failed", "error": str(exc)[:500]}
    status = (result.get("status") or "").lower()
    if result.get("error"):
        status = "failed"
    elif status in {"delivered", "read"}:
        status = "delivered"
    elif status == "queued":
        status = "queued"
    else:
        status = "sent"
    return {
        "channel": "whatsapp",
        "status": status,
        "message_id": result.get("message_id"),
        "provider": result.get("provider"),
        "error": result.get("error"),
    }


@router.post("/quotes/{quote_id}/award")
def award_quote_and_create_po(
    quote_id: str,
    req: AwardQuoteRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db)
):
    """
    Award a quotation and generate an immutable Purchase Order atomically.
    Gated strictly to users with approver or admin roles.
    Acquires locks in canonical order (RFQ -> Requirement -> Quote) and prevents duplicate awards/POs.
    """
    quote_lookup = db.query(Quote.id, Quote.rfq_id).filter(Quote.id == quote_id).first()
    if not quote_lookup:
        raise HTTPException(status_code=404, detail="Quote not found")
    target_rfq_id = quote_lookup[1]

    max_attempts = 5
    po_result = None

    for attempt in range(max_attempts):
        with _quote_submit_lock:
            try:
                # Canonical lock order: RFQ -> Requirement -> Quote
                rfq = _lock_rfq(db, target_rfq_id)
                if not rfq:
                    db.rollback()
                    raise HTTPException(status_code=404, detail="RFQ not found")
                if user.role not in {"platform_admin", "admin"} and rfq.org_id != user.org_id:
                    db.rollback()
                    raise HTTPException(status_code=404, detail="RFQ not found or not owned by user organization")

                requirement = _lock_requirement(db, rfq.requirement_id)
                if not requirement:
                    db.rollback()
                    raise HTTPException(status_code=404, detail="Linked requirement not found")

                quote = _lock_quote(db, quote_id)
                if not quote or quote.rfq_id != rfq.id:
                    db.rollback()
                    raise HTTPException(status_code=404, detail="Quote not found")

                quote_status = (quote.status or "").strip().lower()
                if quote_status == "awarded":
                    db.rollback()
                    raise HTTPException(status_code=400, detail="This quotation has already been awarded.")
                if quote_status in {"rejected", "cancelled", "withdrawn"}:
                    db.rollback()
                    raise HTTPException(status_code=400, detail=f"Quotation in status '{quote.status}' cannot be awarded.")

                _excluded = {"rejected", "cancelled", "withdrawn", "draft"}
                _vendor_quotes = (
                    db.query(Quote)
                    .filter(Quote.rfq_id == rfq.id, Quote.vendor_id == quote.vendor_id)
                    .all()
                )
                _active_vendor_quotes = [
                    q for q in _vendor_quotes
                    if (q.status or "").strip().lower() not in _excluded
                ]
                if _active_vendor_quotes:
                    def _q_key(q):
                        ca = q.created_at
                        ts = ca.timestamp() if (ca and ca.tzinfo) else (ca.replace(tzinfo=timezone.utc).timestamp() if ca else 0.0)
                        return (ts, q.id)
                    _latest = max(_active_vendor_quotes, key=_q_key)
                    if _latest.id != quote.id:
                        db.rollback()
                        raise HTTPException(
                            status_code=400,
                            detail=f"This quotation has been superseded by newer revision {_latest.quote_number}. Award the latest quotation instead.",
                        )

                award_err = _get_rfq_award_rejection_reason(rfq, requirement)
                if award_err:
                    db.rollback()
                    raise HTTPException(status_code=400, detail=award_err)

                existing_po_for_quote = db.query(PurchaseOrder.id).filter(PurchaseOrder.quote_id == quote.id).first()
                if existing_po_for_quote:
                    db.rollback()
                    raise HTTPException(status_code=400, detail="This quotation has already been awarded.")

                existing_active_po_for_rfq = (
                    db.query(PurchaseOrder.id)
                    .filter(
                        PurchaseOrder.rfq_id == rfq.id,
                        func.lower(PurchaseOrder.status) != "cancelled",
                    )
                    .first()
                )
                if existing_active_po_for_rfq:
                    db.rollback()
                    raise HTTPException(status_code=400, detail="A Purchase Order has already been issued for this RFQ.")

                project = db.query(Project).filter(Project.id == requirement.project_id).first()
                if not project:
                    db.rollback()
                    raise HTTPException(status_code=404, detail="Linked project not found")

                # Builder-configured approval policy (integer paise). Admin may act on behalf
                # of the builder for operational recovery, but the approval is always recorded.
                org = db.query(Organization).filter(Organization.id == rfq.org_id).first()
                total_paise = int(quote.total_paise or 0)
                required_approvals, auto_limit, second_limit = _approval_requirement_for_org(org, total_paise)
                if required_approvals > 0 and user.role not in {"approver", "admin", "platform_admin"}:
                    db.rollback()
                    raise HTTPException(
                        status_code=status.HTTP_403_FORBIDDEN,
                        detail=(
                            f"This purchase of ₹{total_paise / 100:,.2f} requires "
                            f"{required_approvals} authorized builder approver(s)."
                        ),
                    )

                now_utc = datetime.now(timezone.utc)
                rfq_updated = (
                    db.query(RFQ)
                    .filter(
                        RFQ.id == rfq.id,
                        func.lower(RFQ.status).in_(list(_OPEN_RFQ_STATUSES)),
                    )
                    .update({"status": "awarded", "updated_at": now_utc}, synchronize_session=False)
                )
                quote_updated = (
                    db.query(Quote)
                    .filter(
                        Quote.id == quote.id,
                        func.lower(Quote.status) != "awarded",
                    )
                    .update({"status": "awarded", "updated_at": now_utc}, synchronize_session=False)
                )
                req_updated = (
                    db.query(Requirement)
                    .filter(
                        Requirement.id == requirement.id,
                        func.lower(Requirement.status).notin_(["awarded", "closed", "cancelled"]),
                    )
                    .update({"status": "awarded", "updated_at": now_utc}, synchronize_session=False)
                )
                if rfq_updated != 1 or quote_updated != 1 or req_updated != 1:
                    db.rollback()
                    raise HTTPException(
                        status_code=400,
                        detail="This RFQ or quotation is no longer eligible to be awarded.",
                    )

                po_number = generate_po_number(db)

                new_po = PurchaseOrder(
                    org_id=rfq.org_id,
                    project_id=project.id,
                    rfq_id=rfq.id,
                    quote_id=quote.id,
                    vendor_id=quote.vendor_id,
                    po_number=po_number,
                    status=("issued" if required_approvals <= 1 else "pending_approval"),
                    approval_status=("not_required" if required_approvals == 0 else ("approved" if required_approvals == 1 else "pending")),
                    required_approvals=required_approvals,
                    revision=1,
                    subtotal_paise=quote.subtotal_paise,
                    tax_paise=quote.tax_paise,
                    delivery_paise=quote.delivery_paise,
                    total_paise=quote.total_paise,
                    delivery_date=requirement.delivery_date,
                    delivery_address=requirement.delivery_address,
                    payment_terms=quote.payment_terms,
                    notes=req.notes or quote.notes,
                    created_by=user.id
                )
                db.add(new_po)
                db.flush()
                new_po.pdf_url = f"/api/v1/procurement/purchase-orders/{new_po.id}/pdf"

                quote_items = db.query(QuoteLineItem).filter(QuoteLineItem.quote_id == quote.id).all()
                for qi in quote_items:
                    db.add(
                        PurchaseOrderItem(
                            purchase_order_id=new_po.id,
                            quote_line_item_id=qi.id,
                            material_name=qi.material_name,
                            quantity=qi.quantity,
                            unit=qi.unit,
                            unit_price_paise=qi.unit_price_paise,
                            tax_rate_bps=qi.tax_rate_bps,
                            tax_basis_paise=qi.tax_basis_paise,
                            tax_source=qi.tax_source,
                            tax_notes=qi.tax_notes,
                            tax_paise=qi.tax_paise,
                            total_paise=qi.total_paise,
                            material_id=getattr(qi, "material_id", None),
                            brand_id=getattr(qi, "brand_id", None),
                            product_id=getattr(qi, "product_id", None),
                            product_variant_id=getattr(qi, "product_variant_id", None),
                            orderable_variant_id=getattr(qi, "orderable_variant_id", None),
                            selected_product_label=getattr(qi, "selected_product_label", None),
                            selected_variant_label=getattr(qi, "selected_variant_label", None),
                        )
                    )
                db.flush()

                if required_approvals >= 1:
                    db.add(
                        PurchaseOrderApproval(
                            purchase_order_id=new_po.id,
                            approver_user_id=user.id,
                            approval_level=1,
                            decision="approved",
                            reason=(req.notes or "Award approval"),
                        )
                    )
                db.flush()

                snapshot = _po_snapshot(db, new_po)
                db.add(
                    PurchaseOrderRevision(
                        purchase_order_id=new_po.id,
                        revision_number=1,
                        status=("approved" if new_po.status == "issued" else "pending_approval"),
                        reason="Initial issue",
                        snapshot_json=json.dumps(snapshot, default=str),
                        created_by=user.id,
                        approved_by=(user.id if new_po.status == "issued" else None),
                        approved_at=(now_utc if new_po.status == "issued" else None),
                    )
                )
                db.flush()

                po_result = {
                    "id": new_po.id,
                    "po_number": new_po.po_number,
                    "vendor_id": new_po.vendor_id,
                    "pdf_url": new_po.pdf_url,
                    "total_paise": new_po.total_paise,
                    "status": new_po.status,
                    "approval_status": new_po.approval_status,
                    "required_approvals": required_approvals,
                    "requires_second_approval": required_approvals >= 2,
                    "revision": 1,
                }
                db.commit()
                break
            except HTTPException:
                raise
            except IntegrityError as exc:
                db.rollback()
                if _is_unique_violation(exc, ("uq_purchase_orders_quote_id", "purchase_orders.quote_id", "(quote_id)")):
                    raise HTTPException(status_code=400, detail="This quotation has already been awarded.")
                if _is_unique_violation(exc, ("po_number", "ix_purchase_orders_po_number")):
                    if attempt < max_attempts - 1:
                        continue
                    raise HTTPException(
                        status_code=409,
                        detail="Could not issue Purchase Order due to a concurrent numbering conflict. Please retry.",
                    )
                raise
            except Exception:
                db.rollback()
                raise

    log_audit_event(
        db,
        ("QUOTE_AWARDED_PO_ISSUED" if po_result.get("status") == "issued" else "QUOTE_AWARDED_PO_PENDING_APPROVAL"),
        "purchase_order",
        po_result["id"],
        user=user,
        details={
            "po_number": po_result["po_number"],
            "total_paise": po_result["total_paise"],
            "required_approvals": po_result.get("required_approvals"),
        },
    )

    committed_po = db.query(PurchaseOrder).filter(PurchaseOrder.id == po_result["id"]).first()
    if committed_po and committed_po.status == "issued":
        po_rfq = db.query(RFQ).filter(RFQ.id == committed_po.rfq_id).first()
        po_req = db.query(Requirement).filter(Requirement.id == po_rfq.requirement_id).first() if po_rfq else None
        emit_integration_event_best_effort(
            db,
            org_id=committed_po.org_id,
            event_type="purchase_order.created",
            entity_type="purchase_order",
            entity_id=committed_po.id,
            rfq=po_rfq,
            req_obj=po_req,
            po=committed_po,
        )
        vendor_notification = _notify_vendor_purchase_order_issued(db, committed_po, po_rfq)
    else:
        vendor_notification = None

    return {
        "status": "success",
        "po_id": po_result["id"],
        "po_number": po_result["po_number"],
        "vendor_id": po_result["vendor_id"],
        "pdf_url": po_result["pdf_url"],
        "total_paise": po_result["total_paise"],
        "total_inr": f"₹{po_result['total_paise'] / 100:,.2f}",
        "po_status": po_result.get("status"),
        "approval_status": po_result.get("approval_status"),
        "required_approvals": po_result.get("required_approvals"),
        "requires_second_approval": po_result.get("requires_second_approval", False),
        "revision": po_result.get("revision", 1),
        "vendor_notification": vendor_notification,
    }

_PO_ALLOWED_TRANSITIONS = {
    "pending_approval": set(),
    "issued": {"acknowledged", "part_delivered", "delivered", "cancelled"},
    "acknowledged": {"part_delivered", "delivered", "cancelled"},
    "part_delivered": {"delivered"},
    "delivered": set(),
    "cancelled": set(),
}


@router.post("/purchase-orders/{po_id}/approvals")
def approve_purchase_order(
    po_id: str,
    req: POApprovalRequest,
    user: User = Depends(require_roles("approver", "admin")),
    db: Session = Depends(get_db),
):
    """Record a distinct builder approver's decision on a pending PO.

    A PO above the second threshold requires two distinct approvers. The same user
    cannot satisfy both approval slots.
    """
    with _quote_submit_lock:
        po = _resolve_accessible_po(db, po_id, user, for_update=True)
        if (po.status or "").lower() != "pending_approval":
            raise HTTPException(status_code=400, detail="This Purchase Order is not awaiting approval.")
        if po.org_id != user.org_id and user.role not in {"admin", "platform_admin"}:
            raise HTTPException(status_code=403, detail="Access denied to this Purchase Order")

        existing = (
            db.query(PurchaseOrderApproval)
            .filter(PurchaseOrderApproval.purchase_order_id == po.id, PurchaseOrderApproval.approver_user_id == user.id)
            .first()
        )
        if existing:
            raise HTTPException(status_code=400, detail="You have already recorded an approval for this Purchase Order.")

        approved_count = (
            db.query(PurchaseOrderApproval)
            .filter(PurchaseOrderApproval.purchase_order_id == po.id, PurchaseOrderApproval.decision == "approved")
            .count()
        )
        if approved_count >= int(po.required_approvals or 0):
            raise HTTPException(status_code=400, detail="This Purchase Order already has the required approvals.")

        now_utc = datetime.now(timezone.utc)
        db.add(
            PurchaseOrderApproval(
                purchase_order_id=po.id,
                approver_user_id=user.id,
                approval_level=approved_count + 1,
                decision="approved",
                reason=(req.reason or "").strip()[:2000] or None,
            )
        )
        db.flush()
        approved_count += 1

        issued = approved_count >= int(po.required_approvals or 0)
        if issued:
            po.status = "issued"
            po.approval_status = "approved"
            revision = (
                db.query(PurchaseOrderRevision)
                .filter(PurchaseOrderRevision.purchase_order_id == po.id, PurchaseOrderRevision.revision_number == po.revision)
                .first()
            )
            if revision:
                revision.status = "approved"
                revision.approved_by = user.id
                revision.approved_at = now_utc
                try:
                    snap = json.loads(revision.snapshot_json)
                    snap["status"] = "issued"
                    revision.snapshot_json = json.dumps(snap, default=str)
                except Exception:
                    pass

        db.commit()
        db.refresh(po)

    log_audit_event(
        db,
        ("PURCHASE_ORDER_APPROVED" if issued else "PURCHASE_ORDER_APPROVAL_RECORDED"),
        "purchase_order",
        po.id,
        user=user,
        details={"approval_level": approved_count, "required_approvals": po.required_approvals, "issued": issued},
    )

    if issued:
        po_rfq = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
        po_req = db.query(Requirement).filter(Requirement.id == po_rfq.requirement_id).first() if po_rfq else None
        emit_integration_event_best_effort(
            db,
            org_id=po.org_id,
            event_type="purchase_order.created",
            entity_type="purchase_order",
            entity_id=po.id,
            rfq=po_rfq,
            req_obj=po_req,
            po=po,
        )
        vendor_notification = _notify_vendor_purchase_order_issued(db, po, po_rfq)
    else:
        vendor_notification = None

    return {
        "status": "success",
        "po_id": po.id,
        "po_status": po.status,
        "approval_status": po.approval_status,
        "approvals_recorded": approved_count,
        "required_approvals": int(po.required_approvals or 0),
        "issued": issued,
        "vendor_notification": vendor_notification,
    }


@router.get("/purchase-orders/{po_id}/approvals")
def list_purchase_order_approvals(po_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    po = _resolve_accessible_po(db, po_id, user)
    rows = (
        db.query(PurchaseOrderApproval)
        .filter(PurchaseOrderApproval.purchase_order_id == po.id)
        .order_by(PurchaseOrderApproval.approval_level.asc())
        .all()
    )
    return {
        "po_id": po.id,
        "required_approvals": int(po.required_approvals or 0),
        "approval_status": po.approval_status,
        "approvals": [
            {
                "id": r.id,
                "approver_user_id": r.approver_user_id,
                "approval_level": r.approval_level,
                "decision": r.decision,
                "reason": r.reason,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows
        ],
    }


@router.post("/purchase-orders/{po_id}/revisions")
def revise_purchase_order(
    po_id: str,
    req: PORevisionRequest,
    user: User = Depends(require_roles("approver", "admin")),
    db: Session = Depends(get_db),
):
    """Create an approved, numbered PO revision. The prior revision snapshot is preserved."""
    reason = (req.reason or "").strip()
    if not reason:
        raise HTTPException(status_code=400, detail="A revision reason is required.")

    with _quote_submit_lock:
        po = _resolve_accessible_po(db, po_id, user, for_update=True)
        if (po.status or "").lower() in {"cancelled", "delivered"}:
            raise HTTPException(status_code=400, detail=f"Cannot revise a {po.status} Purchase Order.")

        if req.delivery_address is not None:
            po.delivery_address = req.delivery_address.strip()
        if req.delivery_date is not None:
            po.delivery_date = req.delivery_date
        if req.expected_delivery_date is not None:
            po.expected_delivery_date = req.expected_delivery_date
        if req.payment_terms is not None:
            po.payment_terms = req.payment_terms.strip()
        if req.notes is not None:
            po.notes = req.notes.strip()

        if req.items:
            for line in req.items:
                item = (
                    db.query(PurchaseOrderItem)
                    .filter(PurchaseOrderItem.id == line.purchase_order_item_id, PurchaseOrderItem.purchase_order_id == po.id)
                    .first()
                )
                if not item:
                    raise HTTPException(status_code=400, detail=f"PO line item '{line.purchase_order_item_id}' not found on this PO.")
                if line.quantity is not None:
                    if line.quantity < 1:
                        raise HTTPException(status_code=400, detail="Revised quantity must be at least 1.")
                    item.quantity = line.quantity
                if line.unit_price_paise is not None:
                    if line.unit_price_paise < 0:
                        raise HTTPException(status_code=400, detail="Revised unit price cannot be negative.")
                    item.unit_price_paise = line.unit_price_paise
                base = int(item.quantity) * int(item.unit_price_paise)
                tax = (base * int(item.tax_rate_bps or 0)) // 10000
                item.tax_basis_paise = base
                item.tax_paise = tax
                item.total_paise = base + tax

            db.flush()
            all_items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
            po.subtotal_paise = sum(int(i.quantity) * int(i.unit_price_paise) for i in all_items)
            po.tax_paise = sum(int(i.tax_paise or 0) for i in all_items)
            po.total_paise = int(po.subtotal_paise) + int(po.tax_paise) + int(po.delivery_paise or 0)

        now_utc = datetime.now(timezone.utc)
        po.revision = int(po.revision or 1) + 1
        db.flush()
        snapshot = _po_snapshot(db, po)
        revision = PurchaseOrderRevision(
            purchase_order_id=po.id,
            revision_number=po.revision,
            status="approved",
            reason=reason[:2000],
            snapshot_json=json.dumps(snapshot, default=str),
            created_by=user.id,
            approved_by=user.id,
            approved_at=now_utc,
        )
        db.add(revision)
        db.commit()
        db.refresh(revision)
        db.refresh(po)

    log_audit_event(
        db,
        "PURCHASE_ORDER_REVISED",
        "purchase_order",
        po.id,
        user=user,
        details={"revision": po.revision, "reason": reason, "total_paise": int(po.total_paise or 0)},
    )
    return {
        "status": "success",
        "po_id": po.id,
        "po_number": po.po_number,
        "revision": po.revision,
        "revision_id": revision.id,
        "total_paise": int(po.total_paise or 0),
        "total_inr": f"₹{int(po.total_paise or 0) / 100:,.2f}",
    }


@router.get("/purchase-orders/{po_id}/revisions")
def list_purchase_order_revisions(po_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    po = _resolve_accessible_po(db, po_id, user)
    rows = (
        db.query(PurchaseOrderRevision)
        .filter(PurchaseOrderRevision.purchase_order_id == po.id)
        .order_by(PurchaseOrderRevision.revision_number.asc())
        .all()
    )
    return {
        "po_id": po.id,
        "current_revision": int(po.revision or 1),
        "revisions": [
            {
                "id": r.id,
                "revision_number": r.revision_number,
                "status": r.status,
                "reason": r.reason,
                "snapshot": json.loads(r.snapshot_json) if r.snapshot_json else None,
                "created_by": r.created_by,
                "approved_by": r.approved_by,
                "approved_at": r.approved_at.isoformat() if r.approved_at else None,
                "created_at": r.created_at.isoformat() if r.created_at else None,
            }
            for r in rows
        ],
    }


def _pdf_escape(value: str) -> str:
    return str(value).replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _build_po_pdf_bytes(lines: list[str]) -> bytes:
    content = "BT\n/F1 9 Tf\n40 800 Td\n12 TL\n"
    for line in lines:
        content += f"({_pdf_escape(line)}) Tj\nT*\n"
    content += "ET"
    stream = content.encode("utf-8")
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        b"<< /Length " + str(len(stream)).encode("ascii") + b" >>\nstream\n" + stream + b"\nendstream",
    ]
    out = bytearray(b"%PDF-1.4\n")
    offsets = []
    for index, body in enumerate(objects, start=1):
        offsets.append(len(out))
        out += f"{index} 0 obj\n".encode("ascii") + body + b"\nendobj\n"
    xref_offset = len(out)
    out += f"xref\n0 {len(objects) + 1}\n".encode("ascii")
    out += b"0000000000 65535 f \n"
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode("ascii")
    out += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n".encode("ascii")
    return bytes(out)


@router.get("/purchase-orders/{po_id}/pdf")
def download_purchase_order_pdf(po_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    po = _resolve_accessible_po(db, po_id, user)
    vendor = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
    project = db.query(Project).filter(Project.id == po.project_id).first()
    items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
    lines = [
        "CONNECT AND BUILDS — PURCHASE ORDER",
        f"PO Number: {po.po_number}    Revision: {po.revision}    Status: {po.status}",
        f"Project: {project.name if project else 'Direct Order'} ({project.project_code if project else ''})",
        f"Supplier: {vendor.name if vendor else 'Supplier'}",
        f"Delivery address: {po.delivery_address}",
        f"Payment terms: {po.payment_terms or '-'}",
        "",
        "Material | Qty | Unit | Unit price (INR) | Tax | Line total (INR)",
    ]
    for item in items:
        lines.append(
            f"{item.material_name} | {item.quantity} | {item.unit} | "
            f"{int(item.unit_price_paise) / 100:,.2f} | {int(item.tax_rate_bps) / 100:.2f}% | "
            f"{int(item.total_paise) / 100:,.2f}"
        )
    lines += [
        "",
        f"Subtotal: INR {int(po.subtotal_paise) / 100:,.2f}",
        f"Tax: INR {int(po.tax_paise) / 100:,.2f}",
        f"Delivery: INR {int(po.delivery_paise) / 100:,.2f}",
        f"Total: INR {int(po.total_paise) / 100:,.2f}",
        "",
        "This document is generated by Connect and Builds. Commercial ownership is governed by the platform policy in force.",
    ]
    pdf = _build_po_pdf_bytes(lines)
    return Response(
        content=pdf,
        media_type="application/pdf",
        headers={"Content-Disposition": f'attachment; filename="{po.po_number}.pdf"'},
    )


def _resolve_accessible_po(db: Session, po_id: str, user: User, for_update: bool = False) -> PurchaseOrder:
    q = db.query(PurchaseOrder).filter(or_(PurchaseOrder.id == po_id, PurchaseOrder.po_number == po_id))
    if for_update and db.bind and db.bind.dialect.name == "postgresql":
        q = q.with_for_update()
    po = q.first()
    if not po:
        raise HTTPException(status_code=404, detail="Purchase order not found")
    if user.role in ["platform_admin", "admin"]:
        return po
    if _is_vendor_user(user):
        vnd = _resolve_vendor_for_user(db, user)
        if not vnd or po.vendor_id != vnd.id:
            raise HTTPException(status_code=403, detail="Access denied to this Purchase Order")
        return po
    if po.org_id != user.org_id:
        raise HTTPException(status_code=403, detail="Access denied to this Purchase Order")
    return po


def _po_item_receipt_totals(db: Session, po_id: str) -> dict[str, dict[str, int]]:
    rows = (
        db.query(
            GoodsReceiptItem.purchase_order_item_id,
            func.coalesce(func.sum(GoodsReceiptItem.received_qty), 0),
            func.coalesce(func.sum(GoodsReceiptItem.accepted_qty), 0),
            func.coalesce(func.sum(GoodsReceiptItem.rejected_qty), 0),
            func.coalesce(func.sum(GoodsReceiptItem.damaged_qty), 0),
        )
        .join(GoodsReceiptNote, GoodsReceiptNote.id == GoodsReceiptItem.grn_id)
        .filter(GoodsReceiptNote.purchase_order_id == po_id)
        .group_by(GoodsReceiptItem.purchase_order_item_id)
        .all()
    )
    return {
        poi_id: {
            "received_qty": int(rec or 0),
            "accepted_qty": int(acc or 0),
            "rejected_qty": int(rej or 0),
            "damaged_qty": int(dmg or 0),
        }
        for poi_id, rec, acc, rej, dmg in rows
    }


@router.get("/purchase-orders")
def list_purchase_orders(user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    q = db.query(PurchaseOrder)
    if user.role in ["platform_admin", "admin"]:
        pass
    elif _is_vendor_user(user):
        vnd = _resolve_vendor_for_user(db, user)
        if not vnd:
            return []
        q = q.filter(PurchaseOrder.vendor_id == vnd.id)
    else:
        q = q.filter(PurchaseOrder.org_id == user.org_id)

    pos = q.order_by(PurchaseOrder.created_at.desc()).all()
    results = []
    for po in pos:
        v = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
        proj = db.query(Project).filter(Project.id == po.project_id).first()
        rfq_obj = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
        grn_count = db.query(GoodsReceiptNote).filter(GoodsReceiptNote.purchase_order_id == po.id).count()
        inv_count = db.query(POInvoice).filter(POInvoice.purchase_order_id == po.id).count()
        paid_paise = int(
            db.query(func.coalesce(func.sum(POPayment.amount_paise), 0))
            .filter(POPayment.purchase_order_id == po.id)
            .scalar()
            or 0
        )
        results.append({
            "id": po.id,
            "po_number": po.po_number,
            "rfq_id": po.rfq_id,
            "rfq_number": rfq_obj.rfq_number if rfq_obj else None,
            "project_id": po.project_id,
            "project_name": proj.name if proj else "Direct Order",
            "project_code": proj.project_code if proj else "",
            "vendor_id": po.vendor_id,
            "vendor_name": v.name if v else "Unknown",
            "vendor_town": v.town if v else "",
            "status": po.status,
            "total_paise": po.total_paise,
            "total_inr": f"₹{po.total_paise / 100:,.2f}",
            "paid_paise": paid_paise,
            "paid_inr": f"₹{paid_paise / 100:,.2f}",
            "grns_count": grn_count,
            "invoices_count": inv_count,
            "delivery_address": po.delivery_address,
            "delivery_date": po.delivery_date.isoformat() if po.delivery_date else None,
            "expected_delivery_date": po.expected_delivery_date.isoformat() if po.expected_delivery_date else None,
            "delivery_schedule_notes": po.delivery_schedule_notes,
            "acknowledged_at": po.acknowledged_at.isoformat() if po.acknowledged_at else None,
            "pdf_url": po.pdf_url or f"/api/v1/procurement/purchase-orders/{po.id}/pdf",
            "created_at": po.created_at.isoformat()
        })
    return results


@router.get("/purchase-orders/{po_id}")
def get_po_detail(po_id: str, user: User = Depends(get_current_user), db: Session = Depends(get_db)):
    po = _resolve_accessible_po(db, po_id, user)
    v = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
    proj = db.query(Project).filter(Project.id == po.project_id).first()
    rfq_obj = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
    items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
    totals_map = _po_item_receipt_totals(db, po.id)

    grns = (
        db.query(GoodsReceiptNote)
        .filter(GoodsReceiptNote.purchase_order_id == po.id)
        .order_by(GoodsReceiptNote.received_at.desc())
        .all()
    )
    grn_list = []
    for g in grns:
        g_items = db.query(GoodsReceiptItem).filter(GoodsReceiptItem.grn_id == g.id).all()
        grn_list.append({
            "id": g.id,
            "grn_number": g.grn_number,
            "delivery_challan_no": g.delivery_challan_no,
            "received_by": g.received_by,
            "received_at": g.received_at.isoformat() if g.received_at else None,
            "notes": g.notes,
            "items": [
                {
                    "id": gi.id,
                    "purchase_order_item_id": gi.purchase_order_item_id,
                    "received_qty": gi.received_qty,
                    "accepted_qty": gi.accepted_qty,
                    "rejected_qty": gi.rejected_qty,
                    "damaged_qty": gi.damaged_qty,
                    "remarks": gi.remarks,
                }
                for gi in g_items
            ],
        })

    invs = (
        db.query(POInvoice)
        .filter(POInvoice.purchase_order_id == po.id)
        .order_by(POInvoice.created_at.desc())
        .all()
    )
    pays = (
        db.query(POPayment)
        .filter(POPayment.purchase_order_id == po.id)
        .order_by(POPayment.paid_at.desc())
        .all()
    )
    paid_paise = sum(int(p.amount_paise or 0) for p in pays)
    invoiced_paise = sum(int(i.amount_paise or 0) for i in invs if i.status != "rejected")

    return {
        "id": po.id,
        "po_number": po.po_number,
        "rfq_id": po.rfq_id,
        "rfq_number": rfq_obj.rfq_number if rfq_obj else None,
        "project_id": po.project_id,
        "project_name": proj.name if proj else "Direct Order",
        "project_code": proj.project_code if proj else "",
        "vendor": {
            "id": v.id if v else "",
            "name": v.name if v else "Unknown",
            "phone": v.phone if v else "",
            "address": v.address if v else "",
            "town": v.town if v else "",
        },
        "status": po.status,
        "approval_status": po.approval_status,
        "required_approvals": int(po.required_approvals or 0),
        "revision": int(po.revision or 1),
        "subtotal_paise": po.subtotal_paise,
        "tax_paise": po.tax_paise,
        "delivery_paise": po.delivery_paise,
        "total_paise": po.total_paise,
        "total_inr": f"₹{po.total_paise / 100:,.2f}",
        "delivery_address": po.delivery_address,
        "delivery_date": po.delivery_date.isoformat() if po.delivery_date else None,
        "expected_delivery_date": po.expected_delivery_date.isoformat() if po.expected_delivery_date else None,
        "delivery_schedule_notes": po.delivery_schedule_notes,
        "acknowledged_at": po.acknowledged_at.isoformat() if po.acknowledged_at else None,
        "cancelled_at": po.cancelled_at.isoformat() if po.cancelled_at else None,
        "cancellation_reason": po.cancellation_reason,
        "payment_terms": po.payment_terms,
        "notes": po.notes,
        "pdf_url": po.pdf_url or f"/api/v1/procurement/purchase-orders/{po.id}/pdf",
        "created_at": po.created_at.isoformat(),
        "items": [
            {
                "id": it.id,
                "material_id": getattr(it, "material_id", None),
                "material_name": it.material_name,
                "quantity": it.quantity,
                "unit": it.unit,
                "unit_price_paise": it.unit_price_paise,
                "unit_price_inr": f"₹{it.unit_price_paise / 100:,.2f}",
                "tax_rate": f"{it.tax_rate_bps / 100.0}%",
                "total_paise": it.total_paise,
                "total_inr": f"₹{it.total_paise / 100:,.2f}",
                "brand_id": getattr(it, "brand_id", None),
                "product_id": getattr(it, "product_id", None),
                "product_variant_id": getattr(it, "product_variant_id", None),
                "orderable_variant_id": getattr(it, "orderable_variant_id", None),
                "selected_product_label": getattr(it, "selected_product_label", None),
                "selected_variant_label": getattr(it, "selected_variant_label", None),
                "received_qty": totals_map.get(it.id, {}).get("received_qty", 0),
                "accepted_qty": totals_map.get(it.id, {}).get("accepted_qty", 0),
                "rejected_qty": totals_map.get(it.id, {}).get("rejected_qty", 0),
                "damaged_qty": totals_map.get(it.id, {}).get("damaged_qty", 0),
                "remaining_qty": max(0, int(it.quantity) - totals_map.get(it.id, {}).get("accepted_qty", 0)),
            }
            for it in items
        ],
        "grns": grn_list,
        "approvals": [
            {
                "id": ap.id,
                "approver_user_id": ap.approver_user_id,
                "approval_level": ap.approval_level,
                "decision": ap.decision,
                "reason": ap.reason,
                "created_at": ap.created_at.isoformat() if ap.created_at else None,
            }
            for ap in db.query(PurchaseOrderApproval)
            .filter(PurchaseOrderApproval.purchase_order_id == po.id)
            .order_by(PurchaseOrderApproval.approval_level.asc())
            .all()
        ],
        "revisions": [
            {
                "id": rv.id,
                "revision_number": rv.revision_number,
                "status": rv.status,
                "reason": rv.reason,
                "created_at": rv.created_at.isoformat() if rv.created_at else None,
            }
            for rv in db.query(PurchaseOrderRevision)
            .filter(PurchaseOrderRevision.purchase_order_id == po.id)
            .order_by(PurchaseOrderRevision.revision_number.asc())
            .all()
        ],
        "invoices": [
            {
                "id": inv.id,
                "invoice_number": inv.invoice_number,
                "invoice_date": inv.invoice_date.isoformat() if inv.invoice_date else None,
                "amount_paise": inv.amount_paise,
                "amount_inr": f"₹{inv.amount_paise / 100:,.2f}",
                "status": inv.status,
                "notes": inv.notes,
                "reviewed_at": inv.reviewed_at.isoformat() if inv.reviewed_at else None,
                "created_at": inv.created_at.isoformat(),
            }
            for inv in invs
        ],
        "payments": [
            {
                "id": pay.id,
                "invoice_id": pay.invoice_id,
                "payment_reference": pay.payment_reference,
                "payment_mode": pay.payment_mode,
                "amount_paise": pay.amount_paise,
                "amount_inr": f"₹{pay.amount_paise / 100:,.2f}",
                "paid_at": pay.paid_at.isoformat() if pay.paid_at else None,
                "notes": pay.notes,
            }
            for pay in pays
        ],
        "financial_summary": {
            "total_paise": po.total_paise,
            "invoiced_paise": invoiced_paise,
            "paid_paise": paid_paise,
            "balance_paise": max(0, int(po.total_paise) - paid_paise),
        },
    }


@router.post("/purchase-orders/{po_id}/acknowledge")
def acknowledge_po(
    po_id: str,
    req: AcknowledgePORequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    po = _resolve_accessible_po(db, po_id, user, for_update=True)
    if not _is_vendor_user(user) and user.role not in ["platform_admin", "admin"]:
        raise HTTPException(status_code=403, detail="Only the awarded vendor or an admin can acknowledge this PO.")

    cur_status = (po.status or "").strip().lower()
    if cur_status not in {"issued", "acknowledged"}:
        raise HTTPException(
            status_code=400,
            detail=f"Cannot acknowledge or reschedule a PO in '{cur_status}' status.",
        )

    now = datetime.now(timezone.utc)
    if cur_status == "issued":
        po.status = "acknowledged"
        po.acknowledged_at = now
        po.acknowledged_by = user.id
    if req.expected_delivery_date is not None:
        po.expected_delivery_date = req.expected_delivery_date
    if req.delivery_schedule_notes is not None:
        po.delivery_schedule_notes = req.delivery_schedule_notes.strip() or None
    if req.notes:
        po.notes = req.notes.strip()
    po.updated_at = now
    db.commit()

    log_audit_event(
        db,
        "PO_ACKNOWLEDGED",
        "purchase_order",
        po.id,
        user=user,
        org_id=po.org_id,
        details={
            "po_number": po.po_number,
            "expected_delivery_date": po.expected_delivery_date.isoformat() if po.expected_delivery_date else None,
        },
    )
    po_rfq = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
    po_req = db.query(Requirement).filter(Requirement.id == po_rfq.requirement_id).first() if po_rfq else None
    emit_integration_event_best_effort(
        db,
        org_id=po.org_id,
        event_type="purchase_order.status_updated",
        entity_type="purchase_order",
        entity_id=po.id,
        rfq=po_rfq,
        req_obj=po_req,
        po=po,
        extra_data={"previous_status": cur_status, "new_status": po.status},
    )
    return {
        "status": "success",
        "id": po.id,
        "po_number": po.po_number,
        "po_status": po.status,
        "acknowledged_at": po.acknowledged_at.isoformat() if po.acknowledged_at else None,
        "expected_delivery_date": po.expected_delivery_date.isoformat() if po.expected_delivery_date else None,
        "delivery_schedule_notes": po.delivery_schedule_notes,
    }


@router.patch("/purchase-orders/{po_id}/status")
def update_po_status(
    po_id: str,
    req: UpdatePOStatusRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db)
):
    po = _resolve_accessible_po(db, po_id, user, for_update=True)
    next_status = (req.status or "").strip().lower()
    cur_status = (po.status or "").strip().lower()

    allowed_next = _PO_ALLOWED_TRANSITIONS.get(cur_status, set())
    if next_status not in allowed_next:
        raise HTTPException(
            status_code=400,
            detail=f"Invalid monotonic transition from '{cur_status}' to '{next_status}'. Allowed next states: {sorted(list(allowed_next))}",
        )

    if _is_vendor_user(user):
        if next_status != "acknowledged":
            raise HTTPException(
                status_code=403,
                detail="Vendors can only acknowledge an issued Purchase Order. Delivery acceptance/cancellation must be confirmed by the builder.",
            )
    elif user.role not in ["buyer", "approver", "admin", "platform_admin"]:
        raise HTTPException(status_code=403, detail="Not authorized to update Purchase Order status.")

    now = datetime.now(timezone.utc)
    po.status = next_status
    if next_status == "acknowledged":
        po.acknowledged_at = po.acknowledged_at or now
        po.acknowledged_by = po.acknowledged_by or user.id
        if req.expected_delivery_date is not None:
            po.expected_delivery_date = req.expected_delivery_date
        if req.delivery_schedule_notes is not None:
            po.delivery_schedule_notes = req.delivery_schedule_notes.strip() or None
    elif next_status == "cancelled":
        po.cancelled_at = now
        if req.notes:
            po.cancellation_reason = req.notes.strip()
    if req.notes and next_status != "cancelled":
        po.notes = req.notes.strip()
    po.updated_at = now
    db.commit()

    log_audit_event(db, "PO_STATUS_UPDATED", "purchase_order", po.id, user=user, org_id=po.org_id, details={"previous_status": cur_status, "new_status": next_status, "notes": req.notes})
    po_rfq = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
    po_req = db.query(Requirement).filter(Requirement.id == po_rfq.requirement_id).first() if po_rfq else None
    emit_integration_event_best_effort(
        db,
        org_id=po.org_id,
        event_type="purchase_order.status_updated",
        entity_type="purchase_order",
        entity_id=po.id,
        rfq=po_rfq,
        req_obj=po_req,
        po=po,
        extra_data={"previous_status": cur_status, "new_status": po.status},
    )

    return {"status": "success", "id": po.id, "po_number": po.po_number, "new_status": po.status}


@router.post("/purchase-orders/{po_id}/grn")
def create_po_grn(
    po_id: str,
    req: CreateGRNRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    po = _resolve_accessible_po(db, po_id, user, for_update=True)
    cur_status = (po.status or "").strip().lower()
    if cur_status not in {"issued", "acknowledged", "part_delivered"}:
        raise HTTPException(status_code=400, detail=f"Cannot record GRN when PO is in '{cur_status}' status.")
    if not req.items:
        raise HTTPException(status_code=400, detail="At least one receipt line item is required.")

    po_items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
    po_item_map = {it.id: it for it in po_items}
    existing_totals = _po_item_receipt_totals(db, po.id)

    seen_item_ids = set()
    for line in req.items:
        if line.purchase_order_item_id in seen_item_ids:
            raise HTTPException(status_code=400, detail="Duplicate purchase_order_item_id within the same GRN is not allowed.")
        seen_item_ids.add(line.purchase_order_item_id)
        poi = po_item_map.get(line.purchase_order_item_id)
        if not poi:
            raise HTTPException(status_code=404, detail=f"PO line item '{line.purchase_order_item_id}' not found on this PO.")
        if line.received_qty <= 0 or line.accepted_qty < 0 or line.rejected_qty < 0 or line.damaged_qty < 0:
            raise HTTPException(status_code=400, detail="Receipt quantities must be valid non-negative integers with received_qty > 0.")
        if line.accepted_qty + line.rejected_qty + line.damaged_qty != line.received_qty:
            raise HTTPException(
                status_code=400,
                detail=f"Item '{poi.material_name}': accepted ({line.accepted_qty}) + rejected ({line.rejected_qty}) + damaged ({line.damaged_qty}) must equal received ({line.received_qty}).",
            )
        prev_accepted = existing_totals.get(poi.id, {}).get("accepted_qty", 0)
        if prev_accepted + line.accepted_qty > int(poi.quantity):
            raise HTTPException(
                status_code=400,
                detail=f"Over-receipt rejected for '{poi.material_name}': ordered {poi.quantity}, already accepted {prev_accepted}, attempted {line.accepted_qty}.",
            )

    grn_no = (req.grn_number or "").strip()
    if not grn_no:
        grn_no = _allocate_sequential_number(db, f"GRN-{po.po_number}-", GoodsReceiptNote.grn_number, width=3)

    now = datetime.now(timezone.utc)
    new_grn = GoodsReceiptNote(
        purchase_order_id=po.id,
        org_id=po.org_id,
        grn_number=grn_no,
        delivery_challan_no=req.delivery_challan_no.strip() if req.delivery_challan_no else None,
        received_by=user.id,
        received_at=now,
        notes=req.notes.strip() if req.notes else None,
    )
    try:
        with db.begin_nested():
            db.add(new_grn)
            db.flush()
            for line in req.items:
                db.add(
                    GoodsReceiptItem(
                        grn_id=new_grn.id,
                        purchase_order_item_id=line.purchase_order_item_id,
                        received_qty=line.received_qty,
                        accepted_qty=line.accepted_qty,
                        rejected_qty=line.rejected_qty,
                        damaged_qty=line.damaged_qty,
                        remarks=line.remarks.strip() if line.remarks else None,
                    )
                )
            db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail=f"GRN number '{grn_no}' already exists for this PO.")

    # Auto-compute whether all ordered items have now been accepted in full
    updated_totals = _po_item_receipt_totals(db, po.id)
    all_fulfilled = all(updated_totals.get(it.id, {}).get("accepted_qty", 0) >= int(it.quantity) for it in po_items)
    po.status = "delivered" if all_fulfilled else "part_delivered"
    po.updated_at = now
    db.commit()

    log_audit_event(
        db,
        "PO_GRN_RECORDED",
        "purchase_order",
        po.id,
        user=user,
        org_id=po.org_id,
        details={"grn_id": new_grn.id, "grn_number": grn_no, "new_po_status": po.status},
    )
    po_rfq = db.query(RFQ).filter(RFQ.id == po.rfq_id).first()
    po_req = db.query(Requirement).filter(Requirement.id == po_rfq.requirement_id).first() if po_rfq else None
    emit_integration_event_best_effort(
        db,
        org_id=po.org_id,
        event_type="purchase_order.status_updated",
        entity_type="purchase_order",
        entity_id=po.id,
        rfq=po_rfq,
        req_obj=po_req,
        po=po,
        extra_data={"previous_status": cur_status, "new_status": po.status, "grn_number": grn_no},
    )
    return {
        "status": "success",
        "grn_id": new_grn.id,
        "grn_number": grn_no,
        "po_status": po.status,
        "all_fulfilled": all_fulfilled,
    }


@router.post("/purchase-orders/{po_id}/invoices")
def submit_po_invoice(
    po_id: str,
    req: CreatePOInvoiceRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    po = _resolve_accessible_po(db, po_id, user, for_update=True)
    if (po.status or "").strip().lower() == "cancelled":
        raise HTTPException(status_code=400, detail="Cannot submit an invoice for a cancelled Purchase Order.")

    inv_no = (req.invoice_number or "").strip()
    if not inv_no:
        raise HTTPException(status_code=400, detail="invoice_number is required.")
    amt = req.amount_paise if req.amount_paise is not None else round((req.amount_inr or 0) * 100)
    if amt <= 0:
        raise HTTPException(status_code=400, detail="Invoice amount must be positive.")

    inv = POInvoice(
        purchase_order_id=po.id,
        vendor_id=po.vendor_id,
        invoice_number=inv_no,
        invoice_date=req.invoice_date,
        amount_paise=int(amt),
        status="submitted",
        submitted_by=user.id,
        notes=req.notes.strip() if req.notes else None,
    )
    try:
        with db.begin_nested():
            db.add(inv)
            db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail=f"Invoice number '{inv_no}' already exists on this PO.")

    db.commit()
    db.refresh(inv)
    log_audit_event(db, "PO_INVOICE_SUBMITTED", "po_invoice", inv.id, user=user, org_id=po.org_id, details={"invoice_number": inv_no, "amount_paise": amt})
    return {
        "id": inv.id,
        "invoice_number": inv.invoice_number,
        "amount_paise": inv.amount_paise,
        "amount_inr": f"₹{inv.amount_paise / 100:,.2f}",
        "status": inv.status,
    }


@router.post("/purchase-orders/{po_id}/invoices/{invoice_id}/review")
def review_po_invoice(
    po_id: str,
    invoice_id: str,
    req: ReviewPOInvoiceRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    po = _resolve_accessible_po(db, po_id, user, for_update=True)
    inv = db.query(POInvoice).filter(POInvoice.id == invoice_id, POInvoice.purchase_order_id == po.id).first()
    if not inv:
        raise HTTPException(status_code=404, detail="Invoice not found on this PO.")
    dec = (req.decision or "").strip().lower()
    if dec not in {"approved", "rejected"}:
        raise HTTPException(status_code=400, detail="decision must be 'approved' or 'rejected'.")
    if inv.status == "paid":
        raise HTTPException(status_code=400, detail="Cannot review an invoice already marked as paid.")

    inv.status = dec
    inv.reviewed_by = user.id
    inv.reviewed_at = datetime.now(timezone.utc)
    if req.notes:
        inv.notes = req.notes.strip()
    db.commit()
    return {"id": inv.id, "status": inv.status, "reviewed_at": inv.reviewed_at.isoformat()}


@router.post("/purchase-orders/{po_id}/payments")
def record_po_payment(
    po_id: str,
    req: CreatePOPaymentRequest,
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db),
):
    po = _resolve_accessible_po(db, po_id, user, for_update=True)
    if (po.status or "").strip().lower() == "cancelled":
        raise HTTPException(status_code=400, detail="Cannot record payment on a cancelled Purchase Order.")

    pay_ref = (req.payment_reference or "").strip()
    if not pay_ref:
        raise HTTPException(status_code=400, detail="payment_reference is required.")
    amt = req.amount_paise if req.amount_paise is not None else round((req.amount_inr or 0) * 100)
    if amt <= 0:
        raise HTTPException(status_code=400, detail="Payment amount must be positive.")

    already_paid = int(
        db.query(func.coalesce(func.sum(POPayment.amount_paise), 0))
        .filter(POPayment.purchase_order_id == po.id)
        .scalar()
        or 0
    )
    if already_paid + int(amt) > int(po.total_paise):
        raise HTTPException(
            status_code=400,
            detail=f"Over-payment rejected: PO total {po.total_paise} paise, already paid {already_paid} paise, attempted {amt} paise.",
        )

    linked_inv = None
    if req.invoice_id:
        linked_inv = db.query(POInvoice).filter(POInvoice.id == req.invoice_id, POInvoice.purchase_order_id == po.id).first()
        if not linked_inv:
            raise HTTPException(status_code=404, detail="Referenced invoice not found on this PO.")
        if linked_inv.status == "rejected":
            raise HTTPException(status_code=400, detail="Cannot pay a rejected invoice.")

    pay = POPayment(
        purchase_order_id=po.id,
        invoice_id=linked_inv.id if linked_inv else None,
        payment_reference=pay_ref,
        payment_mode=(req.payment_mode or "bank_transfer").strip(),
        amount_paise=int(amt),
        paid_at=req.paid_at or datetime.now(timezone.utc),
        recorded_by=user.id,
        notes=req.notes.strip() if req.notes else None,
    )
    try:
        with db.begin_nested():
            db.add(pay)
            db.flush()
    except IntegrityError:
        db.rollback()
        raise HTTPException(status_code=409, detail=f"Payment reference '{pay_ref}' already recorded on this PO.")

    if linked_inv:
        inv_paid = int(
            db.query(func.coalesce(func.sum(POPayment.amount_paise), 0))
            .filter(POPayment.invoice_id == linked_inv.id)
            .scalar()
            or 0
        )
        if inv_paid >= int(linked_inv.amount_paise):
            linked_inv.status = "paid"

    db.commit()
    db.refresh(pay)
    log_audit_event(db, "PO_PAYMENT_RECORDED", "po_payment", pay.id, user=user, org_id=po.org_id, details={"payment_reference": pay_ref, "amount_paise": amt})
    return {
        "id": pay.id,
        "payment_reference": pay.payment_reference,
        "amount_paise": pay.amount_paise,
        "amount_inr": f"₹{pay.amount_paise / 100:,.2f}",
        "total_paid_paise": already_paid + int(amt),
        "balance_paise": max(0, int(po.total_paise) - (already_paid + int(amt))),
    }

@router.get("/builder/metrics")
def get_builder_dashboard_metrics(
    user: User = Depends(require_roles("buyer", "approver", "admin")),
    db: Session = Depends(get_db)
):
    """
    Summary metric counts for Builder Dashboard:
    1. Active Projects
    2. Purchase Requests
    3. RFQs Awaiting Quotations
    4. Quotations Received
    5. Comparison Pending
    6. Approvals Pending
    7. Supplier POs Issued
    8. Deliveries Pending
    """
    org_id = user.org_id

    # 1. Active Projects
    active_projects = db.query(Project).filter(Project.org_id == org_id, Project.status == "active").count()

    # 2. Total Purchase Requests
    purchase_requests = db.query(Requirement).filter(Requirement.org_id == org_id).count()

    # 3. RFQs Awaiting Quotations (open RFQs where deadline is future or open)
    rfqs_awaiting = db.query(RFQ).filter(RFQ.org_id == org_id, RFQ.status == "open").count()

    # 4. Quotations Received (all submitted quotes for this org's RFQs)
    org_rfq_ids = [r.id for r in db.query(RFQ.id).filter(RFQ.org_id == org_id).all()]
    quotes_received = db.query(Quote).filter(Quote.rfq_id.in_(org_rfq_ids)).count() if org_rfq_ids else 0

    # 5. Comparison Pending (RFQs that have quotes but are not yet awarded)
    comparison_pending = db.query(RFQ).filter(
        RFQ.org_id == org_id,
        RFQ.status == "open",
        RFQ.quotes.any()
    ).count()

    # 6. Approvals Pending (RFQs where quotes exist but PO not yet generated)
    approvals_pending = db.query(Quote).filter(
        Quote.rfq_id.in_(org_rfq_ids),
        Quote.status == "submitted"
    ).count() if org_rfq_ids else 0

    # 7. Supplier POs Issued
    pos_issued = db.query(PurchaseOrder).filter(PurchaseOrder.org_id == org_id, PurchaseOrder.status == "issued").count()

    # 8. Deliveries Pending (acknowledged or part_delivered POs)
    deliveries_pending = db.query(PurchaseOrder).filter(
        PurchaseOrder.org_id == org_id,
        PurchaseOrder.status.in_(["issued", "acknowledged", "part_delivered"])
    ).count()

    # Recent Purchase Requests
    recent_reqs = db.query(Requirement).filter(Requirement.org_id == org_id).order_by(Requirement.created_at.desc()).limit(5).all()

    # Recent Activity
    from packages.db.models import AuditLog
    recent_logs = db.query(AuditLog).filter(
        AuditLog.user_id == user.id
    ).order_by(AuditLog.created_at.desc()).limit(6).all()

    return {
        "metrics": {
            "active_projects": active_projects,
            "purchase_requests": purchase_requests,
            "rfqs_awaiting": rfqs_awaiting,
            "quotes_received": quotes_received,
            "comparison_pending": comparison_pending,
            "approvals_pending": approvals_pending,
            "pos_issued": pos_issued,
            "deliveries_pending": deliveries_pending
        },
        "recent_requests": [
            {
                "id": r.id,
                "project_id": r.project_id,
                "title": r.title,
                "source": r.source,
                "status": r.status,
                "items_count": len(r.line_items),
                "created_at": r.created_at.isoformat()
            } for r in recent_reqs
        ],
        "recent_activity": [
            {
                "id": log.id,
                "action": log.action,
                "entity_type": log.entity_type,
                "timestamp": log.created_at.isoformat()
            } for log in recent_logs
        ]
    }
