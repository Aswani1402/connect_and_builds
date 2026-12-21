"""Catalogue upload, correction, approval and publication workflow routes."""

from __future__ import annotations

import base64
import json
from datetime import datetime, timezone
from typing import Any, Dict, List, Optional, Tuple

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from pydantic import BaseModel
from sqlalchemy import func, or_
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from packages.db.session import get_db
from apps.api.src.core.catalog_import import (
    MAX_IMPORT_BYTES,
    CatalogImportError,
    parse_uploaded_catalog_file,
    validate_and_normalize_import_row,
    validate_row_detailed,
)
from apps.api.src.core.catalogue_workflow import (
    _json_dump,
    _json_load,
    _now,
    _row_locations,
    add_history,
    build_submission_summary,
    get_submission,
    get_submission_by_id,
    norm_text,
    publish_row,
    revalidate_submission,
    row_validation_source,
    row_values,
    slugify,
    submission_rows,
)
from apps.api.src.core.object_storage import (
    ObjectStorageError,
    get_object_storage,
    safe_filename,
)
from apps.api.src.core.security import get_current_user, log_audit_event, require_roles
from packages.db.models import (
    Brand,
    CatalogueApprovalHistory,
    CatalogueCategoryProposal,
    CatalogueProduct,
    CatalogueSubmission,
    CatalogueSubmissionRow,
    Category,
    Manufacturer,
    Material,
    Subcategory,
    User,
    Vendor,
    VendorImportBatch,
    VendorImportRow,
    VendorProductListing,
)

vendor_workflow_router = APIRouter(prefix="/vendors", tags=["Vendor Catalogue Workflow"])
admin_workflow_router = APIRouter(prefix="/admin", tags=["Admin Catalogue Workflow"])

UPLOAD_ROW_EDIT_BLOCK_STATUSES = {"pending_approval", "approved", "partially_approved", "published", "partially_published"}


class WorkflowImportRowEditRequest(BaseModel):
    product_name: Optional[str] = None
    category_name: Optional[str] = None
    subcategory_name: Optional[str] = None
    material_type: Optional[str] = None
    model_name: Optional[str] = None
    sku_code: Optional[str] = None
    description: Optional[str] = None
    specifications: Optional[Any] = None
    brand: Optional[str] = None
    vendor_name: Optional[str] = None
    specification: Optional[str] = None
    unit: Optional[str] = None
    unit_price_paise: Optional[int] = None
    unit_price_inr: Optional[float] = None
    gst_rate_bps: Optional[int] = None
    gst_included: Optional[bool] = None
    availability_status: Optional[str] = None
    min_order_qty: Optional[int] = None
    delivery_locations: Optional[List[str]] = None
    source_document: Optional[str] = None
    source_page: Optional[int] = None
    source_row_ref: Optional[str] = None
    suggested_material_id: Optional[str] = None
    row_status: Optional[str] = None  # ready | rejected


class WorkflowImportConfirmRequest(BaseModel):
    selected_row_ids: Optional[List[str]] = None
    idempotency_key: Optional[str] = None


class DuplicateResolutionRequest(BaseModel):
    action: str
    target_type: Optional[str] = None
    target_id: Optional[str] = None


class SubmissionReviewRequest(BaseModel):
    decision: str  # approved | rejected | request_correction
    reason: Optional[str] = None
    notes: Optional[str] = None
    row_ids: Optional[List[str]] = None


class SubmissionPublishRequest(BaseModel):
    row_ids: Optional[List[str]] = None


class SubmissionRowMapRequest(BaseModel):
    material_id: Optional[str] = None
    category_id: Optional[str] = None
    subcategory_id: Optional[str] = None
    brand_id: Optional[str] = None
    manufacturer_id: Optional[str] = None
    product_id: Optional[str] = None
    variant_id: Optional[str] = None
    duplicate_action: Optional[str] = None
    duplicate_target_type: Optional[str] = None
    duplicate_target_id: Optional[str] = None


class CategoryProposalReviewRequest(BaseModel):
    decision: str  # approve | map_existing | reject
    category_id: Optional[str] = None
    subcategory_id: Optional[str] = None
    reason: Optional[str] = None
    notes: Optional[str] = None


def _require_vendor_caller(db: Session, user: User) -> Vendor:
    if user.role not in {"admin", "vendor", "vendor_admin"}:
        from packages.db.models import Organization
        org = db.query(Organization).filter(Organization.id == user.org_id).first()
        if not org or org.org_type != "vendor":
            raise HTTPException(status_code=403, detail="Only supplier accounts can manage vendor product listings")
    v = None
    if user.org_id:
        v = db.query(Vendor).filter(Vendor.org_id == user.org_id).order_by(Vendor.created_at.asc()).first()
    if not v and user.role == "admin":
        v = db.query(Vendor).order_by(Vendor.is_verified.desc(), Vendor.id.asc()).first()
    if not v:
        raise HTTPException(
            status_code=404,
            detail="No supplier profile linked to this account. Register as a vendor or claim a directory profile first.",
        )
    return v


def _is_admin(user: User) -> bool:
    return user.role in {"admin", "platform_admin"}


def _serialize_history(db: Session, submission: CatalogueSubmission) -> List[Dict[str, Any]]:
    rows = (
        db.query(CatalogueApprovalHistory)
        .filter(CatalogueApprovalHistory.submission_id == submission.id)
        .order_by(CatalogueApprovalHistory.created_at.asc())
        .all()
    )
    return [
        {
            "id": h.id,
            "action": h.action,
            "row_id": h.row_id,
            "actor_user_id": h.actor_user_id,
            "actor_role": h.actor_role,
            "reason": h.reason,
            "details": _json_load(h.details_json, {}),
            "created_at": h.created_at.isoformat() if h.created_at else None,
        }
        for h in rows
    ]


def _serialize_workflow_row(wrow: CatalogueSubmissionRow, legacy: Optional[VendorImportRow] = None) -> Dict[str, Any]:
    vals = row_values(wrow)
    errors = _json_load(wrow.validation_errors_json, []) or []
    if not isinstance(errors, list):
        errors = [str(errors)]
    details = _json_load(wrow.validation_details_json, []) or []
    candidates = _json_load(wrow.duplicate_candidates_json, []) or []
    match_details = _json_load(wrow.match_details_json, {}) or {}
    extraction_warnings = _json_load(wrow.extraction_warnings_json, []) or []
    paise = vals["unit_price_paise"]
    original = _json_load(wrow.original_json, {}) or {}
    extracted = _json_load(wrow.extracted_json, {}) or {}
    corrected = _json_load(wrow.corrected_json, None)
    return {
        # Legacy-compatible row identifier and fields
        "id": legacy.id if legacy else wrow.source_row_id,
        "workflow_row_id": wrow.id,
        "batch_id": wrow.batch_id,
        "submission_id": wrow.submission_id,
        "row_number": wrow.row_number,
        "product_name": vals["product_name"],
        "brand": vals["brand"],
        "specification": vals["specification"],
        "unit": vals["unit"],
        "unit_price_paise": paise,
        "unit_price_inr": f"₹{paise / 100:,.2f}" if paise is not None else None,
        "gst_rate_bps": vals["gst_rate_bps"],
        "gst_included": bool(vals["gst_included"]),
        "availability_status": vals["availability_status"],
        "min_order_qty": vals["min_order_qty"],
        "delivery_locations": vals["delivery_locations"],
        "suggested_material_id": wrow.matched_material_id or (legacy.suggested_material_id if legacy else None),
        "suggested_material_name": (match_details.get("material") or {}).get("name") or (legacy.suggested_material_name if legacy else None),
        "match_confidence": wrow.match_confidence or (legacy.match_confidence if legacy else "unmatched"),
        "duplicate_flag": bool(wrow.duplicate_flag),
        "duplicate_reason": wrow.duplicate_reason or (legacy.duplicate_reason if legacy else None),
        "validation_errors": errors,
        "row_status": legacy.row_status if legacy else ("error" if errors else "ready"),
        # Extended extracted/corrected fields
        "category_name": vals["category_name"],
        "subcategory_name": vals["subcategory_name"],
        "material_type": vals["material_type"],
        "model_name": vals["model_name"],
        "sku_code": vals["sku_code"],
        "description": vals["description"],
        "specifications_json": vals["specifications_json"],
        "vendor_name": vals["vendor_name"],
        "source_document": vals["source_document"],
        "source_page": vals["source_page"],
        "source_row_ref": vals["source_row_ref"],
        "original": original,
        "extracted": extracted,
        "corrected": corrected,
        "is_corrected": bool(wrow.is_corrected),
        "extraction_confidence": wrow.extraction_confidence,
        "requires_manual_correction": bool(wrow.requires_manual_correction),
        "extraction_warnings": extraction_warnings if isinstance(extraction_warnings, list) else [],
        "validation_details": details,
        "duplicate_candidates": candidates,
        "duplicate_action": wrow.duplicate_action,
        "duplicate_target_type": wrow.duplicate_target_type,
        "duplicate_target_id": wrow.duplicate_target_id,
        "match_details": match_details,
        "matches": {
            "category_id": wrow.matched_category_id,
            "subcategory_id": wrow.matched_subcategory_id,
            "material_id": wrow.matched_material_id,
            "brand_id": wrow.matched_brand_id,
            "manufacturer_id": wrow.matched_manufacturer_id,
            "product_id": wrow.matched_product_id,
            "variant_id": wrow.matched_variant_id,
            "confidence": wrow.match_confidence,
        },
        "approval_status": wrow.approval_status,
        "approval_reason": wrow.approval_reason,
        "reviewed_by": wrow.reviewed_by,
        "reviewed_at": wrow.reviewed_at.isoformat() if wrow.reviewed_at else None,
        "listing_id": wrow.listing_id,
        "published_at": wrow.published_at.isoformat() if wrow.published_at else None,
        "published_entity_type": wrow.published_entity_type,
        "published_entity_id": wrow.published_entity_id,
        "category_proposal_id": wrow.category_proposal_id,
    }


def _build_confirmation_preview(summary: Dict[str, Any]) -> Dict[str, Any]:
    return {
        "ready_records": summary.get("ready_rows", []),
        "invalid_or_rejected_records": summary.get("invalid_rows_detail", []),
        "skipped_records": summary.get("skipped_rows_detail", []),
        "existing_matches": summary.get("existing_catalogue_matches", []),
        "duplicate_resolutions": summary.get("duplicate_resolutions", []),
        "proposed_new_catalogue_entries": summary.get("proposed_new_catalogue_entries", []),
        "unmatched_categories": summary.get("unmatched_categories", []),
        "missing_required_fields": summary.get("missing_required_fields", []),
        "extraction_warnings": summary.get("extraction_warnings", []),
        "final_summary": {
            "total_records": summary.get("total_records", 0),
            "parsed_records": summary.get("parsed_records", 0),
            "invalid_records": summary.get("invalid_records", 0),
            "ready_records": summary.get("ready_records", 0),
            "skipped_records": summary.get("skipped_records", 0),
            "duplicate_candidates": summary.get("duplicate_candidates", 0),
        },
        "auto_publish": False,
        "requires_explicit_confirmation": True,
    }


def _serialize_submission_brief(submission: CatalogueSubmission) -> Dict[str, Any]:
    return {
        "id": submission.id,
        "batch_id": submission.batch_id,
        "vendor_id": submission.vendor_id,
        "status": submission.status,
        "idempotency_key": submission.idempotency_key,
        "total_rows": submission.total_rows,
        "parsed_rows": submission.parsed_rows,
        "invalid_rows": submission.invalid_rows,
        "duplicate_rows": submission.duplicate_rows,
        "skipped_rows": submission.skipped_rows,
        "matched_existing_rows": submission.matched_existing_rows,
        "proposed_new_rows": submission.proposed_new_rows,
        "submitted_rows": submission.submitted_rows,
        "approved_rows": submission.approved_rows,
        "rejected_rows": submission.rejected_rows,
        "published_rows": submission.published_rows,
        "submitted_at": submission.submitted_at.isoformat() if submission.submitted_at else None,
        "reviewed_by": submission.reviewed_by,
        "reviewed_at": submission.reviewed_at.isoformat() if submission.reviewed_at else None,
        "decision_reason": submission.decision_reason,
        "rejection_reason": submission.rejection_reason,
        "correction_notes": submission.correction_notes,
        "published_at": submission.published_at.isoformat() if submission.published_at else None,
        "resubmission_count": submission.resubmission_count,
        "created_at": submission.created_at.isoformat() if submission.created_at else None,
        "updated_at": submission.updated_at.isoformat() if submission.updated_at else None,
    }


def _serialize_detail(
    db: Session,
    submission: CatalogueSubmission,
    batch: VendorImportBatch,
    *,
    include_history: bool = True,
    admin: bool = False,
) -> Dict[str, Any]:
    rows = submission_rows(db, submission)
    legacy_rows = {
        r.id: r
        for r in db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).all()
    }
    summary = build_submission_summary(db, submission, rows, {r.row_number: r for r in legacy_rows.values()})
    vendor = db.query(Vendor).filter(Vendor.id == batch.vendor_id).first()
    out: Dict[str, Any] = {
        # Legacy batch fields
        "id": batch.id,
        "vendor_id": batch.vendor_id,
        "filename": batch.filename,
        "file_type": batch.file_type,
        "file_size_bytes": batch.file_size_bytes,
        "status": batch.status,
        "total_rows": batch.total_rows,
        "valid_rows": batch.valid_rows,
        "invalid_rows": batch.invalid_rows,
        "confirmed_rows": batch.confirmed_rows,
        "confirmed_at": batch.confirmed_at.isoformat() if batch.confirmed_at else None,
        "error_summary": batch.error_summary,
        "storage_backend": batch.storage_backend,
        "storage_object_stored": bool(batch.storage_key),
        "created_at": batch.created_at.isoformat() if batch.created_at else None,
        "updated_at": batch.updated_at.isoformat() if batch.updated_at else None,
        # Workflow fields
        "submission_id": submission.id,
        "submission_status": submission.status,
        "approval_status": submission.status,
        "rejection_reason": submission.rejection_reason,
        "correction_notes": submission.correction_notes,
        "decision_reason": submission.decision_reason,
        "reviewed_by": submission.reviewed_by,
        "reviewed_at": submission.reviewed_at.isoformat() if submission.reviewed_at else None,
        "submitted_at": submission.submitted_at.isoformat() if submission.submitted_at else None,
        "published_at": submission.published_at.isoformat() if submission.published_at else None,
        "resubmission_count": submission.resubmission_count,
        "can_resubmit": submission.status in {"rejected", "correction_requested", "partially_approved"} and batch.status != "confirmed",
        "can_edit": batch.status != "confirmed" or submission.status in {"correction_requested", "rejected"},
        "submission": {
            **_serialize_submission_brief(submission),
            "summary": summary,
        },
        "summary": summary,
        "confirmation_preview": _build_confirmation_preview(summary),
        "parsed_rows": submission.parsed_rows,
        "duplicate_candidates_count": summary.get("duplicate_candidates", 0),
        "unmatched_categories": summary.get("unmatched_categories", []),
        "missing_required_fields": summary.get("missing_required_fields", []),
        "extraction_warnings": summary.get("extraction_warnings", []),
        "rows": [_serialize_workflow_row(w, legacy_rows.get(w.source_row_id)) for w in rows],
        "history": _serialize_history(db, submission) if include_history else [],
    }
    if admin:
        out["vendor"] = {
            "id": vendor.id,
            "name": vendor.name,
            "is_verified": bool(vendor.is_verified),
            "verification_status": vendor.verification_status,
            "town": vendor.town,
        } if vendor else None
        out["source_file"] = {
            "filename": batch.filename,
            "file_type": batch.file_type,
            "file_size_bytes": batch.file_size_bytes,
            "storage_backend": batch.storage_backend,
            "storage_object_stored": bool(batch.storage_key),
            "download_url": None,
        }
        if batch.storage_key:
            try:
                out["source_file"]["download_url"] = get_object_storage().create_signed_get_url(batch.storage_key)
            except ObjectStorageError:
                out["source_file"]["download_url"] = None
        out["category_proposals"] = [
            _serialize_proposal(p)
            for p in db.query(CatalogueCategoryProposal).filter(CatalogueCategoryProposal.submission_id == submission.id).order_by(CatalogueCategoryProposal.created_at.asc()).all()
        ]
    return out


def _serialize_proposal(p: CatalogueCategoryProposal) -> Dict[str, Any]:
    return {
        "id": p.id,
        "submission_id": p.submission_id,
        "row_id": p.row_id,
        "proposed_name": p.proposed_name,
        "proposed_parent_name": p.proposed_parent_name,
        "status": p.status,
        "mapped_category_id": p.mapped_category_id,
        "mapped_subcategory_id": p.mapped_subcategory_id,
        "reviewed_by": p.reviewed_by,
        "reviewed_at": p.reviewed_at.isoformat() if p.reviewed_at else None,
        "review_notes": p.review_notes,
    }


def _serialize_row_with_legacy(db: Session, wrow: CatalogueSubmissionRow) -> Dict[str, Any]:
    legacy = db.query(VendorImportRow).filter(VendorImportRow.id == wrow.source_row_id).first()
    return _serialize_workflow_row(wrow, legacy)


def _batch_accessible(batch: VendorImportBatch, vendor: Vendor, user: User) -> bool:
    return batch.vendor_id == vendor.id or _is_admin(user)


def _find_workflow_row(db: Session, submission: CatalogueSubmission, row_id: str) -> Optional[CatalogueSubmissionRow]:
    return (
        db.query(CatalogueSubmissionRow)
        .filter(
            CatalogueSubmissionRow.submission_id == submission.id,
            or_(CatalogueSubmissionRow.id == row_id, CatalogueSubmissionRow.source_row_id == row_id),
        )
        .first()
    )


def _find_batch_workflow_row(db: Session, batch: VendorImportBatch, row_id: str):
    submission = get_submission(db, batch.id)
    if not submission:
        return None, None
    wrow = _find_workflow_row(db, submission, row_id)
    legacy = db.query(VendorImportRow).filter(VendorImportRow.id == row_id, VendorImportRow.batch_id == batch.id).first()
    return wrow, legacy


def _ensure_submission_for_batch(db: Session, batch: VendorImportBatch, vendor: Vendor, user: User) -> CatalogueSubmission:
    submission = get_submission(db, batch.id)
    if submission:
        return submission
    submission = CatalogueSubmission(
        batch_id=batch.id,
        vendor_id=vendor.id,
        org_id=vendor.org_id,
        uploaded_by_user_id=user.id,
        status="draft",
        source_document_label=batch.filename,
    )
    db.add(submission)
    db.flush()
    legacy_rows = db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).order_by(VendorImportRow.row_number.asc()).all()
    for lr in legacy_rows:
        raw = _json_load(lr.raw_json, {}) or {}
        norm, errs = validate_and_normalize_import_row(raw)
        wrow = CatalogueSubmissionRow(
            submission_id=submission.id,
            batch_id=batch.id,
            source_row_id=lr.id,
            vendor_id=vendor.id,
            row_number=lr.row_number,
            original_json=_json_dump(raw) or "{}",
            extracted_json=_json_dump(raw) or "{}",
            product_name=lr.product_name or norm.get("product_name") or None,
            brand=lr.brand,
            specification=lr.specification,
            unit=lr.unit or "Unit",
            unit_price_paise=lr.unit_price_paise,
            gst_rate_bps=lr.gst_rate_bps,
            gst_included=bool(lr.gst_included),
            availability_status=lr.availability_status or "in_stock",
            min_order_qty=lr.min_order_qty,
            delivery_locations=lr.delivery_locations,
            extraction_confidence=norm.get("extraction_confidence") or "high",
            requires_manual_correction=bool(norm.get("requires_manual_correction")),
            approval_status="skipped" if lr.row_status == "rejected" else ("pending_approval" if lr.row_status == "published" and batch.status == "confirmed" else "draft"),
            duplicate_action="skip" if lr.row_status == "rejected" else "pending",
        )
        db.add(wrow)
    db.flush()
    revalidate_submission(db, submission, batch, vendor)
    return submission


# ---------------------------------------------------------------------------
# Vendor endpoints
# ---------------------------------------------------------------------------

@vendor_workflow_router.post("/me/imports/upload")
async def upload_catalog_workflow(
    request: Request,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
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
        try:
            body = await request.json()
        except Exception:
            raise HTTPException(status_code=400, detail="Provide multipart file or JSON {filename, content_base64}")
        filename = str(body.get("filename") or "").strip()
        b64 = str(body.get("content_base64") or "").strip()
        content_type = str(body.get("content_type") or body.get("mime_type") or "application/octet-stream")
        if not filename or not b64:
            raise HTTPException(status_code=400, detail="Provide multipart file or JSON {filename, content_base64}")
        try:
            file_bytes = base64.b64decode(b64, validate=True)
        except Exception:
            raise HTTPException(status_code=400, detail="Malformed base64 file content")

    try:
        ext, raw_rows = parse_uploaded_catalog_file(filename, file_bytes, content_type)
    except CatalogImportError as exc:
        raise HTTPException(status_code=exc.status_code, detail=str(exc))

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

    submission = CatalogueSubmission(
        batch_id=batch.id,
        vendor_id=v.id,
        org_id=v.org_id,
        uploaded_by_user_id=user.id,
        status="draft",
        source_document_label=filename[:255],
    )
    db.add(submission)
    db.flush()

    legacy_rows: List[VendorImportRow] = []
    for idx, raw in enumerate(raw_rows, start=1):
        norm, errs = validate_and_normalize_import_row(raw)
        ir = VendorImportRow(
            batch_id=batch.id,
            row_number=idx,
            raw_json=_json_dump(raw) or "{}",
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
            validation_errors=_json_dump(errs) if errs else None,
            row_status="error" if errs else "ready",
        )
        db.add(ir)
        db.flush()
        legacy_rows.append(ir)
        raw_warnings = []
        if raw.get("_extraction_warnings"):
            try:
                parsed = json.loads(raw["_extraction_warnings"]) if isinstance(raw["_extraction_warnings"], str) else raw["_extraction_warnings"]
                if isinstance(parsed, list):
                    raw_warnings = [str(x) for x in parsed]
            except Exception:
                raw_warnings = []
        wrow = CatalogueSubmissionRow(
            submission_id=submission.id,
            batch_id=batch.id,
            source_row_id=ir.id,
            vendor_id=v.id,
            row_number=idx,
            original_json=_json_dump(raw) or "{}",
            extracted_json=_json_dump(raw) or "{}",
            product_name=norm["product_name"] or None,
            category_name=norm.get("category_name"),
            subcategory_name=norm.get("subcategory_name"),
            material_type=norm.get("material_type"),
            model_name=norm.get("model_name"),
            sku_code=norm.get("sku_code"),
            description=norm.get("description"),
            specification=norm["specification"],
            specifications_json=norm.get("specifications_json"),
            brand=norm["brand"],
            vendor_name=norm.get("vendor_name"),
            unit=norm["unit"],
            unit_price_paise=norm["unit_price_paise"],
            gst_rate_bps=norm["gst_rate_bps"],
            gst_included=norm["gst_included"],
            availability_status=norm["availability_status"],
            min_order_qty=norm["min_order_qty"],
            delivery_locations=norm["delivery_locations"],
            source_document=norm.get("source_document") or filename[:500],
            source_page=norm.get("source_page"),
            source_row_ref=norm.get("source_row_ref") or raw.get("_source_row_ref"),
            extraction_confidence=norm.get("extraction_confidence") or "high",
            requires_manual_correction=bool(norm.get("requires_manual_correction")),
            extraction_warnings_json=_json_dump(raw_warnings) if raw_warnings else None,
            duplicate_action="pending",
            approval_status="draft",
        )
        db.add(wrow)

    db.flush()
    revalidate_submission(db, submission, batch, v)
    add_history(
        db, submission, "uploaded", user=user,
        details={"filename": batch.filename, "file_type": ext, "total_rows": submission.total_rows, "invalid_rows": submission.invalid_rows},
    )
    db.commit()
    db.refresh(batch)
    db.refresh(submission)
    log_audit_event(
        db, "VENDOR_CATALOG_IMPORT_PREVIEWED", "vendor_import_batch", batch.id, user=user,
        details={"file_type": ext, "total_rows": len(raw_rows), "submission_id": submission.id},
    )
    return _serialize_detail(db, submission, batch, include_history=True, admin=False)


@vendor_workflow_router.get("/me/imports")
def list_catalog_workflow_imports(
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
    out = []
    for b in batches:
        submission = get_submission(db, b.id)
        if submission is None:
            submission = _ensure_submission_for_batch(db, b, v, user)
            db.commit()
        out.append(_serialize_detail(db, submission, b, include_history=False, admin=False))
    return out


@vendor_workflow_router.get("/me/imports/{batch_id}")
def get_catalog_workflow_import_detail(
    batch_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's import batch")
    owner = db.query(Vendor).filter(Vendor.id == batch.vendor_id).first() or v
    submission = _ensure_submission_for_batch(db, batch, owner, user)
    db.commit()
    db.refresh(batch)
    return _serialize_detail(db, submission, batch, include_history=True, admin=_is_admin(user))


@vendor_workflow_router.get("/me/imports/{batch_id}/download-url")
def get_catalog_workflow_download_url(
    batch_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's import batch")
    if not batch.storage_key:
        raise HTTPException(status_code=404, detail="No private upload object is recorded for this batch")
    try:
        url = get_object_storage().create_signed_get_url(batch.storage_key)
    except ObjectStorageError as exc:
        raise HTTPException(status_code=503, detail="Private upload storage is unavailable") from exc
    return {"url": url, "expires_in": 900, "storage_backend": batch.storage_backend}


@vendor_workflow_router.get("/me/imports/{batch_id}/history")
def get_catalog_workflow_history(
    batch_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's import batch")
    submission = get_submission(db, batch.id)
    if not submission:
        raise HTTPException(status_code=404, detail="Submission not found")
    return {"submission_id": submission.id, "history": _serialize_history(db, submission)}


def _apply_row_edit_payload(wrow: CatalogueSubmissionRow, req: WorkflowImportRowEditRequest) -> Tuple[Dict[str, Any], List[str]]:
    base, _ = row_validation_source(wrow)
    merged = dict(base) if isinstance(base, dict) else {}
    changed: List[str] = []
    direct_fields = [
        "product_name", "category_name", "subcategory_name", "material_type", "model_name",
        "sku_code", "description", "brand", "vendor_name", "specification", "unit",
        "availability_status", "source_document", "source_row_ref",
    ]
    for field in direct_fields:
        val = getattr(req, field)
        if val is not None:
            merged[field] = val
            changed.append(field)
    if req.source_page is not None:
        merged["source_page"] = req.source_page
        changed.append("source_page")
    if req.specifications is not None:
        specs = req.specifications
        if isinstance(specs, (dict, list)):
            merged["specifications"] = json.dumps(specs, ensure_ascii=False)
        else:
            merged["specifications"] = str(specs)
        changed.append("specifications")
    if req.unit_price_paise is not None:
        merged["unit_price"] = req.unit_price_paise / 100.0
        changed.append("unit_price")
    elif req.unit_price_inr is not None:
        merged["unit_price"] = req.unit_price_inr
        changed.append("unit_price")
    if req.gst_rate_bps is not None:
        merged["gst_rate"] = req.gst_rate_bps
        changed.append("gst_rate")
    if req.gst_included is not None:
        merged["gst_included"] = req.gst_included
        changed.append("gst_included")
    if req.min_order_qty is not None:
        merged["min_order_qty"] = req.min_order_qty
        changed.append("min_order_qty")
    if req.delivery_locations is not None:
        merged["delivery_locations"] = req.delivery_locations
        changed.append("delivery_locations")
    return merged, changed


def _set_canonical_from_norm(wrow: CatalogueSubmissionRow, norm: Dict[str, Any]) -> None:
    wrow.product_name = norm.get("product_name") or None
    wrow.category_name = norm.get("category_name")
    wrow.subcategory_name = norm.get("subcategory_name")
    wrow.material_type = norm.get("material_type")
    wrow.model_name = norm.get("model_name")
    wrow.sku_code = norm.get("sku_code")
    wrow.description = norm.get("description")
    wrow.specification = norm.get("specification")
    wrow.specifications_json = norm.get("specifications_json")
    wrow.brand = norm.get("brand")
    wrow.vendor_name = norm.get("vendor_name")
    wrow.unit = norm.get("unit")
    wrow.unit_price_paise = norm.get("unit_price_paise")
    wrow.gst_rate_bps = norm.get("gst_rate_bps")
    wrow.gst_included = bool(norm.get("gst_included"))
    wrow.availability_status = norm.get("availability_status")
    wrow.min_order_qty = norm.get("min_order_qty")
    wrow.delivery_locations = norm.get("delivery_locations")
    wrow.source_document = norm.get("source_document")
    wrow.source_page = norm.get("source_page")
    wrow.source_row_ref = norm.get("source_row_ref")


@vendor_workflow_router.put("/me/imports/{batch_id}/rows/{row_id}")
@vendor_workflow_router.patch("/me/imports/{batch_id}/rows/{row_id}")
def edit_catalog_workflow_row(
    batch_id: str,
    row_id: str,
    req: WorkflowImportRowEditRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to edit another vendor's import row")
    owner = db.query(Vendor).filter(Vendor.id == batch.vendor_id).first() or v
    submission = _ensure_submission_for_batch(db, batch, owner, user)
    if batch.status == "confirmed" and submission.status not in {"correction_requested", "rejected", "partially_approved"}:
        raise HTTPException(status_code=409, detail="Import batch is already confirmed")
    if submission.status in {"pending_approval", "approved", "published", "partially_published"}:
        raise HTTPException(status_code=409, detail="Submission is locked while awaiting or after approval")

    wrow = _find_workflow_row(db, submission, row_id)
    legacy = db.query(VendorImportRow).filter(VendorImportRow.id == row_id, VendorImportRow.batch_id == batch.id).first()
    if not wrow and legacy:
        wrow = db.query(CatalogueSubmissionRow).filter(CatalogueSubmissionRow.source_row_id == legacy.id).first()
    if not wrow:
        raise HTTPException(status_code=404, detail="Import row not found")
    if not legacy:
        legacy = db.query(VendorImportRow).filter(VendorImportRow.id == wrow.source_row_id).first()

    if req.row_status == "rejected":
        wrow.approval_status = "skipped"
        wrow.duplicate_action = "skip"
        wrow.duplicate_target_type = None
        wrow.duplicate_target_id = None
        wrow.approval_reason = None
        if legacy:
            legacy.row_status = "rejected"
        revalidate_submission(db, submission, batch, owner)
        add_history(db, submission, "row_skipped", user=user, row_id=wrow.id, details={"row_number": wrow.row_number})
        db.commit()
        db.refresh(wrow)
        return _serialize_row_with_legacy(db, wrow)

    if req.row_status == "ready" and not any(
        getattr(req, f) is not None for f in ["product_name", "category_name", "subcategory_name", "material_type", "model_name", "sku_code", "description", "brand", "specification", "unit", "availability_status"]
    ):
        wrow.approval_status = "draft"
        wrow.approval_reason = None
        if wrow.duplicate_action == "skip":
            wrow.duplicate_action = "pending"
        revalidate_submission(db, submission, batch, owner)
        db.commit()
        db.refresh(wrow)
        return _serialize_row_with_legacy(db, wrow)

    merged, changed = _apply_row_edit_payload(wrow, req)
    norm, errs_detail = validate_row_detailed(merged)
    _set_canonical_from_norm(wrow, norm)
    wrow.corrected_json = _json_dump(merged)
    wrow.is_corrected = True
    wrow.requires_manual_correction = False
    if wrow.approval_status in {"rejected", "correction_requested", "skipped", "draft"}:
        wrow.approval_status = "draft"
        wrow.approval_reason = None
    if wrow.approval_status == "draft" and wrow.duplicate_action == "skip":
        wrow.duplicate_action = "pending"
        wrow.duplicate_target_type = None
        wrow.duplicate_target_id = None

    if req.suggested_material_id is not None:
        mid = req.suggested_material_id.strip()
        details = _json_load(wrow.match_details_json, {}) or {}
        if mid:
            mat = db.query(Material).filter(or_(Material.id == mid, Material.material_code == mid)).first()
            if not mat:
                raise HTTPException(status_code=400, detail="Referenced suggested_material_id not found")
            wrow.matched_material_id = mat.id
            wrow.matched_category_id = mat.category_id
            wrow.matched_subcategory_id = mat.subcategory_id
            wrow.match_confidence = "admin_mapped"
            details["manual_mapping"] = True
            details["material"] = {"provided": mid, "matched": True, "id": mat.id, "name": mat.name, "confidence": "manual"}
            details["category"] = {**(details.get("category") or {}), "id": mat.category_id, "matched": True}
            details["subcategory"] = {**(details.get("subcategory") or {}), "id": mat.subcategory_id, "matched": True}
            wrow.match_details_json = _json_dump(details)
        else:
            wrow.matched_material_id = None
            wrow.match_confidence = "unmatched"
            details["manual_mapping"] = False
            wrow.match_details_json = _json_dump(details)

    revalidate_submission(db, submission, batch, owner)
    add_history(
        db, submission, "row_corrected", user=user, row_id=wrow.id,
        details={"row_number": wrow.row_number, "changed_fields": changed, "corrected": wrow.is_corrected},
    )
    db.commit()
    db.refresh(wrow)
    log_audit_event(
        db, "VENDOR_CATALOG_IMPORT_ROW_CORRECTED", "vendor_import_row", wrow.source_row_id, user=user,
        details={"batch_id": batch.id, "row_number": wrow.row_number, "changed_fields": changed},
    )
    return _serialize_row_with_legacy(db, wrow)


@vendor_workflow_router.post("/me/imports/{batch_id}/revalidate")
def revalidate_catalog_workflow_import(
    batch_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's import batch")
    owner = db.query(Vendor).filter(Vendor.id == batch.vendor_id).first() or v
    submission = _ensure_submission_for_batch(db, batch, owner, user)
    if submission.status in UPLOAD_ROW_EDIT_BLOCK_STATUSES:
        raise HTTPException(status_code=409, detail="Submission is locked while awaiting or after approval")
    if batch.status == "confirmed" and submission.status not in {"correction_requested", "rejected", "partially_approved"}:
        raise HTTPException(status_code=409, detail="Import batch is already confirmed")
    revalidate_submission(db, submission, batch, owner)
    add_history(db, submission, "revalidated", user=user, details={"invalid_rows": submission.invalid_rows})
    db.commit()
    db.refresh(batch)
    db.refresh(submission)
    return _serialize_detail(db, submission, batch, include_history=True, admin=False)


@vendor_workflow_router.post("/me/imports/{batch_id}/rows/{row_id}/duplicate-resolution")
def resolve_catalog_duplicate(
    batch_id: str,
    row_id: str,
    req: DuplicateResolutionRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to edit another vendor's import row")
    owner = db.query(Vendor).filter(Vendor.id == batch.vendor_id).first() or v
    submission = _ensure_submission_for_batch(db, batch, owner, user)
    if submission.status in UPLOAD_ROW_EDIT_BLOCK_STATUSES or (batch.status == "confirmed" and submission.status not in {"correction_requested", "rejected", "partially_approved"}):
        raise HTTPException(status_code=409, detail="Submission is locked and cannot resolve duplicates now")
    wrow = _find_workflow_row(db, submission, row_id)
    if not wrow:
        raise HTTPException(status_code=404, detail="Import row not found")

    action = (req.action or "").strip().lower()
    allowed_actions = {"skip", "create_new", "update_existing", "merge_existing", "link_existing", "resolve_existing", "pending"}
    if action not in allowed_actions:
        raise HTTPException(status_code=400, detail=f"Unknown duplicate resolution action '{action}'")
    target_type = (req.target_type or "").strip().lower() or None
    target_id = (req.target_id or "").strip() or None

    if action in {"update_existing", "merge_existing", "link_existing", "resolve_existing"}:
        if not target_type or not target_id:
            raise HTTPException(status_code=400, detail="target_type and target_id are required for this resolution")
        candidates = _json_load(wrow.duplicate_candidates_json, []) or []
        if not any(c.get("target_type") == target_type and str(c.get("target_id")) == target_id for c in candidates):
            raise HTTPException(status_code=400, detail="Selected duplicate target is not one of the detected candidates")
        if target_type == "vendor_listing":
            listing = db.query(VendorProductListing).filter(VendorProductListing.id == target_id).first()
            if not listing or listing.vendor_id != owner.id:
                raise HTTPException(status_code=403, detail="Cannot resolve to another vendor's listing")
        elif target_type == "catalogue_material":
            if not db.query(Material).filter(Material.id == target_id).first():
                raise HTTPException(status_code=400, detail="Target catalogue material not found")
        elif target_type == "catalogue_product":
            if not db.query(CatalogueProduct).filter(CatalogueProduct.id == target_id).first():
                raise HTTPException(status_code=400, detail="Target catalogue product not found")
        elif target_type == "orderable_variant":
            from packages.db.models import CatalogueOrderableVariant
            if not db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.id == target_id).first():
                raise HTTPException(status_code=400, detail="Target orderable variant not found")
        elif target_type == "uploaded_row":
            if not db.query(CatalogueSubmissionRow).filter(
                CatalogueSubmissionRow.submission_id == submission.id,
                CatalogueSubmissionRow.row_number == int(target_id),
            ).first():
                raise HTTPException(status_code=400, detail="Target uploaded row not found")
        else:
            raise HTTPException(status_code=400, detail="Unsupported duplicate target type")

    if action == "skip":
        wrow.duplicate_action = "skip"
        wrow.duplicate_target_type = target_type or "uploaded_row"
        wrow.duplicate_target_id = target_id
        wrow.approval_status = "skipped"
        wrow.approval_reason = "Skipped duplicate row"
    elif action == "pending":
        wrow.duplicate_action = "pending"
        wrow.duplicate_target_type = None
        wrow.duplicate_target_id = None
        if wrow.approval_status == "skipped":
            wrow.approval_status = "draft"
            wrow.approval_reason = None
    else:
        wrow.duplicate_action = action
        wrow.duplicate_target_type = target_type
        wrow.duplicate_target_id = target_id
        if wrow.approval_status == "skipped":
            wrow.approval_status = "draft"
            wrow.approval_reason = None

    revalidate_submission(db, submission, batch, owner)
    # Reapply the chosen action: revalidation may keep/preserve it; ensure persisted intent.
    wrow.duplicate_action = action if action != "skip" else "skip"
    if action == "skip":
        wrow.duplicate_target_type = target_type or "uploaded_row"
        wrow.duplicate_target_id = target_id
        wrow.approval_status = "skipped"
    else:
        wrow.duplicate_target_type = target_type
        wrow.duplicate_target_id = target_id
    add_history(
        db, submission, "duplicate_resolved", user=user, row_id=wrow.id,
        details={"row_number": wrow.row_number, "action": action, "target_type": target_type, "target_id": target_id},
    )
    db.commit()
    db.refresh(wrow)
    return _serialize_row_with_legacy(db, wrow)


def _confirm_response_replay(db: Session, submission: CatalogueSubmission, batch: VendorImportBatch) -> Dict[str, Any]:
    rows = submission_rows(db, submission)
    listing_ids = [r.listing_id for r in rows if r.listing_id]
    return {
        "status": "success",
        "batch_id": batch.id,
        "submission_id": submission.id,
        "confirmed_rows": submission.submitted_rows or len(rows),
        "created_listing_ids": listing_ids,
        "listing_status": "pending_review",
        "approval_status": submission.status,
        "submission_status": submission.status,
        "idempotent_replay": True,
    }


@vendor_workflow_router.post("/me/imports/{batch_id}/confirm")
def confirm_catalog_workflow_import(
    batch_id: str,
    req: WorkflowImportConfirmRequest,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    if not _batch_accessible(batch, v, user):
        raise HTTPException(status_code=403, detail="Not authorized to confirm another vendor's import batch")
    owner = db.query(Vendor).filter(Vendor.id == batch.vendor_id).first() or v
    submission = _ensure_submission_for_batch(db, batch, owner, user)

    resubmission = batch.status == "correction_requested" or submission.status in {"correction_requested", "rejected", "partially_approved"}
    idem = (req.idempotency_key or "").strip() or None
    if idem:
        existing_key_sub = db.query(CatalogueSubmission).filter(CatalogueSubmission.idempotency_key == idem).first()
        if existing_key_sub:
            if existing_key_sub.id != submission.id:
                raise HTTPException(status_code=409, detail="idempotency_key was already used for a different submission")
            if not resubmission:
                return _confirm_response_replay(db, existing_key_sub, batch)
            raise HTTPException(status_code=409, detail="Use a new idempotency_key when resubmitting")
        if submission.idempotency_key and submission.idempotency_key != idem and not resubmission:
            raise HTTPException(status_code=409, detail="A different idempotency_key was already used for this submission")

    if batch.status == "confirmed" and not resubmission:
        if submission.status in UPLOAD_ROW_EDIT_BLOCK_STATUSES:
            raise HTTPException(status_code=409, detail="Import batch has already been confirmed")
    if submission.status in UPLOAD_ROW_EDIT_BLOCK_STATUSES and not resubmission:
        raise HTTPException(status_code=409, detail="Import batch has already been confirmed")

    rows = submission_rows(db, submission)
    legacy_map = {
        r.id: r
        for r in db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).all()
    }
    legacy_by_source = {w.source_row_id: legacy_map.get(w.source_row_id) for w in rows}

    def eligible_for_selection(w: CatalogueSubmissionRow) -> bool:
        lr = legacy_by_source.get(w.source_row_id)
        if w.approval_status in {"skipped", "rejected", "correction_requested"}:
            return False
        if lr and lr.row_status == "rejected":
            return False
        if w.approval_status in {"pending_approval", "approved", "published"}:
            return False
        if resubmission:
            return w.approval_status == "draft"
        return True

    if req.selected_row_ids is not None:
        wanted = set(req.selected_row_ids)
        chosen = [
            w for w in rows
            if (w.id in wanted or w.source_row_id in wanted)
            and w.approval_status not in {"skipped", "rejected", "correction_requested"}
            and not (legacy_by_source.get(w.source_row_id) and legacy_by_source[w.source_row_id].row_status == "rejected")
        ]
    else:
        chosen = [w for w in rows if eligible_for_selection(w) and legacy_by_source.get(w.source_row_id) and legacy_by_source[w.source_row_id].row_status == "ready"]

    if not chosen:
        raise HTTPException(status_code=400, detail="No corrected rows ready for resubmission." if resubmission else "No valid rows selected for confirmation.")

    bad = []
    for w in chosen:
        errs = _json_load(w.validation_errors_json, []) or []
        if errs or not w.product_name or w.approval_status in {"correction_requested", "rejected", "skipped"}:
            bad.append(w.row_number)
    if bad:
        raise HTTPException(
            status_code=400,
            detail=f"Row(s) {bad} have validation errors. Fix or reject them before confirming.",
        )
    if resubmission and not any(w.is_corrected for w in chosen):
        raise HTTPException(status_code=400, detail="Edit at least one rejected/correction row before resubmitting.")

    now_utc = datetime.now(timezone.utc)
    created_ids: List[str] = []
    for w in chosen:
        lr = legacy_by_source.get(w.source_row_id)
        if not lr:
            continue
        vals = row_values(w)
        update_target = None
        if w.duplicate_action in {"update_existing", "merge_existing"} and w.duplicate_target_type == "vendor_listing" and w.duplicate_target_id:
            update_target = db.query(VendorProductListing).filter(VendorProductListing.id == w.duplicate_target_id).first()
            if not update_target or update_target.vendor_id != owner.id:
                raise HTTPException(status_code=400, detail=f"Row {w.row_number}: duplicate update target is unavailable")

        listing = None
        if update_target is not None:
            # Existing listing is updated only when the admin publishes the approved change.
            listing = None
        elif w.listing_id:
            listing = db.query(VendorProductListing).filter(VendorProductListing.id == w.listing_id).first()
        if listing is not None:
            listing.material_id = w.matched_material_id or listing.material_id
            listing.product_name = vals["product_name"] or ""
            listing.brand = vals["brand"]
            listing.specification = vals["specification"]
            listing.unit = vals["unit"] or "Unit"
            listing.unit_price_paise = vals["unit_price_paise"]
            listing.gst_rate_bps = vals["gst_rate_bps"]
            listing.gst_included = bool(vals["gst_included"])
            listing.availability_status = vals["availability_status"] or "in_stock"
            listing.min_order_qty = vals["min_order_qty"]
            listing.delivery_locations = _json_dump(vals["delivery_locations"]) if vals["delivery_locations"] else None
            listing.listing_status = "pending_review"
            listing.is_active = True
            listing.reviewed_by = None
            listing.reviewed_at = None
            listing.review_notes = None
            listing.updated_at = now_utc
        elif update_target is None:
            listing = VendorProductListing(
                vendor_id=owner.id,
                material_id=w.matched_material_id,
                product_name=vals["product_name"] or "",
                brand=vals["brand"],
                specification=vals["specification"],
                unit=vals["unit"] or "Unit",
                unit_price_paise=vals["unit_price_paise"],
                gst_rate_bps=vals["gst_rate_bps"],
                gst_included=bool(vals["gst_included"]),
                availability_status=vals["availability_status"] or "in_stock",
                min_order_qty=vals["min_order_qty"],
                delivery_locations=_json_dump(vals["delivery_locations"]) if vals["delivery_locations"] else None,
                listing_status="pending_review",
                is_active=True,
                import_batch_id=batch.id,
            )
            db.add(listing)
            db.flush()
        w.approval_status = "pending_approval"
        w.approval_reason = None
        w.reviewed_by = None
        w.reviewed_at = None
        if listing is not None:
            w.listing_id = listing.id
            created_ids.append(listing.id)
        else:
            w.listing_id = None
        lr.row_status = "published"

    batch.status = "confirmed"
    batch.confirmed_rows = len(chosen)
    batch.confirmed_at = now_utc
    submission.status = "pending_approval"
    submission.submitted_at = now_utc
    submission.reviewed_by = None
    submission.reviewed_at = None
    submission.decision_reason = None
    submission.rejection_reason = None
    submission.correction_notes = None
    if resubmission:
        submission.resubmission_count = int(submission.resubmission_count or 0) + 1
    if idem:
        submission.idempotency_key = idem
    try:
        db.flush()
    except IntegrityError:
        db.rollback()
        existing = db.query(CatalogueSubmission).filter(CatalogueSubmission.idempotency_key == idem).first() if idem else None
        if existing:
            return _confirm_response_replay(db, existing, batch)
        raise HTTPException(status_code=409, detail="Confirmation conflict; please retry")

    revalidate_submission(db, submission, batch, owner)
    add_history(
        db, submission, "resubmitted" if resubmission else "submitted", user=user,
        details={
            "row_numbers": [w.row_number for w in chosen],
            "listing_ids": created_ids,
            "resubmission": resubmission,
        },
    )
    db.commit()
    db.refresh(batch)
    db.refresh(submission)
    log_audit_event(
        db,
        "VENDOR_CATALOG_IMPORT_CONFIRMED",
        "vendor_import_batch",
        batch.id,
        user=user,
        details={"confirmed_rows": len(chosen), "submission_id": submission.id, "resubmission": resubmission},
    )
    return {
        "status": "success",
        "batch_id": batch.id,
        "submission_id": submission.id,
        "confirmed_rows": len(chosen),
        "created_listing_ids": created_ids,
        "listing_status": "pending_review",
        "approval_status": submission.status,
        "submission_status": submission.status,
        "idempotent_replay": False,
    }


@vendor_workflow_router.get("/me/submissions")
def list_my_catalogue_submissions(
    status_filter: Optional[str] = Query(None, alias="status"),
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    q = db.query(CatalogueSubmission).filter(CatalogueSubmission.vendor_id == v.id)
    if status_filter:
        q = q.filter(CatalogueSubmission.status == status_filter)
    subs = q.order_by(CatalogueSubmission.created_at.desc()).all()
    out = []
    for s in subs:
        batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == s.batch_id).first()
        if not batch:
            continue
        detail = _serialize_detail(db, s, batch, include_history=False, admin=False)
        out.append({
            "id": s.id,
            "batch_id": s.batch_id,
            "filename": batch.filename,
            "file_type": batch.file_type,
            "status": s.status,
            "submitted_at": s.submitted_at.isoformat() if s.submitted_at else None,
            "reviewed_at": s.reviewed_at.isoformat() if s.reviewed_at else None,
            "published_at": s.published_at.isoformat() if s.published_at else None,
            "rejection_reason": s.rejection_reason,
            "correction_notes": s.correction_notes,
            "summary": detail["summary"],
            "can_resubmit": detail["can_resubmit"],
        })
    return out


@vendor_workflow_router.get("/me/submissions/{submission_id}")
def get_my_catalogue_submission(
    submission_id: str,
    user: User = Depends(get_current_user),
    db: Session = Depends(get_db),
):
    v = _require_vendor_caller(db, user)
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    if submission.vendor_id != v.id and not _is_admin(user):
        raise HTTPException(status_code=403, detail="Not authorized to access another vendor's submission")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    return _serialize_detail(db, submission, batch, include_history=True, admin=_is_admin(user))


# ---------------------------------------------------------------------------
# Admin submission review / mapping / publishing endpoints
# ---------------------------------------------------------------------------

@admin_workflow_router.get("/catalogue/submissions")
def list_catalogue_submissions(
    status_filter: Optional[str] = Query(None, alias="status"),
    vendor_id: Optional[str] = Query(None),
    limit: int = Query(100, ge=1, le=300),
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    q = db.query(CatalogueSubmission)
    if status_filter:
        statuses = [s.strip() for s in status_filter.split(",") if s.strip()]
        q = q.filter(CatalogueSubmission.status.in_(statuses))
    if vendor_id:
        q = q.filter(CatalogueSubmission.vendor_id == vendor_id)
    subs = q.order_by(CatalogueSubmission.updated_at.desc()).limit(limit).all()
    out = []
    for s in subs:
        batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == s.batch_id).first()
        if not batch:
            continue
        rows = submission_rows(db, s)
        summary = build_submission_summary(db, s, rows)
        vendor = db.query(Vendor).filter(Vendor.id == s.vendor_id).first()
        out.append({
            **_serialize_submission_brief(s),
            "filename": batch.filename,
            "file_type": batch.file_type,
            "file_size_bytes": batch.file_size_bytes,
            "batch_status": batch.status,
            "vendor_name": vendor.name if vendor else "Unknown",
            "vendor_is_verified": bool(vendor.is_verified) if vendor else False,
            "summary": summary,
        })
    return {"total": len(out), "submissions": out}


@admin_workflow_router.get("/catalogue/submissions/{submission_id}")
def get_catalogue_submission_admin(
    submission_id: str,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")
    return _serialize_detail(db, submission, batch, include_history=True, admin=True)


@admin_workflow_router.get("/catalogue/submissions/{submission_id}/source-url")
def get_catalogue_submission_source_url(
    submission_id: str,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    if not batch or not batch.storage_key:
        raise HTTPException(status_code=404, detail="No private upload object is recorded for this submission")
    try:
        url = get_object_storage().create_signed_get_url(batch.storage_key)
    except ObjectStorageError as exc:
        raise HTTPException(status_code=503, detail="Private upload storage is unavailable") from exc
    return {"url": url, "expires_in": 900, "storage_backend": batch.storage_backend, "filename": batch.filename}


@admin_workflow_router.get("/catalogue/submissions/{submission_id}/history")
def get_catalogue_submission_history_admin(
    submission_id: str,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    return {"submission_id": submission.id, "history": _serialize_history(db, submission)}


def _refresh_submission_after_review(db: Session, submission: CatalogueSubmission) -> None:
    rows = submission_rows(db, submission)
    submission.submitted_rows = sum(1 for r in rows if r.approval_status in {"pending_approval", "approved", "published", "rejected", "correction_requested"})
    submission.approved_rows = sum(1 for r in rows if r.approval_status in {"approved", "published"})
    submission.rejected_rows = sum(1 for r in rows if r.approval_status == "rejected")
    submission.published_rows = sum(1 for r in rows if r.approval_status == "published")
    submission.skipped_rows = sum(1 for r in rows if r.approval_status == "skipped")
    submission.extraction_summary_json = _json_dump(build_submission_summary(db, submission, rows))


def _computed_review_status(rows: List[CatalogueSubmissionRow], previous: str) -> str:
    active = [r for r in rows if r.approval_status != "skipped"]
    if not active:
        return "rejected"
    statuses = {r.approval_status for r in active}
    if statuses <= {"published"}:
        return "published"
    if "published" in statuses:
        return "partially_published"
    if statuses <= {"approved"}:
        return "approved"
    if statuses == {"rejected"}:
        return "rejected"
    if statuses <= {"correction_requested"}:
        return "correction_requested"
    if "pending_approval" in statuses:
        if statuses & {"rejected", "correction_requested"}:
            return "correction_requested"
        return "pending_approval"
    if "correction_requested" in statuses:
        if statuses & {"approved", "published"}:
            return "partially_approved"
        return "correction_requested"
    if "rejected" in statuses:
        if statuses & {"approved", "published"}:
            return "partially_approved"
        return "rejected"
    if statuses <= {"approved", "published"}:
        return "approved"
    return previous


@admin_workflow_router.post("/catalogue/submissions/{submission_id}/review")
def review_catalogue_submission(
    submission_id: str,
    req: SubmissionReviewRequest,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    if not batch:
        raise HTTPException(status_code=404, detail="Import batch not found")

    decision = (req.decision or "").strip().lower()
    if decision in {"approve", "approved"}:
        decision = "approved"
    elif decision in {"reject", "rejected"}:
        decision = "rejected"
    elif decision in {"request_correction", "request-corrections", "correction_requested", "corrections"}:
        decision = "request_correction"
    else:
        raise HTTPException(status_code=400, detail="Decision must be approved, rejected or request_correction")

    reason = (req.reason or req.notes or "").strip()
    notes = (req.notes or "").strip()
    if decision in {"rejected", "request_correction"} and not reason:
        raise HTTPException(status_code=400, detail="A rejection/correction reason is required")

    if submission.status == "draft":
        raise HTTPException(status_code=409, detail="Submission has not been submitted for approval")
    if submission.status in {"published", "partially_published"}:
        raise HTTPException(status_code=409, detail="Submission is already published")
    if submission.status in {"correction_requested", "rejected"} and decision != "approved":
        raise HTTPException(status_code=409, detail="Submission is awaiting vendor corrections")

    rows = submission_rows(db, submission)
    target_ids = set(req.row_ids) if req.row_ids is not None else None
    targets: List[CatalogueSubmissionRow] = []
    for r in rows:
        if r.approval_status in {"skipped", "published"}:
            continue
        if target_ids is not None:
            if r.id not in target_ids and r.source_row_id not in target_ids:
                continue
        else:
            if r.approval_status in {"pending_approval", "approved", "correction_requested", "rejected"}:
                targets.append(r)
            continue
        targets.append(r)
    if not targets:
        raise HTTPException(status_code=400, detail="No reviewable rows found for this decision")

    now_utc = datetime.now(timezone.utc)
    if decision == "approved":
        if not all(r.approval_status in {"pending_approval", "approved"} for r in targets):
            raise HTTPException(status_code=400, detail="Rows awaiting correction or previously rejected cannot be approved without resubmission")
        for r in targets:
            r.approval_status = "approved"
            r.approval_reason = None
            r.reviewed_by = user.id
            r.reviewed_at = now_utc
            if r.listing_id:
                listing = db.query(VendorProductListing).filter(VendorProductListing.id == r.listing_id).first()
                if listing:
                    listing.reviewed_by = user.id
                    listing.reviewed_at = now_utc
                    listing.review_notes = notes or "Approved; awaiting publication"
        submission.decision_reason = notes or reason or None
        add_history(db, submission, "approved", user=user, reason=notes or reason or None, details={"row_numbers": [r.row_number for r in targets]})
    elif decision == "rejected":
        for r in targets:
            r.approval_status = "rejected"
            r.approval_reason = reason
            r.reviewed_by = user.id
            r.reviewed_at = now_utc
            lr = db.query(VendorImportRow).filter(VendorImportRow.id == r.source_row_id).first()
            if lr:
                lr.row_status = "error"
            if r.listing_id:
                listing = db.query(VendorProductListing).filter(VendorProductListing.id == r.listing_id).first()
                if listing and listing.listing_status != "approved":
                    listing.listing_status = "rejected"
                    listing.reviewed_by = user.id
                    listing.reviewed_at = now_utc
                    listing.review_notes = reason
        submission.rejection_reason = reason
        submission.decision_reason = notes or reason
        add_history(db, submission, "rejected", user=user, reason=reason, details={"row_numbers": [r.row_number for r in targets]})
    else:
        for r in targets:
            r.approval_status = "correction_requested"
            r.approval_reason = reason
            r.reviewed_by = user.id
            r.reviewed_at = now_utc
            lr = db.query(VendorImportRow).filter(VendorImportRow.id == r.source_row_id).first()
            if lr:
                lr.row_status = "error"
            if r.listing_id:
                listing = db.query(VendorProductListing).filter(VendorProductListing.id == r.listing_id).first()
                if listing and listing.listing_status != "approved":
                    listing.listing_status = "rejected"
                    listing.reviewed_by = user.id
                    listing.reviewed_at = now_utc
                    listing.review_notes = reason
        submission.correction_notes = reason
        submission.decision_reason = notes or reason
        add_history(db, submission, "correction_requested", user=user, reason=reason, details={"row_numbers": [r.row_number for r in targets]})

    submission.reviewed_by = user.id
    submission.reviewed_at = now_utc
    computed = _computed_review_status(rows, submission.status)
    if decision in {"rejected", "request_correction"} and any(r.approval_status in {"rejected", "correction_requested"} for r in rows):
        if computed in {"pending_approval", "approved"}:
            computed = "correction_requested"
    submission.status = computed
    if computed in {"correction_requested", "rejected", "partially_approved"} or decision in {"rejected", "request_correction"}:
        batch.status = "correction_requested"
    elif computed == "approved":
        batch.status = "confirmed"
    _refresh_submission_after_review(db, submission)
    db.commit()
    db.refresh(submission)
    db.refresh(batch)
    log_audit_event(
        db,
        "CATALOGUE_SUBMISSION_REVIEWED",
        "catalogue_submission",
        submission.id,
        user=user,
        details={"decision": decision, "reason": reason or None, "row_numbers": [r.row_number for r in targets], "status": submission.status},
    )
    return _serialize_detail(db, submission, batch, include_history=True, admin=True)


def _update_row_corrected_values(wrow: CatalogueSubmissionRow, updates: Dict[str, Any]) -> None:
    base, extracted = row_validation_source(wrow)
    merged = dict(base) if isinstance(base, dict) else {}
    if not merged:
        merged = dict(extracted) if isinstance(extracted, dict) else {}
    for k, v in updates.items():
        if v is not None:
            merged[k] = v
    norm, _ = validate_row_detailed(merged)
    _set_canonical_from_norm(wrow, norm)
    wrow.corrected_json = _json_dump(merged)
    wrow.is_corrected = True
    wrow.requires_manual_correction = False


@admin_workflow_router.post("/catalogue/submissions/{submission_id}/rows/{row_id}/map")
def map_catalogue_submission_row(
    submission_id: str,
    row_id: str,
    req: SubmissionRowMapRequest,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    vendor = db.query(Vendor).filter(Vendor.id == submission.vendor_id).first()
    if not batch or not vendor:
        raise HTTPException(status_code=404, detail="Submission context not found")
    if submission.status in {"published", "partially_published"}:
        raise HTTPException(status_code=409, detail="Submission is already published")
    wrow = _find_workflow_row(db, submission, row_id)
    if not wrow:
        raise HTTPException(status_code=404, detail="Submission row not found")

    details = _json_load(wrow.match_details_json, {}) or {}
    manual = bool(details.get("manual_mapping"))
    touched_mapping = False
    updates: Dict[str, Any] = {}
    category_only_change = False

    if req.category_id:
        cat = db.query(Category).filter(Category.id == req.category_id).first()
        if not cat:
            raise HTTPException(status_code=400, detail="category_id not found")
        wrow.matched_category_id = cat.id
        details["category"] = {"provided": cat.name, "matched": True, "id": cat.id, "name": cat.name, "mapped_by_admin": True}
        updates["category_name"] = cat.name
        category_only_change = True
    if req.subcategory_id:
        sub = db.query(Subcategory).filter(Subcategory.id == req.subcategory_id).first()
        if not sub:
            raise HTTPException(status_code=400, detail="subcategory_id not found")
        if req.category_id and sub.category_id != req.category_id:
            raise HTTPException(status_code=400, detail="subcategory does not belong to category_id")
        cat = db.query(Category).filter(Category.id == sub.category_id).first()
        wrow.matched_subcategory_id = sub.id
        wrow.matched_category_id = sub.category_id
        details["subcategory"] = {"provided": sub.name, "matched": True, "id": sub.id, "name": sub.name, "mapped_by_admin": True}
        details["category"] = {"provided": cat.name if cat else None, "matched": True, "id": sub.category_id, "name": cat.name if cat else None, "mapped_by_admin": True}
        updates["category_name"] = cat.name if cat else None
        updates["subcategory_name"] = sub.name
        category_only_change = True

    if req.material_id:
        mat = db.query(Material).filter(or_(Material.id == req.material_id, Material.material_code == req.material_id)).first()
        if not mat:
            raise HTTPException(status_code=400, detail="material_id not found")
        if req.category_id and mat.category_id != req.category_id:
            raise HTTPException(status_code=400, detail="material does not belong to category_id")
        cat = db.query(Category).filter(Category.id == mat.category_id).first()
        sub = db.query(Subcategory).filter(Subcategory.id == mat.subcategory_id).first()
        wrow.matched_material_id = mat.id
        wrow.matched_category_id = mat.category_id
        wrow.matched_subcategory_id = mat.subcategory_id
        wrow.match_confidence = "admin_mapped"
        details["material"] = {"provided": req.material_id, "matched": True, "id": mat.id, "name": mat.name, "material_code": mat.material_code, "confidence": "admin_mapped"}
        details["category"] = {"provided": cat.name if cat else None, "matched": True, "id": mat.category_id, "name": cat.name if cat else None, "mapped_by_admin": True}
        details["subcategory"] = {"provided": sub.name if sub else None, "matched": True, "id": mat.subcategory_id, "name": sub.name if sub else None, "mapped_by_admin": True}
        updates["category_name"] = cat.name if cat else None
        updates["subcategory_name"] = sub.name if sub else None
        touched_mapping = True
    if req.brand_id:
        brand = db.query(Brand).filter(Brand.id == req.brand_id).first()
        if not brand:
            raise HTTPException(status_code=400, detail="brand_id not found")
        wrow.matched_brand_id = brand.id
        wrow.matched_manufacturer_id = brand.manufacturer_id
        details["brand"] = {"provided": brand.name, "matched": True, "brand_id": brand.id, "brand_name": brand.name, "manufacturer_id": brand.manufacturer_id, "mapped_by_admin": True}
        details["brand_override"] = {"brand_id": brand.id, "manufacturer_id": brand.manufacturer_id, "brand_name": brand.name}
    if req.manufacturer_id:
        mfr = db.query(Manufacturer).filter(Manufacturer.id == req.manufacturer_id).first()
        if not mfr:
            raise HTTPException(status_code=400, detail="manufacturer_id not found")
        wrow.matched_manufacturer_id = mfr.id
        details["brand"] = {**(details.get("brand") or {}), "manufacturer_id": mfr.id, "manufacturer_name": mfr.name, "mapped_by_admin": True}
        prev_override = details.get("brand_override") or {}
        details["brand_override"] = {**prev_override, "manufacturer_id": mfr.id, "manufacturer_name": mfr.name}
        if not req.brand_id and "brand_id" not in details["brand_override"]:
            details["brand_override"]["brand_id"] = None
    if req.product_id:
        product = db.query(CatalogueProduct).filter(CatalogueProduct.id == req.product_id).first()
        if not product:
            raise HTTPException(status_code=400, detail="product_id not found")
        if wrow.matched_material_id and product.material_id != wrow.matched_material_id:
            raise HTTPException(status_code=400, detail="product does not belong to the mapped material")
        mat = db.query(Material).filter(Material.id == product.material_id).first()
        cat = db.query(Category).filter(Category.id == mat.category_id).first() if mat else None
        sub = db.query(Subcategory).filter(Subcategory.id == mat.subcategory_id).first() if mat else None
        wrow.matched_material_id = product.material_id
        wrow.matched_product_id = product.id
        if mat:
            wrow.matched_category_id = mat.category_id
            wrow.matched_subcategory_id = mat.subcategory_id
            details["category"] = {"provided": cat.name if cat else None, "matched": True, "id": mat.category_id, "name": cat.name if cat else None, "mapped_by_admin": True}
            details["subcategory"] = {"provided": sub.name if sub else None, "matched": True, "id": mat.subcategory_id, "name": sub.name if sub else None, "mapped_by_admin": True}
            details["material"] = {"matched": True, "id": mat.id, "name": mat.name, "material_code": mat.material_code, "confidence": "admin_mapped", "via_product": True}
            updates["category_name"] = cat.name if cat else None
            updates["subcategory_name"] = sub.name if sub else None
        if product.brand_id:
            wrow.matched_brand_id = product.brand_id
            wrow.matched_manufacturer_id = product.manufacturer_id
        wrow.match_confidence = "admin_mapped"
        details["product"] = {"matched": True, "id": product.id, "name": product.name, "model_name": product.model_name, "mapped_by_admin": True}
        touched_mapping = True
    if req.variant_id:
        from packages.db.models import CatalogueProductVariant
        variant = db.query(CatalogueProductVariant).filter(CatalogueProductVariant.id == req.variant_id).first()
        if not variant:
            raise HTTPException(status_code=400, detail="variant_id not found")
        wrow.matched_variant_id = variant.id
        wrow.matched_product_id = variant.product_id
        wrow.match_confidence = "admin_mapped"
        details["variant"] = {"matched": True, "id": variant.id, "variant_name": variant.variant_name, "mapped_by_admin": True}
        touched_mapping = True

    if req.duplicate_action is not None:
        action = req.duplicate_action.strip().lower()
        allowed = {"pending", "skip", "create_new", "update_existing", "merge_existing", "link_existing", "resolve_existing"}
        if action not in allowed:
            raise HTTPException(status_code=400, detail="Unsupported duplicate_action")
        if action in {"update_existing", "merge_existing", "link_existing", "resolve_existing"}:
            if not req.duplicate_target_type or not req.duplicate_target_id:
                raise HTTPException(status_code=400, detail="duplicate_target_type and duplicate_target_id are required")
            wrow.duplicate_action = action
            wrow.duplicate_target_type = req.duplicate_target_type
            wrow.duplicate_target_id = req.duplicate_target_id
        elif action == "skip":
            wrow.duplicate_action = "skip"
            wrow.duplicate_target_type = req.duplicate_target_type
            wrow.duplicate_target_id = req.duplicate_target_id
            wrow.approval_status = "skipped"
            wrow.approval_reason = "Skipped as duplicate by admin"
        else:
            wrow.duplicate_action = action
            wrow.duplicate_target_type = None
            wrow.duplicate_target_id = None
            if wrow.approval_status == "skipped":
                wrow.approval_status = "draft"

    if touched_mapping:
        details["manual_mapping"] = True
    wrow.match_details_json = _json_dump(details)
    if updates:
        _update_row_corrected_values(wrow, updates)
        details = _json_load(wrow.match_details_json, {}) or details
        if touched_mapping:
            details["manual_mapping"] = True
        wrow.match_details_json = _json_dump(details)

    revalidate_submission(db, submission, batch, vendor)
    add_history(
        db, submission, "row_mapped", user=user, row_id=wrow.id,
        details={"row_number": wrow.row_number, "mapped": {k: v for k, v in req.dict().items() if v is not None}},
    )
    _refresh_submission_after_review(db, submission)
    db.commit()
    db.refresh(wrow)
    log_audit_event(db, "CATALOGUE_SUBMISSION_ROW_MAPPED", "catalogue_submission_row", wrow.id, user=user, details={"row_number": wrow.row_number})
    return _serialize_row_with_legacy(db, wrow)


@admin_workflow_router.post("/catalogue/submissions/{submission_id}/category-proposals/{proposal_id}/review")
def review_category_proposal(
    submission_id: str,
    proposal_id: str,
    req: CategoryProposalReviewRequest,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    proposal = (
        db.query(CatalogueCategoryProposal)
        .filter(CatalogueCategoryProposal.id == proposal_id, CatalogueCategoryProposal.submission_id == submission.id)
        .first()
    )
    if not proposal:
        raise HTTPException(status_code=404, detail="Category proposal not found")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    vendor = db.query(Vendor).filter(Vendor.id == submission.vendor_id).first()
    if not batch or not vendor:
        raise HTTPException(status_code=404, detail="Submission context not found")
    if proposal.status != "pending":
        raise HTTPException(status_code=409, detail="Proposal has already been reviewed")

    decision = (req.decision or "").strip().lower()
    if decision not in {"approve", "map_existing", "reject"}:
        raise HTTPException(status_code=400, detail="Decision must be approve, map_existing or reject")
    now_utc = datetime.now(timezone.utc)
    category: Optional[Category] = None
    subcategory: Optional[Subcategory] = None

    if decision == "reject":
        if not (req.reason or req.notes or "").strip():
            raise HTTPException(status_code=400, detail="A reason is required when rejecting a category proposal")
        proposal.status = "rejected"
        proposal.review_notes = req.reason or req.notes
    elif decision == "map_existing":
        cat = db.query(Category).filter(Category.id == req.category_id).first() if req.category_id else None
        sub = db.query(Subcategory).filter(Subcategory.id == req.subcategory_id).first() if req.subcategory_id else None
        if not cat and not sub:
            raise HTTPException(status_code=400, detail="Provide an existing category_id or subcategory_id")
        if sub:
            cat = db.query(Category).filter(Category.id == sub.category_id).first()
        elif cat and req.subcategory_id is None:
            sub = db.query(Subcategory).filter(Subcategory.category_id == cat.id).order_by(Subcategory.name.asc()).first()
            if not sub:
                raise HTTPException(status_code=400, detail="Selected category has no subcategory; choose a subcategory_id")
        if not cat or not sub or sub.category_id != cat.id:
            raise HTTPException(status_code=400, detail="Subcategory must belong to the selected category")
        category, subcategory = cat, sub
        proposal.status = "mapped_existing"
        proposal.mapped_category_id = cat.id
        proposal.mapped_subcategory_id = sub.id
        proposal.review_notes = req.notes or req.reason
    else:
        norm_proposed = norm_text(proposal.proposed_name)
        norm_parent = norm_text(proposal.proposed_parent_name)
        parent_cat = None
        if norm_parent:
            for c in db.query(Category).all():
                if norm_text(c.name) == norm_parent or norm_text(c.slug) == norm_parent:
                    parent_cat = c
                    break
        if parent_cat:
            # Proposed name is a new subcategory under an existing category.
            category = parent_cat
            for s in db.query(Subcategory).filter(Subcategory.category_id == category.id).all():
                if norm_text(s.name) == norm_proposed or norm_text(s.slug) == norm_proposed:
                    subcategory = s
                    break
            if not subcategory:
                slug = slugify(proposal.proposed_name)
                if db.query(Subcategory).filter(Subcategory.category_id == category.id, Subcategory.slug == slug).first():
                    slug = f"{slug}-{proposal.id[-6:]}"
                subcategory = Subcategory(category_id=category.id, name=proposal.proposed_name[:255], slug=slug[:255])
                db.add(subcategory)
                db.flush()
        else:
            # Treat as a new category proposal (reuse if an equivalent exists to avoid duplicates).
            for c in db.query(Category).all():
                if norm_text(c.name) == norm_proposed or norm_text(c.slug) == norm_proposed:
                    category = c
                    break
            if not category:
                slug = slugify(proposal.proposed_name)
                if db.query(Category).filter(Category.slug == slug).first():
                    slug = f"{slug}-{proposal.id[-6:]}"
                category = Category(name=proposal.proposed_name[:255], slug=slug[:255])
                db.add(category)
                db.flush()
            sub_name = proposal.proposed_parent_name or proposal.proposed_name
            for s in db.query(Subcategory).filter(Subcategory.category_id == category.id).all():
                if norm_text(s.name) == norm_text(sub_name) or norm_text(s.slug) == norm_text(sub_name):
                    subcategory = s
                    break
            if not subcategory:
                slug_base = slugify(sub_name)
                slug = slug_base
                if db.query(Subcategory).filter(Subcategory.category_id == category.id, Subcategory.slug == slug).first():
                    slug = f"{slug_base}-{proposal.id[-6:]}"
                subcategory = Subcategory(category_id=category.id, name=sub_name[:255], slug=slug[:255])
                db.add(subcategory)
                db.flush()
        proposal.status = "approved"
        proposal.mapped_category_id = category.id
        proposal.mapped_subcategory_id = subcategory.id
        proposal.review_notes = req.notes or req.reason

    proposal.reviewed_by = user.id
    proposal.reviewed_at = now_utc
    affected_rows = db.query(CatalogueSubmissionRow).filter(CatalogueSubmissionRow.category_proposal_id == proposal.id).all()
    for r in affected_rows:
        prev_details = _json_load(r.match_details_json, {}) or {}
        _update_row_corrected_values(r, {"category_name": category.name, "subcategory_name": subcategory.name})
        prev_details["category"] = {"provided": category.name, "matched": True, "id": category.id, "name": category.name, "via_proposal": proposal.id}
        prev_details["subcategory"] = {"provided": subcategory.name, "matched": True, "id": subcategory.id, "name": subcategory.name, "via_proposal": proposal.id}
        prev_details["manual_mapping"] = False
        r.matched_category_id = category.id
        r.matched_subcategory_id = subcategory.id
        r.match_details_json = _json_dump(prev_details)
        revalidate_submission(db, submission, batch, vendor)
    add_history(
        db, submission, "category_proposal_reviewed", user=user, row_id=proposal.row_id,
        reason=proposal.review_notes,
        details={"proposal_id": proposal.id, "decision": decision, "category_id": category.id if category else None, "subcategory_id": subcategory.id if subcategory else None},
    )
    _refresh_submission_after_review(db, submission)
    db.commit()
    db.refresh(proposal)
    log_audit_event(
        db, "CATALOGUE_CATEGORY_PROPOSAL_REVIEWED", "catalogue_category_proposal", proposal.id, user=user,
        details={"decision": decision, "status": proposal.status, "submission_id": submission.id},
    )
    return {
        "proposal": _serialize_proposal(proposal),
        "submission_id": submission.id,
        "status": proposal.status,
    }


@admin_workflow_router.post("/catalogue/submissions/{submission_id}/publish")
def publish_catalogue_submission(
    submission_id: str,
    req: SubmissionPublishRequest,
    user=Depends(require_roles("admin")),
    db: Session = Depends(get_db),
):
    submission = get_submission_by_id(db, submission_id)
    if not submission:
        raise HTTPException(status_code=404, detail="Catalogue submission not found")
    batch = db.query(VendorImportBatch).filter(VendorImportBatch.id == submission.batch_id).first()
    vendor = db.query(Vendor).filter(Vendor.id == submission.vendor_id).first()
    if not batch or not vendor:
        raise HTTPException(status_code=404, detail="Submission context not found")

    rows = submission_rows(db, submission)
    wanted = set(req.row_ids) if req.row_ids is not None else None
    targets = []
    for r in rows:
        if wanted is not None and r.id not in wanted and r.source_row_id not in wanted:
            continue
        if r.approval_status == "approved":
            if r.duplicate_action == "skip":
                continue
            targets.append(r)
    if not targets:
        already = [r for r in rows if r.approval_status == "published"]
        if already:
            return {
                "status": "success",
                "submission_id": submission.id,
                "submission_status": submission.status,
                "published": [],
                "published_rows": 0,
                "already_published": True,
            }
        if submission.status == "draft" or any(r.approval_status == "pending_approval" for r in rows):
            raise HTTPException(status_code=409, detail="Submission must be approved before publication")
        raise HTTPException(status_code=400, detail="No approved rows available for publication")

    # Validate every target before mutating so publication is atomic.
    unmapped = [r.row_number for r in targets if not r.matched_material_id]
    if unmapped:
        raise HTTPException(
            status_code=422,
            detail=f"Row(s) {unmapped} are not mapped to an existing catalogue material. Map them before publishing.",
        )
    update_targets: Dict[str, VendorProductListing] = {}
    for r in targets:
        if r.duplicate_action in {"update_existing", "merge_existing"} and r.duplicate_target_type == "vendor_listing" and r.duplicate_target_id:
            listing = db.query(VendorProductListing).filter(VendorProductListing.id == r.duplicate_target_id).first()
            if not listing or listing.vendor_id != vendor.id:
                raise HTTPException(status_code=400, detail=f"Row {r.row_number}: update target listing is missing or belongs to another vendor")
            update_targets[r.id] = listing

    published: List[Dict[str, Any]] = []
    try:
        for r in targets:
            result = publish_row(
                db, submission, r, vendor, user,
                update_existing_target=update_targets.get(r.id),
            )
            published.append(result)
        now_utc = datetime.now(timezone.utc)
        submission.published_at = submission.published_at or now_utc
        remaining_approved = any(x.approval_status == "approved" for x in rows)
        pending = any(x.approval_status == "pending_approval" for x in rows)
        if remaining_approved or pending:
            submission.status = "partially_published"
        else:
            mixed = [x for x in rows if x.approval_status in {"rejected", "correction_requested"}]
            published_any = any(x.approval_status == "published" for x in rows)
            submission.status = "partially_published" if (mixed and published_any) else ("published" if not mixed else "partially_published")
        _refresh_submission_after_review(db, submission)
        add_history(
            db, submission, "published", user=user,
            details={"published_rows": published, "submission_status": submission.status},
        )
        db.commit()
    except HTTPException:
        db.rollback()
        raise
    except Exception as exc:
        db.rollback()
        raise HTTPException(status_code=500, detail=f"Publication failed and was rolled back: {str(exc)[:160]}")

    db.refresh(submission)
    db.refresh(batch)
    log_audit_event(
        db,
        "CATALOGUE_SUBMISSION_PUBLISHED",
        "catalogue_submission",
        submission.id,
        user=user,
        details={"published_rows": len(published), "submission_status": submission.status},
    )
    return {
        "status": "success",
        "submission_id": submission.id,
        "submission_status": submission.status,
        "published_rows": len(published),
        "published": published,
        "already_published": False,
    }
