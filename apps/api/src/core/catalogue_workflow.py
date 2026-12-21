"""Catalogue upload workflow: matching, duplicate detection, validation, approval and publishing."""

from __future__ import annotations

import json
import re
from datetime import datetime, timezone
from difflib import SequenceMatcher
from typing import Any, Dict, List, Optional, Tuple

from sqlalchemy import func, or_
from sqlalchemy.orm import Session

from apps.api.src.core.catalog_import import (
    validate_and_normalize_import_row,
    validate_row_detailed,
)
from packages.db.models import (
    Brand,
    BrandAlias,
    CatalogueApprovalHistory,
    CatalogueCategoryProposal,
    CatalogueMaterialProductLink,
    CatalogueOrderableVariant,
    CatalogueProduct,
    CatalogueProductSpec,
    CatalogueProductVariant,
    CataloguePublicationRecord,
    CatalogueSubmission,
    CatalogueSubmissionRow,
    Category,
    Manufacturer,
    Material,
    MaterialAlias,
    Subcategory,
    Vendor,
    VendorImportBatch,
    VendorImportRow,
    VendorMaterialMapping,
    VendorProductListing,
)

ACTIVE_LISTING_STATUSES = {"pending_review", "approved", "rejected"}
TERMINAL_SUBMISSION_STATUSES = {"published", "partially_published"}


def _now() -> datetime:
    return datetime.now(timezone.utc)


def norm_text(value: Any) -> str:
    return re.sub(r"[^a-z0-9]+", " ", str(value or "").lower()).strip()


def slugify(value: str) -> str:
    return re.sub(r"[^a-z0-9]+", "-", str(value or "").lower()).strip("-") or "uncategorized"


def _json_load(text: Optional[str], fallback):
    if not text:
        return fallback
    try:
        parsed = json.loads(text)
        return parsed if parsed is not None else fallback
    except Exception:
        return fallback


def _json_dump(value: Any) -> Optional[str]:
    return json.dumps(value, ensure_ascii=False) if value is not None else None


def _row_locations(raw: Any) -> List[str]:
    if isinstance(raw, list):
        return [str(x).strip() for x in raw if str(x).strip()]
    if not raw:
        return []
    try:
        parsed = json.loads(raw)
        if isinstance(parsed, list):
            return [str(x).strip() for x in parsed if str(x).strip()]
    except Exception:
        pass
    return [x.strip() for x in str(raw).split(",") if x.strip()]


def _tokens(value: Any) -> set[str]:
    return {t for t in norm_text(value).split() if len(t) >= 2}


def _similarity(a: str, b: str) -> float:
    na, nb = norm_text(a), norm_text(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    ratio = SequenceMatcher(None, na, nb).ratio()
    ta, tb = _tokens(na), _tokens(nb)
    if ta and tb:
        jaccard = len(ta & tb) / len(ta | tb)
        ratio = max(ratio, (jaccard * 0.75) + (ratio * 0.25))
    return round(ratio, 4)


def row_values(wrow: CatalogueSubmissionRow) -> Dict[str, Any]:
    """Canonical current (possibly corrected) values for a workflow row."""
    extracted = _json_load(wrow.extracted_json, {})
    corrected = _json_load(wrow.corrected_json, {})
    return {
        "product_name": wrow.product_name,
        "category_name": wrow.category_name,
        "subcategory_name": wrow.subcategory_name,
        "material_type": wrow.material_type,
        "model_name": wrow.model_name,
        "sku_code": wrow.sku_code,
        "description": wrow.description,
        "specification": wrow.specification,
        "specifications_json": wrow.specifications_json,
        "brand": wrow.brand,
        "vendor_name": wrow.vendor_name,
        "unit": wrow.unit,
        "unit_price_paise": int(wrow.unit_price_paise) if wrow.unit_price_paise is not None else None,
        "gst_rate_bps": int(wrow.gst_rate_bps) if wrow.gst_rate_bps is not None else None,
        "gst_included": bool(wrow.gst_included),
        "availability_status": wrow.availability_status,
        "min_order_qty": int(wrow.min_order_qty) if wrow.min_order_qty is not None else None,
        "delivery_locations": _row_locations(wrow.delivery_locations),
        "source_document": wrow.source_document,
        "source_page": wrow.source_page,
        "source_row_ref": wrow.source_row_ref,
        "extraction_confidence": wrow.extraction_confidence or "high",
        "requires_manual_correction": bool(wrow.requires_manual_correction),
        "original": extracted,
        "corrected": corrected,
        "material_ref": corrected.get("material_ref") or extracted.get("material_ref"),
    }


def row_validation_source(wrow: CatalogueSubmissionRow) -> Dict[str, Any]:
    extracted = _json_load(wrow.extracted_json, {}) or {}
    corrected = _json_load(wrow.corrected_json, {}) or {}
    base = corrected if (wrow.is_corrected and corrected) else extracted
    if not isinstance(base, dict):
        base = {}
    if not isinstance(extracted, dict):
        extracted = {}
    return base, extracted


def _values_for_validation(wrow: CatalogueSubmissionRow) -> Dict[str, Any]:
    base, extracted = row_validation_source(wrow)

    def pick(key: str, fallback: Any = "") -> Any:
        if key in base and base.get(key) is not None:
            return base.get(key)
        if key in extracted and extracted.get(key) is not None:
            return extracted.get(key)
        return fallback

    price_fallback = (wrow.unit_price_paise / 100.0) if wrow.unit_price_paise is not None else ""
    gst_fallback = wrow.gst_rate_bps if wrow.gst_rate_bps is not None else ""
    return {
        "product_name": pick("product_name", wrow.product_name or ""),
        "category_name": pick("category_name", wrow.category_name or ""),
        "subcategory_name": pick("subcategory_name", wrow.subcategory_name or ""),
        "material_type": pick("material_type", wrow.material_type or ""),
        "model_name": pick("model_name", wrow.model_name or ""),
        "sku_code": pick("sku_code", wrow.sku_code or ""),
        "description": pick("description", wrow.description or ""),
        "specification": pick("specification", wrow.specification or ""),
        "specifications": pick("specifications", wrow.specifications_json or ""),
        "brand": pick("brand", wrow.brand or ""),
        "vendor_name": pick("vendor_name", wrow.vendor_name or ""),
        "unit": pick("unit", wrow.unit or "Unit"),
        "unit_price": pick("unit_price", pick("unit_price_inr", price_fallback)),
        "gst_rate": pick("gst_rate", pick("gst_rate_bps", gst_fallback)),
        "gst_included": pick("gst_included", wrow.gst_included),
        "availability_status": pick("availability_status", wrow.availability_status or "in_stock"),
        "min_order_qty": pick("min_order_qty", wrow.min_order_qty if wrow.min_order_qty is not None else ""),
        "delivery_locations": pick("delivery_locations", _row_locations(wrow.delivery_locations)),
        "source_document": pick("source_document", wrow.source_document or ""),
        "source_page": pick("source_page", wrow.source_page if wrow.source_page is not None else ""),
        "source_row_ref": pick("source_row_ref", wrow.source_row_ref or ""),
        "material_ref": pick("material_ref", ""),
        "_extraction_confidence": pick("_extraction_confidence", wrow.extraction_confidence or "high"),
        "_requires_manual_correction": "true" if (wrow.requires_manual_correction and not wrow.is_corrected) else "",
    }


class MatchContext:
    """Preloaded reference data used to evaluate every row in a submission."""

    def __init__(self, db: Session, vendor: Vendor, batch_id: Optional[str] = None):
        self.db = db
        self.vendor = vendor
        self.batch_id = batch_id
        self.categories = db.query(Category).all()
        self.subcategories = db.query(Subcategory).all()
        self.cat_by_id = {c.id: c for c in self.categories}
        self.sub_by_id = {s.id: s for s in self.subcategories}
        self.cat_by_norm: Dict[str, Category] = {}
        for c in self.categories:
            self.cat_by_norm.setdefault(norm_text(c.name), c)
            self.cat_by_norm.setdefault(norm_text(c.slug), c)
        self.sub_by_cat_norm: Dict[Tuple[str, str], Subcategory] = {}
        self.sub_by_norm: Dict[str, List[Subcategory]] = {}
        for s in self.subcategories:
            n = norm_text(s.name)
            self.sub_by_cat_norm[(s.category_id, n)] = s
            self.sub_by_norm.setdefault(n, []).append(s)
            self.sub_by_cat_norm[(s.category_id, norm_text(s.slug))] = s

        self.materials = db.query(Material).filter(Material.is_active == True).all()
        self.mat_by_id: Dict[str, Material] = {}
        self.mat_by_norm: Dict[str, List[Material]] = {}
        self.mats_by_sub: Dict[str, List[Material]] = {}
        for m in self.materials:
            self.mat_by_id[m.id] = m
            self.mat_by_norm.setdefault(norm_text(m.name), []).append(m)
            if m.material_code:
                self.mat_by_norm.setdefault(norm_text(m.material_code), []).append(m)
            self.mats_by_sub.setdefault(m.subcategory_id, []).append(m)
        self.aliases_by_norm: Dict[str, Material] = {}
        for alias in db.query(MaterialAlias).all():
            m = self.mat_by_id.get(alias.material_id)
            if m:
                self.aliases_by_norm.setdefault(norm_text(alias.alias_name), m)

        self.brands = db.query(Brand).all()
        self.brand_by_id = {b.id: b for b in self.brands}
        self.brand_by_norm: Dict[str, Brand] = {}
        for b in self.brands:
            self.brand_by_norm.setdefault(norm_text(b.name), b)
        for bal in db.query(BrandAlias).all():
            b = self.brand_by_id.get(bal.brand_id)
            if b:
                self.brand_by_norm.setdefault(norm_text(bal.alias_name), b)
        self.manufacturers = db.query(Manufacturer).all()
        self.mfr_by_id = {m.id: m for m in self.manufacturers}
        self.mfr_by_norm = {norm_text(m.name): m for m in self.manufacturers}

        self.existing_listings = (
            db.query(VendorProductListing)
            .filter(VendorProductListing.vendor_id == vendor.id)
            .all()
        )
        self.existing_listing_cache = [
            {
                "id": l.id,
                "product_name": l.product_name,
                "brand": l.brand,
                "specification": l.specification,
                "unit": l.unit,
                "unit_price_paise": int(l.unit_price_paise) if l.unit_price_paise is not None else None,
                "gst_rate_bps": int(l.gst_rate_bps) if l.gst_rate_bps is not None else None,
                "min_order_qty": int(l.min_order_qty) if l.min_order_qty is not None else None,
                "material_id": l.material_id,
                "listing_status": l.listing_status,
                "is_active": bool(l.is_active),
                "import_batch_id": l.import_batch_id,
            }
            for l in self.existing_listings
            if l.is_active and l.import_batch_id != batch_id
        ]


def _category_and_subcategory(ctx: MatchContext, vals: Dict[str, Any], errors: List[Dict[str, Any]]) -> Tuple[Optional[str], Optional[str], Dict[str, Any], List[str]]:
    details: Dict[str, Any] = {"category": {}, "subcategory": {}}
    unmatched: List[str] = []
    cat_name = vals.get("category_name")
    sub_name = vals.get("subcategory_name")
    cat: Optional[Category] = None
    sub: Optional[Subcategory] = None

    if cat_name:
        cat = ctx.cat_by_norm.get(norm_text(cat_name))
        details["category"] = {
            "provided": cat_name,
            "matched": bool(cat),
            "id": cat.id if cat else None,
            "name": cat.name if cat else None,
        }
        if not cat:
            unmatched.append(cat_name)
    if sub_name:
        nsub = norm_text(sub_name)
        if cat:
            sub = ctx.sub_by_cat_norm.get((cat.id, nsub))
        else:
            candidates = ctx.sub_by_norm.get(nsub, [])
            if len(candidates) == 1:
                sub = candidates[0]
                cat = ctx.cat_by_id.get(sub.category_id)
        details["subcategory"] = {
            "provided": sub_name,
            "matched": bool(sub),
            "id": sub.id if sub else None,
            "name": sub.name if sub else None,
        }
        if not sub:
            unmatched.append(f"{cat.name if cat else (cat_name or 'Uncategorised')} / {sub_name}")
    return (cat.id if cat else None), (sub.id if sub else None), details, unmatched


def _match_material(ctx: MatchContext, vals: Dict[str, Any], cat_id: Optional[str], sub_id: Optional[str], errors: List[Dict[str, Any]]) -> Tuple[Optional[Material], str, Dict[str, Any]]:
    details: Dict[str, Any] = {"provided": vals.get("material_ref") or vals.get("product_name"), "candidates": []}
    ref = str(vals.get("material_ref") or "").strip()
    pname = str(vals.get("product_name") or "").strip()
    matched: Optional[Material] = None
    confidence = "unmatched"
    exact_match = False

    if ref:
        m = ctx.mat_by_id.get(ref)
        if not m:
            cands = ctx.mat_by_norm.get(norm_text(ref), [])
            m = cands[0] if len(cands) == 1 else None
        if m:
            matched = m
            confidence = "exact"
            exact_match = True
    if not matched and pname:
        cands = ctx.mat_by_norm.get(norm_text(pname), [])
        if len(cands) == 1:
            matched = cands[0]
            confidence = "exact"
            exact_match = True
        elif len(cands) > 1:
            if sub_id:
                narrowed = [m for m in cands if m.subcategory_id == sub_id]
                if len(narrowed) == 1:
                    matched = narrowed[0]
                    confidence = "exact"
                    exact_match = True
            details["candidates"] = [{"id": m.id, "name": m.name, "confidence": "exact"} for m in cands[:5]]
            if matched:
                details["candidates"] = [{"id": matched.id, "name": matched.name, "confidence": "exact"}]
    if not matched and pname:
        alias_m = ctx.aliases_by_norm.get(norm_text(pname))
        if alias_m:
            matched = alias_m
            confidence = "high"
            exact_match = True
    if not matched and pname:
        pool = ctx.mats_by_sub.get(sub_id, []) if sub_id else ctx.materials
        if not pool:
            pool = ctx.materials
        scores: List[Tuple[float, Material]] = []
        nt = _tokens(pname)
        for m in pool:
            nm = norm_text(m.name)
            if not nm:
                continue
            ratio = SequenceMatcher(None, norm_text(pname), nm).ratio()
            mt = _tokens(m.name)
            shared = len(nt & mt)
            jaccard = (shared / len(nt | mt)) if (nt and mt) else 0.0
            score = max(ratio, (jaccard * 0.85) + (ratio * 0.15))
            if shared >= 2 and jaccard >= 0.6:
                score = max(score, 0.8)
            if score >= 0.72:
                scores.append((round(score, 4), m))
        scores.sort(key=lambda x: x[0], reverse=True)
        if scores:
            details["candidates"] = [
                {"id": m.id, "name": m.name, "confidence": "fuzzy", "score": s}
                for s, m in scores[:5]
            ]
            top_score, top_mat = scores[0]
            unique_winner = len(scores) == 1 or (top_score - scores[1][0]) >= 0.04
            if unique_winner and top_score >= 0.8:
                matched = top_mat
                confidence = "fuzzy"
            elif unique_winner and top_score >= 0.72:
                matched = top_mat
                confidence = "low_confidence"

    if matched:
        if confidence == "low_confidence":
            details["ambiguous"] = True
            # Low-confidence fuzzy matches are suggestions, not automatic links.
            details["suggested_id"] = matched.id
            details["suggested_name"] = matched.name
            errors.append({
                "field": "material",
                "code": "uncertain_material_match",
                "message": f"Possible material match '{matched.name}' is uncertain; confirm or map it explicitly.",
                "severity": "warning",
            })
            matched_for_fields = matched
            confidence = "fuzzy"
            matched = matched_for_fields
        details.update({
            "matched": True,
            "id": matched.id,
            "name": matched.name,
            "material_code": matched.material_code,
            "confidence": confidence,
        })
        if exact_match:
            if cat_id and matched.category_id != cat_id:
                errors.append({
                    "field": "category_name",
                    "code": "category_mismatch",
                    "message": f"Category does not match catalogue material '{matched.name}'.",
                    "severity": "error",
                })
            if sub_id and matched.subcategory_id != sub_id:
                errors.append({
                    "field": "subcategory_name",
                    "code": "subcategory_mismatch",
                    "message": f"Subcategory does not match catalogue material '{matched.name}'.",
                    "severity": "error",
                })
        return matched, confidence, details
    details.update({"matched": False, "id": None, "name": None, "confidence": "unmatched"})
    return None, "unmatched", details


def _match_brand(ctx: MatchContext, brand_name: Optional[str]) -> Tuple[Optional[str], Optional[str], Dict[str, Any]]:
    text = str(brand_name or "").strip()
    if not text:
        return None, None, {"provided": None, "matched": False}
    b = ctx.brand_by_norm.get(norm_text(text))
    if b:
        mfr_id = b.manufacturer_id
        if not mfr_id:
            mfr = ctx.mfr_by_norm.get(norm_text(b.name))
            mfr_id = mfr.id if mfr else None
        return b.id, mfr_id, {
            "provided": text,
            "matched": True,
            "brand_id": b.id,
            "brand_name": b.name,
            "manufacturer_id": mfr_id,
            "confidence": "exact",
        }
    mfr = ctx.mfr_by_norm.get(norm_text(text))
    if mfr:
        return None, mfr.id, {
            "provided": text,
            "matched": True,
            "brand_id": None,
            "manufacturer_id": mfr.id,
            "manufacturer_name": mfr.name,
            "confidence": "manufacturer_exact",
        }
    return None, None, {"provided": text, "matched": False, "confidence": "unmatched"}


def _match_product_variant(ctx: MatchContext, vals: Dict[str, Any], material: Optional[Material], brand_id: Optional[str]) -> Tuple[Optional[CatalogueProduct], Optional[CatalogueProductVariant], Optional[CatalogueOrderableVariant], Dict[str, Any]]:
    details: Dict[str, Any] = {"product": {}, "variant": {}}
    product = None
    variant = None
    orderable = None
    sku = str(vals.get("sku_code") or "").strip()
    if sku:
        orderable = (
            ctx.db.query(CatalogueOrderableVariant)
            .filter(func.lower(CatalogueOrderableVariant.sku_code) == sku.lower())
            .filter(CatalogueOrderableVariant.is_active == True)
            .first()
        )
    if not material:
        return None, None, orderable, details

    products = (
        ctx.db.query(CatalogueProduct)
        .filter(CatalogueProduct.material_id == material.id, CatalogueProduct.is_active == True)
        .all()
    )
    pname_norm = norm_text(vals.get("product_name"))
    model_norm = norm_text(vals.get("model_name"))
    for p in products:
        if brand_id and p.brand_id and p.brand_id != brand_id:
            continue
        if p.normalized_name == pname_norm or (model_norm and norm_text(p.model_name) == model_norm):
            if product is None or (brand_id and p.brand_id == brand_id):
                product = p
    if product:
        details["product"] = {
            "matched": True,
            "id": product.id,
            "name": product.name,
            "model_name": product.model_name,
            "brand_id": product.brand_id,
            "verification_status": product.verification_status,
            "confidence": "exact",
        }
        vnorm = model_norm or pname_norm
        for v in ctx.db.query(CatalogueProductVariant).filter(
            CatalogueProductVariant.product_id == product.id,
            CatalogueProductVariant.is_active == True,
        ).all():
            if vnorm and v.normalized_variant_name == vnorm:
                variant = v
                break
            if sku:
                ov = (
                    ctx.db.query(CatalogueOrderableVariant)
                    .filter(
                        CatalogueOrderableVariant.variant_id == v.id,
                        func.lower(CatalogueOrderableVariant.sku_code) == sku.lower(),
                        CatalogueOrderableVariant.is_active == True,
                    )
                    .first()
                )
                if ov:
                    variant = v
                    orderable = ov
                    break
        if variant:
            details["variant"] = {
                "matched": True,
                "id": variant.id,
                "variant_name": variant.variant_name,
                "orderable_variant_id": orderable.id if orderable else None,
                "sku_code": orderable.sku_code if orderable else None,
                "confidence": "exact",
            }
    else:
        details["product"] = {"matched": False}
    if orderable:
        details["orderable_variant"] = {
            "matched": True,
            "id": orderable.id,
            "sku_code": orderable.sku_code,
            "display_label": orderable.display_label,
        }
    return product, variant, orderable, details


def _comparison_fields(vals: Dict[str, Any], other: Dict[str, Any]) -> Tuple[List[str], List[Dict[str, Any]]]:
    field_labels = [
        ("product_name", "product_name"),
        ("brand", "brand"),
        ("model_name", "model_name"),
        ("sku_code", "sku_code"),
        ("unit", "unit"),
        ("unit_price_paise", "unit_price_paise"),
        ("gst_rate_bps", "gst_rate_bps"),
        ("min_order_qty", "min_order_qty"),
        ("specification", "specification"),
    ]
    matching: List[str] = []
    differences: List[Dict[str, Any]] = []
    for key, label in field_labels:
        a = vals.get(key)
        b = other.get(key)
        if isinstance(a, str):
            a = a.strip() or None
        if isinstance(b, str):
            b = b.strip() or None
        if a is not None and b is not None:
            if norm_text(a) == norm_text(b) or a == b:
                matching.append(label)
            else:
                differences.append({"field": label, "existing": b, "uploaded": a})
        elif a is not None and b is None:
            differences.append({"field": label, "existing": None, "uploaded": a})
        elif b is not None and a is None:
            differences.append({"field": label, "existing": b, "uploaded": None})
    return matching, differences


def _detect_duplicates(ctx: MatchContext, vals: Dict[str, Any], row_number: int, material: Optional[Material], product: Optional[CatalogueProduct], orderable: Optional[CatalogueOrderableVariant], prior_rows: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    candidates: List[Dict[str, Any]] = []
    pname_norm = norm_text(vals.get("product_name"))
    brand_norm = norm_text(vals.get("brand"))
    sku_norm = norm_text(vals.get("sku_code"))
    if not pname_norm:
        return candidates

    uploaded = {
        "product_name": vals.get("product_name"),
        "brand": vals.get("brand"),
        "model_name": vals.get("model_name"),
        "sku_code": vals.get("sku_code"),
        "unit": vals.get("unit"),
        "unit_price_paise": vals.get("unit_price_paise"),
        "gst_rate_bps": vals.get("gst_rate_bps"),
        "min_order_qty": vals.get("min_order_qty"),
        "specification": vals.get("specification"),
    }

    def add(cand: Dict[str, Any]) -> None:
        key = f"{cand.get('type')}:{cand.get('target_type')}:{cand.get('target_id')}"
        if any(existing.get("candidate_key") == key for existing in candidates):
            return
        cand["candidate_key"] = key
        cand["uploaded_record"] = dict(uploaded)
        candidates.append(cand)

    # 1. Duplicates inside the uploaded file (earlier rows only)
    if sku_norm:
        for prior in prior_rows:
            if prior.get("sku_norm") and prior["sku_norm"] == sku_norm:
                add({
                    "type": "duplicate_sku_uploaded",
                    "confidence": "exact",
                    "suggested_action": "skip",
                    "target_type": "uploaded_row",
                    "target_id": str(prior["row_number"]),
                    "existing_record": {
                        "row_number": prior["row_number"],
                        "product_name": prior["product_name"],
                        "brand": prior["brand"],
                        "sku_code": prior["sku_code"],
                    },
                    "matching_fields": ["sku_code"],
                    "differences": [],
                    "reason": f"Same SKU/product code as uploaded row {prior['row_number']}",
                })
    for prior in prior_rows:
        if prior["product_norm"] == pname_norm and prior["brand_norm"] == brand_norm:
            same_price = prior.get("unit_price_paise") == vals.get("unit_price_paise")
            same_unit = norm_text(prior.get("unit")) == norm_text(vals.get("unit"))
            cand_type = "uploaded_file_duplicate" if (same_price and same_unit) else "uploaded_file_near_duplicate"
            matching, diffs = _comparison_fields(vals, {
                "product_name": prior.get("product_name"),
                "brand": prior.get("brand"),
                "unit": prior.get("unit"),
                "unit_price_paise": prior.get("unit_price_paise"),
            })
            add({
                "type": cand_type,
                "confidence": "exact" if same_price and same_unit else "high",
                "suggested_action": "skip",
                "target_type": "uploaded_row",
                "target_id": str(prior["row_number"]),
                "existing_record": {
                    "row_number": prior["row_number"],
                    "product_name": prior.get("product_name"),
                    "brand": prior.get("brand"),
                    "unit": prior.get("unit"),
                    "unit_price_paise": prior.get("unit_price_paise"),
                },
                "matching_fields": matching,
                "differences": diffs,
                "reason": f"Same product/brand as uploaded row {prior['row_number']}",
            })

    # 2. Existing vendor listings (same vendor only)
    for listing in ctx.existing_listing_cache:
        l_name = norm_text(listing.get("product_name"))
        l_brand = norm_text(listing.get("brand"))
        if not l_name:
            continue
        matching, diffs = _comparison_fields(vals, listing)
        if l_name == pname_norm and (l_brand == brand_norm or (not brand_norm and not l_brand)):
            same_unit_price = (
                norm_text(listing.get("unit")) == norm_text(vals.get("unit"))
                and listing.get("unit_price_paise") == vals.get("unit_price_paise")
            )
            add({
                "type": "existing_vendor_listing" if same_unit_price else "existing_vendor_listing_match",
                "confidence": "exact" if same_unit_price else "high",
                "suggested_action": "update_existing",
                "target_type": "vendor_listing",
                "target_id": listing["id"],
                "existing_record": listing,
                "matching_fields": matching,
                "differences": diffs,
                "reason": "Matches an existing product listing in your catalogue",
            })
        elif l_brand == brand_norm and brand_norm:
            sim = _similarity(listing.get("product_name"), vals.get("product_name"))
            if sim >= 0.82:
                add({
                    "type": "similar_product_name",
                    "confidence": "medium",
                    "suggested_action": "review",
                    "target_type": "vendor_listing",
                    "target_id": listing["id"],
                    "existing_record": listing,
                    "matching_fields": matching,
                    "differences": diffs,
                    "similarity": sim,
                    "reason": f"Similar product name ({int(sim * 100)}%) for same brand",
                })

    # 3. Duplicate SKU in existing catalogue
    if orderable:
        add({
            "type": "duplicate_sku",
            "confidence": "exact",
            "suggested_action": "review",
            "target_type": "orderable_variant",
            "target_id": orderable.id,
            "existing_record": {
                "id": orderable.id,
                "sku_code": orderable.sku_code,
                "display_label": orderable.display_label,
                "material_id": orderable.material_id,
                "product_id": orderable.product_id,
            },
            "matching_fields": ["sku_code"],
            "differences": [],
            "reason": "SKU/product code already exists in the catalogue",
        })

    # 4. Existing catalogue product / material links
    if material:
        m_exact = norm_text(material.name) == pname_norm
        add({
            "type": "existing_catalogue_material",
            "confidence": "exact" if m_exact else "high",
            "suggested_action": "link_existing",
            "target_type": "catalogue_material",
            "target_id": material.id,
            "existing_record": {
                "id": material.id,
                "material_code": material.material_code,
                "name": material.name,
                "category_id": material.category_id,
                "subcategory_id": material.subcategory_id,
                "spec": material.spec,
                "unit": material.unit,
            },
            "matching_fields": ["product_name"] if m_exact else ["material"],
            "differences": ([] if m_exact else [{"field": "material_name", "existing": material.name, "uploaded": vals.get("product_name")}]),
            "reason": "Uploaded product matches an existing catalogue material",
        })
    if product:
        add({
            "type": "same_brand_model" if vals.get("model_name") else "existing_catalogue_product",
            "confidence": "exact",
            "suggested_action": "update_existing",
            "target_type": "catalogue_product",
            "target_id": product.id,
            "existing_record": {
                "id": product.id,
                "name": product.name,
                "model_name": product.model_name,
                "brand_id": product.brand_id,
                "material_id": product.material_id,
                "verification_status": product.verification_status,
            },
            "matching_fields": ["product_name"] + (["model_name"] if vals.get("model_name") else []),
            "differences": [],
            "reason": "Existing catalogue product matches this brand/model combination",
        })

    # 5. Potentially equivalent materials (fuzzy) when not exact-matched or nearby matches exist
    if vals.get("product_name") and (not material or norm_text(material.name) != pname_norm):
        pool = ctx.mats_by_sub.get(material.subcategory_id, []) if material else ctx.materials
        scored: List[Tuple[float, Material]] = []
        for m in pool:
            if material and m.id == material.id:
                continue
            sim = _similarity(m.name, vals.get("product_name"))
            if sim >= 0.86:
                scored.append((sim, m))
        scored.sort(key=lambda x: x[0], reverse=True)
        for sim, m in scored[:3]:
            add({
                "type": "equivalent_material",
                "confidence": "uncertain",
                "suggested_action": "review",
                "target_type": "catalogue_material",
                "target_id": m.id,
                "existing_record": {
                    "id": m.id,
                    "material_code": m.material_code,
                    "name": m.name,
                    "category_id": m.category_id,
                    "subcategory_id": m.subcategory_id,
                    "spec": m.spec,
                },
                "matching_fields": [],
                "differences": [{"field": "material_name", "existing": m.name, "uploaded": vals.get("product_name")}],
                "similarity": sim,
                "reason": f"Potentially equivalent catalogue material ({int(sim * 100)}% similar)",
            })

    priority = {
        "duplicate_sku_uploaded": 0,
        "uploaded_file_duplicate": 1,
        "uploaded_file_near_duplicate": 2,
        "duplicate_sku": 3,
        "existing_vendor_listing": 4,
        "existing_vendor_listing_match": 5,
        "same_brand_model": 6,
        "existing_catalogue_product": 7,
        "existing_catalogue_material": 8,
        "similar_product_name": 9,
        "equivalent_material": 10,
    }
    candidates.sort(key=lambda c: (priority.get(c.get("type", ""), 50), -float(c.get("similarity") or 0)))
    return candidates[:12]


def _ensure_category_proposal(db: Session, submission: CatalogueSubmission, wrow: CatalogueSubmissionRow, proposed_name: str, proposed_parent_name: Optional[str]) -> CatalogueCategoryProposal:
    existing = (
        db.query(CatalogueCategoryProposal)
        .filter(
            CatalogueCategoryProposal.submission_id == submission.id,
            func.lower(CatalogueCategoryProposal.proposed_name) == proposed_name.lower(),
            func.coalesce(CatalogueCategoryProposal.proposed_parent_name, "") == (proposed_parent_name or ""),
        )
        .first()
    )
    if existing:
        return existing
    proposal = CatalogueCategoryProposal(
        submission_id=submission.id,
        row_id=wrow.id,
        proposed_name=proposed_name[:255],
        proposed_parent_name=(proposed_parent_name[:255] if proposed_parent_name else None),
        status="pending",
    )
    db.add(proposal)
    db.flush()
    return proposal


def revalidate_submission(db: Session, submission: CatalogueSubmission, batch: VendorImportBatch, vendor: Vendor) -> Dict[str, Any]:
    rows = (
        db.query(CatalogueSubmissionRow)
        .filter(CatalogueSubmissionRow.submission_id == submission.id)
        .order_by(CatalogueSubmissionRow.row_number.asc())
        .all()
    )
    legacy_rows = {
        r.id: r
        for r in db.query(VendorImportRow).filter(VendorImportRow.batch_id == batch.id).all()
    }
    legacy_by_row_number = {r.row_number: r for r in legacy_rows.values()}
    ctx = MatchContext(db, vendor, batch.id)

    prior_rows: List[Dict[str, Any]] = []
    summary_missing: List[Dict[str, Any]] = []
    summary_warnings: List[Dict[str, Any]] = []
    unmatched_categories: List[str] = []
    duplicate_candidates_total = 0
    low_confidence_rows: List[int] = []
    ready_rows = 0
    invalid_rows = 0
    parsed_rows = 0
    duplicate_rows = 0
    matched_existing_rows = 0
    proposed_new_rows = 0

    for wrow in rows:
        legacy = legacy_rows.get(wrow.source_row_id) or legacy_by_row_number.get(wrow.row_number)
        vals = row_values(wrow)
        raw = _values_for_validation(wrow)
        norm, errors = validate_row_detailed(raw)
        warnings: List[str] = list(norm.get("validation_warnings") or [])
        extraction_warnings = _json_load(wrow.extraction_warnings_json, []) or []
        if not isinstance(extraction_warnings, list):
            extraction_warnings = []
        # Preserve extraction warnings discovered at parse time
        metadata_warnings = []
        if isinstance(vals.get("original"), dict):
            orig_w = vals["original"].get("_extraction_warnings")
            if orig_w:
                try:
                    parsed_w = json.loads(orig_w) if isinstance(orig_w, str) else orig_w
                    if isinstance(parsed_w, list):
                        metadata_warnings.extend(str(x) for x in parsed_w)
                except Exception:
                    pass
        all_extraction_warnings = sorted(set(extraction_warnings + metadata_warnings))

        if vals.get("product_name"):
            parsed_rows += 1
        else:
            summary_missing.append({
                "row_number": wrow.row_number,
                "fields": ["product_name"],
                "message": "Missing product_name",
            })

        if wrow.requires_manual_correction and not wrow.is_corrected:
            errors.append({
                "field": "record",
                "code": "manual_correction_required",
                "message": "Low-confidence extraction requires manual verification before submission.",
                "severity": "error",
            })
            low_confidence_rows.append(wrow.row_number)

        match_details = _json_load(wrow.match_details_json, {}) or {}
        manual_mapping = bool(match_details.get("manual_mapping"))
        unmatched: List[str] = []
        if manual_mapping:
            cat_id = wrow.matched_category_id
            sub_id = wrow.matched_subcategory_id
            cat_details = match_details.get("category", {})
            sub_details = match_details.get("subcategory", {})
            material = ctx.mat_by_id.get(wrow.matched_material_id) if wrow.matched_material_id else None
            mat_confidence = wrow.match_confidence or "admin_mapped"
            mat_details = match_details.get("material", {})
            brand_id = wrow.matched_brand_id
            mfr_id = wrow.matched_manufacturer_id
            brand_details = match_details.get("brand", {})
            if not brand_id and not mfr_id and vals.get("brand"):
                brand_id, mfr_id, brand_details = _match_brand(ctx, vals.get("brand"))
            product = ctx.db.query(CatalogueProduct).filter(CatalogueProduct.id == wrow.matched_product_id).first() if wrow.matched_product_id else None
            variant = ctx.db.query(CatalogueProductVariant).filter(CatalogueProductVariant.id == wrow.matched_variant_id).first() if wrow.matched_variant_id else None
            orderable = ctx.db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.sku_code == vals.get("sku_code")).first() if vals.get("sku_code") else None
            prod_details = match_details.get("product", {})
            var_details = match_details.get("variant", {})
            if material and product is None:
                product, variant, orderable, prod_details = _match_product_variant(ctx, vals, material, brand_id)
                var_details = prod_details.get("variant", {})
        else:
            cat_id, sub_id, cat_sub_details, unmatched = _category_and_subcategory(ctx, vals, errors)
            cat_details = cat_sub_details.get("category", {})
            sub_details = cat_sub_details.get("subcategory", {})
            material, mat_confidence, mat_details = _match_material(ctx, vals, cat_id, sub_id, errors)
            if material:
                if not vals.get("category_name"):
                    cat_id = material.category_id
                    c = ctx.cat_by_id.get(material.category_id)
                    cat_details = {"provided": None, "matched": True, "id": material.category_id, "name": c.name if c else None, "derived_from_material": True}
                if not vals.get("subcategory_name"):
                    sub_id = material.subcategory_id
                    s = ctx.sub_by_id.get(material.subcategory_id)
                    sub_details = {"provided": None, "matched": True, "id": material.subcategory_id, "name": s.name if s else None, "derived_from_material": True}
                elif vals.get("category_name") and vals.get("subcategory_name"):
                    pass
            else:
                if vals.get("category_name") and not cat_details.get("matched"):
                    pass
            brand_id, mfr_id, brand_details = _match_brand(ctx, vals.get("brand"))
            override_brand = match_details.get("brand_override") or {}
            if override_brand:
                if override_brand.get("brand_id"):
                    brand_id = override_brand.get("brand_id")
                    b = ctx.brand_by_id.get(brand_id)
                    mfr_id = override_brand.get("manufacturer_id") or (b.manufacturer_id if b else mfr_id)
                    brand_details = {
                        "provided": vals.get("brand"),
                        "matched": True,
                        "brand_id": brand_id,
                        "brand_name": b.name if b else override_brand.get("brand_name"),
                        "manufacturer_id": mfr_id,
                        "confidence": "admin_mapped",
                    }
                elif override_brand.get("manufacturer_id"):
                    mfr_id = override_brand.get("manufacturer_id")
                    mfr = ctx.mfr_by_id.get(mfr_id)
                    brand_details = {
                        "provided": vals.get("brand"),
                        "matched": True,
                        "brand_id": None,
                        "manufacturer_id": mfr_id,
                        "manufacturer_name": mfr.name if mfr else override_brand.get("manufacturer_name"),
                        "confidence": "admin_mapped",
                    }
            product, variant, orderable, prod_details = _match_product_variant(ctx, vals, material, brand_id)
            var_details = prod_details.get("variant", {})
            # Honour explicit duplicate-resolution targets chosen by vendor/admin.
            if wrow.duplicate_action in {"update_existing", "merge_existing", "link_existing", "resolve_existing"} and wrow.duplicate_target_id:
                if wrow.duplicate_target_type == "catalogue_material":
                    target_mat = ctx.mat_by_id.get(wrow.duplicate_target_id)
                    if target_mat:
                        material = target_mat
                        cat_id, sub_id = target_mat.category_id, target_mat.subcategory_id
                        mat_confidence = "exact"
                        mc = ctx.cat_by_id.get(cat_id)
                        sc = ctx.sub_by_id.get(sub_id)
                        cat_details = {"provided": vals.get("category_name"), "matched": True, "id": cat_id, "name": mc.name if mc else None, "via_duplicate_resolution": True}
                        sub_details = {"provided": vals.get("subcategory_name"), "matched": True, "id": sub_id, "name": sc.name if sc else None, "via_duplicate_resolution": True}
                        mat_details = {"matched": True, "id": target_mat.id, "name": target_mat.name, "material_code": target_mat.material_code, "confidence": "exact", "via_duplicate_resolution": True}
                        product, variant, orderable, prod_details = _match_product_variant(ctx, vals, material, brand_id)
                        var_details = prod_details.get("variant", {})
                elif wrow.duplicate_target_type == "catalogue_product":
                    target_product = ctx.db.query(CatalogueProduct).filter(CatalogueProduct.id == wrow.duplicate_target_id).first()
                    if target_product:
                        target_mat = ctx.mat_by_id.get(target_product.material_id)
                        if target_mat:
                            material = target_mat
                            cat_id, sub_id = target_mat.category_id, target_mat.subcategory_id
                            mat_confidence = "exact"
                            mc = ctx.cat_by_id.get(cat_id)
                            sc = ctx.sub_by_id.get(sub_id)
                            cat_details = {"provided": vals.get("category_name"), "matched": True, "id": cat_id, "name": mc.name if mc else None, "via_duplicate_resolution": True}
                            sub_details = {"provided": vals.get("subcategory_name"), "matched": True, "id": sub_id, "name": sc.name if sc else None, "via_duplicate_resolution": True}
                            mat_details = {"matched": True, "id": target_mat.id, "name": target_mat.name, "material_code": target_mat.material_code, "confidence": "exact", "via_duplicate_resolution": True}
                        product = target_product
                        if target_product.brand_id and not brand_id:
                            brand_id = target_product.brand_id
                            brand_details = {"provided": vals.get("brand"), "matched": True, "brand_id": target_product.brand_id, "confidence": "exact", "via_duplicate_resolution": True}
                        prod_details = {"product": {"matched": True, "id": target_product.id, "name": target_product.name, "model_name": target_product.model_name, "brand_id": target_product.brand_id, "confidence": "exact", "via_duplicate_resolution": True}, "variant": var_details}
                        variant = None
                        var_details = {}
                elif wrow.duplicate_target_type == "vendor_listing":
                    target_listing = next((l for l in ctx.existing_listing_cache if l["id"] == wrow.duplicate_target_id), None)
                    if target_listing and target_listing.get("material_id") and not material:
                        target_mat = ctx.mat_by_id.get(target_listing["material_id"])
                        if target_mat:
                            material = target_mat
                            cat_id, sub_id = target_mat.category_id, target_mat.subcategory_id
                            mat_confidence = "exact"
                            mc = ctx.cat_by_id.get(cat_id)
                            sc = ctx.sub_by_id.get(sub_id)
                            cat_details = {"provided": vals.get("category_name"), "matched": True, "id": cat_id, "name": mc.name if mc else None, "via_duplicate_resolution": True}
                            sub_details = {"provided": vals.get("subcategory_name"), "matched": True, "id": sub_id, "name": sc.name if sc else None, "via_duplicate_resolution": True}
                            mat_details = {"matched": True, "id": target_mat.id, "name": target_mat.name, "material_code": target_mat.material_code, "confidence": "exact", "via_duplicate_resolution": True}
                            product, variant, orderable, prod_details = _match_product_variant(ctx, vals, material, brand_id)
                            var_details = prod_details.get("variant", {})
        # Recompute unmatched categories from current details (unless manual)
        if not manual_mapping:
            if vals.get("category_name") and not cat_details.get("matched"):
                unmatched_categories.append(vals["category_name"])
            if vals.get("subcategory_name") and not sub_details.get("matched"):
                unmatched_categories.append(f"{vals.get('category_name') or 'Uncategorised'} / {vals['subcategory_name']}")
        if wrow.matched_category_id != cat_id or wrow.matched_subcategory_id != sub_id or wrow.matched_material_id != (material.id if material else None):
            pass

        duplicates = _detect_duplicates(ctx, vals, wrow.row_number, material, product, orderable, prior_rows)
        dup_flag = bool(duplicates)
        duplicate_candidates_total += len(duplicates)
        if dup_flag:
            duplicate_rows += 1
        duplicate_reason = None
        if duplicates:
            top = duplicates[0]
            duplicate_reason = top.get("reason") or f"{len(duplicates)} duplicate/similar candidate(s) require review"
        if any(d["type"] == "duplicate_sku_uploaded" for d in duplicates):
            errors.append({
                "field": "sku_code",
                "code": "duplicate_sku",
                "message": "Duplicate SKU/product code within the uploaded file.",
                "severity": "error",
            })

        # Reset duplicate resolution if a previously chosen target no longer exists in candidates
        if wrow.duplicate_action in {"update_existing", "merge_existing", "link_existing"} and wrow.duplicate_target_id:
            if not any(c.get("target_id") == wrow.duplicate_target_id for c in duplicates):
                wrow.duplicate_action = "pending"
                wrow.duplicate_target_type = None
                wrow.duplicate_target_id = None

        # Warnings kept separately from blocking errors
        if vals.get("model_name") and not vals.get("brand"):
            warnings.append("Model supplied without brand; brand remains missing.")
        if vals.get("category_name") and not vals.get("subcategory_name"):
            warnings.append("Category supplied without subcategory.")
        all_warnings = sorted(set(warnings))

        error_details = [e for e in errors if e.get("severity") != "warning"]
        warning_details = [e for e in errors if e.get("severity") == "warning"]
        combined_details = error_details + warning_details

        wrow.matched_category_id = cat_id
        wrow.matched_subcategory_id = sub_id
        wrow.matched_material_id = material.id if material else None
        wrow.matched_brand_id = brand_id
        wrow.matched_manufacturer_id = mfr_id
        wrow.matched_product_id = product.id if product else None
        wrow.matched_variant_id = variant.id if variant else None
        wrow.match_confidence = mat_confidence
        match_details.update({
            "category": cat_details,
            "subcategory": sub_details,
            "material": mat_details,
            "brand": brand_details,
            "product": prod_details.get("product", prod_details) if isinstance(prod_details, dict) and "product" in prod_details else prod_details,
            "variant": var_details,
            "unmatched_categories": unmatched if not manual_mapping else [],
            "proposed_new_entries": [],
        })
        if orderable:
            match_details["orderable_variant"] = {
                "matched": True,
                "id": orderable.id,
                "sku_code": orderable.sku_code,
                "display_label": orderable.display_label,
            }
        if not (manual_mapping and match_details.get("manual_mapping")):
            match_details["manual_mapping"] = False
        else:
            match_details["manual_mapping"] = True
        if material and not product:
            match_details["proposed_new_entries"].append({
                "type": "catalogue_product",
                "name": vals.get("product_name"),
                "model_name": vals.get("model_name"),
                "brand": vals.get("brand"),
                "material_id": material.id,
                "action": "link_existing_material",
            })
        if material and not sub_id:
            match_details["proposed_new_entries"].append({"type": "category_mapping", "message": "Map category/subcategory from material"})
        if not material:
            match_details["proposed_new_entries"].append({
                "type": "material_mapping_required",
                "name": vals.get("product_name"),
                "message": "Admin must map to an existing catalogue material before publication.",
            })
        wrow.match_details_json = _json_dump(match_details)

        wrow.duplicate_flag = dup_flag
        wrow.duplicate_reason = duplicate_reason
        wrow.duplicate_candidates_json = _json_dump(duplicates)
        wrow.validation_details_json = _json_dump(combined_details)
        err_messages = [e["message"] for e in error_details]
        wrow.validation_errors_json = _json_dump(err_messages) if err_messages else None
        wrow.extraction_warnings_json = _json_dump(all_extraction_warnings) if all_extraction_warnings else None

        # Category proposals for unmatched hierarchy entries (never auto-create categories)
        if vals.get("category_name") and not cat_details.get("matched") and not manual_mapping:
            proposal = _ensure_category_proposal(db, submission, wrow, str(vals["category_name"]), str(vals.get("subcategory_name") or "") or None)
            wrow.category_proposal_id = proposal.id
        elif vals.get("subcategory_name") and not sub_details.get("matched") and not manual_mapping:
            parent_name = cat_details.get("name") or vals.get("category_name") or ""
            proposal = _ensure_category_proposal(db, submission, wrow, str(vals["subcategory_name"]), str(parent_name) or None)
            wrow.category_proposal_id = proposal.id

        if bool(error_details):
            invalid_rows += 1

        # Legacy row compatibility fields
        if legacy:
            legacy.product_name = vals.get("product_name") or None
            legacy.brand = vals.get("brand")
            legacy.specification = vals.get("specification")
            legacy.unit = vals.get("unit") or "Unit"
            legacy.unit_price_paise = vals.get("unit_price_paise")
            legacy.gst_rate_bps = vals.get("gst_rate_bps")
            legacy.gst_included = bool(vals.get("gst_included"))
            legacy.availability_status = vals.get("availability_status") or "in_stock"
            legacy.min_order_qty = vals.get("min_order_qty")
            legacy.delivery_locations = _json_dump(vals.get("delivery_locations")) if vals.get("delivery_locations") else None
            legacy.suggested_material_id = material.id if material else None
            legacy.suggested_material_name = material.name if material else None
            legacy.match_confidence = mat_confidence if mat_confidence in {"exact", "fuzzy", "unmatched"} else ("exact" if mat_confidence in {"admin_mapped", "high"} else "fuzzy")
            legacy.duplicate_flag = dup_flag
            legacy.duplicate_reason = duplicate_reason
            legacy.validation_errors = _json_dump(err_messages) if err_messages else None
            if wrow.approval_status in {"pending_approval", "approved", "published"}:
                legacy.row_status = "published"
            elif wrow.approval_status == "skipped":
                legacy.row_status = "rejected"
            elif error_details or wrow.approval_status in {"correction_requested", "rejected"}:
                legacy.row_status = "error"
            else:
                legacy.row_status = "ready"

        if wrow.approval_status in {"draft"} or wrow.approval_status is None:
            pass  # keep draft; legacy status handled above
        if legacy and legacy.row_status in {"ready", "published"}:
            ready_rows += 1
        if legacy and legacy.row_status == "error":
            pass

        if material:
            matched_existing_rows += 1
        if not product:
            proposed_new_rows += 1

        if vals.get("product_name"):
            prior_rows.append({
                "row_number": wrow.row_number,
                "product_norm": norm_text(vals.get("product_name")),
                "brand_norm": norm_text(vals.get("brand")),
                "sku_norm": norm_text(vals.get("sku_code")),
                "product_name": vals.get("product_name"),
                "brand": vals.get("brand"),
                "sku_code": vals.get("sku_code"),
                "unit": vals.get("unit"),
                "unit_price_paise": vals.get("unit_price_paise"),
            })
        if all_warnings or warning_details:
            summary_warnings.append({
                "row_number": wrow.row_number,
                "warnings": sorted(set(all_warnings + [w["message"] for w in warning_details])),
            })

    # Recomputed legacy batch counts (include rejected rows for total)
    batch.total_rows = len(rows)
    batch.valid_rows = sum(1 for r in legacy_rows.values() if r.row_status in {"ready", "published"})
    batch.invalid_rows = sum(1 for r in legacy_rows.values() if r.row_status == "error")

    # Approval/publication state counts
    submitted_rows = sum(1 for r in rows if r.approval_status in {"pending_approval", "approved", "published"})
    approved_rows = sum(1 for r in rows if r.approval_status in {"approved", "published"})
    rejected_rows = sum(1 for r in rows if r.approval_status == "rejected")
    published_rows = sum(1 for r in rows if r.approval_status == "published")
    skipped_rows = sum(1 for r in rows if r.approval_status == "skipped")

    submission.total_rows = len(rows)
    submission.parsed_rows = parsed_rows
    submission.invalid_rows = invalid_rows
    submission.duplicate_rows = duplicate_rows
    submission.skipped_rows = skipped_rows
    submission.matched_existing_rows = matched_existing_rows
    submission.proposed_new_rows = proposed_new_rows
    submission.submitted_rows = submitted_rows
    submission.approved_rows = approved_rows
    submission.rejected_rows = rejected_rows
    submission.published_rows = published_rows
    submission.unmatched_categories_json = _json_dump(sorted(set(unmatched_categories)))
    submission.missing_required_json = _json_dump(summary_missing)
    submission.extraction_warnings_json = _json_dump(summary_warnings)

    rules_status = (
        "published" if all(r.approval_status in {"published", "skipped"} for r in rows) and any(r.approval_status == "published" for r in rows)
        else (
            "partially_published" if any(r.approval_status == "published" for r in rows) and any(r.approval_status in {"pending_approval", "approved", "rejected", "correction_requested"} for r in rows)
            else submission.status
        )
    )
    if submission.status in {"draft", "pending_approval"} and rows and published_rows == len(rows):
        submission.status = "published"
        submission.published_at = submission.published_at or _now()
    elif rules_status in {"published", "partially_published"}:
        submission.status = rules_status

    summary = build_submission_summary(db, submission, rows, legacy_by_row_number)
    submission.extraction_summary_json = _json_dump(summary)
    return summary


def build_submission_summary(db: Session, submission: CatalogueSubmission, rows: Optional[List[CatalogueSubmissionRow]] = None, legacy_by_row_number: Optional[Dict[int, VendorImportRow]] = None) -> Dict[str, Any]:
    if rows is None:
        rows = (
            db.query(CatalogueSubmissionRow)
            .filter(CatalogueSubmissionRow.submission_id == submission.id)
            .order_by(CatalogueSubmissionRow.row_number.asc())
            .all()
        )
    warnings = _json_load(submission.extraction_warnings_json, [])
    unmatched = _json_load(submission.unmatched_categories_json, [])
    missing = _json_load(submission.missing_required_json, [])
    proposals = (
        db.query(CatalogueCategoryProposal)
        .filter(CatalogueCategoryProposal.submission_id == submission.id)
        .all()
    )
    ready_rows = []
    rejected_rows = []
    skipped_rows = []
    duplicate_resolutions = []
    existing_matches = []
    proposed_entries = []
    for r in rows:
        errs = _json_load(r.validation_errors_json, [])
        deps = _json_load(r.match_details_json, {}) or {}
        if isinstance(errs, list) and errs:
            rejected_rows.append({"row_number": r.row_number, "errors": errs})
        elif r.approval_status == "skipped" or r.duplicate_action == "skip":
            skipped_rows.append({"row_number": r.row_number, "reason": r.duplicate_reason or "Skipped by vendor"})
        else:
            ready_rows.append({
                "row_number": r.row_number,
                "product_name": r.product_name,
                "brand": r.brand,
                "unit": r.unit,
                "unit_price_paise": int(r.unit_price_paise) if r.unit_price_paise is not None else None,
                "approval_status": r.approval_status,
            })
        if r.duplicate_flag:
            duplicate_resolutions.append({
                "row_number": r.row_number,
                "action": r.duplicate_action,
                "target_type": r.duplicate_target_type,
                "target_id": r.duplicate_target_id,
                "candidate_count": len(_json_load(r.duplicate_candidates_json, []) or []),
            })
        cands = _json_load(r.duplicate_candidates_json, []) or []
        for c in cands:
            if c.get("target_type") in {"vendor_listing", "catalogue_material", "catalogue_product"} and c.get("confidence") in {"exact", "high"}:
                existing_matches.append({
                    "row_number": r.row_number,
                    "type": c.get("type"),
                    "target_type": c.get("target_type"),
                    "target_id": c.get("target_id"),
                    "suggested_action": c.get("suggested_action"),
                })
        proposed_entries.extend(deps.get("proposed_new_entries", []) or [])
    return {
        "total_records": submission.total_rows,
        "parsed_records": submission.parsed_rows,
        "invalid_records": submission.invalid_rows,
        "ready_records": len(ready_rows),
        "skipped_records": len(skipped_rows),
        "rejected_records": len(rejected_rows),
        "duplicate_candidates": sum(len(_json_load(r.duplicate_candidates_json, []) or []) for r in rows if r.duplicate_flag),
        "duplicate_rows": submission.duplicate_rows,
        "unmatched_categories": unmatched if isinstance(unmatched, list) else [],
        "missing_required_fields": missing if isinstance(missing, list) else [],
        "extraction_warnings": warnings if isinstance(warnings, list) else [],
        "low_confidence_rows": [r.row_number for r in rows if r.requires_manual_correction],
        "existing_catalogue_matches": existing_matches,
        "proposed_new_catalogue_entries": proposed_entries[:200],
        "category_proposals": [
            {"id": p.id, "proposed_name": p.proposed_name, "proposed_parent_name": p.proposed_parent_name, "status": p.status}
            for p in proposals
        ],
        "duplicate_resolutions": duplicate_resolutions,
        "ready_rows": ready_rows[:1000],
        "invalid_rows_detail": rejected_rows[:1000],
        "skipped_rows_detail": skipped_rows[:1000],
        "confirmation_ready": len(ready_rows) > 0 and len(rejected_rows) == 0,
    }


def add_history(db: Session, submission: CatalogueSubmission, action: str, *, user=None, row_id: Optional[str] = None, reason: Optional[str] = None, details: Optional[Dict[str, Any]] = None) -> CatalogueApprovalHistory:
    entry = CatalogueApprovalHistory(
        submission_id=submission.id,
        row_id=row_id,
        batch_id=submission.batch_id,
        action=action,
        actor_user_id=getattr(user, "id", None) if user else None,
        actor_role=getattr(user, "role", None) if user else None,
        reason=reason,
        details_json=_json_dump(details or {}),
    )
    db.add(entry)
    return entry


def get_submission(db: Session, batch_id: str) -> Optional[CatalogueSubmission]:
    return db.query(CatalogueSubmission).filter(CatalogueSubmission.batch_id == batch_id).first()


def get_submission_by_id(db: Session, submission_id: str) -> Optional[CatalogueSubmission]:
    return db.query(CatalogueSubmission).filter(CatalogueSubmission.id == submission_id).first()


def submission_rows(db: Session, submission: CatalogueSubmission) -> List[CatalogueSubmissionRow]:
    return (
        db.query(CatalogueSubmissionRow)
        .filter(CatalogueSubmissionRow.submission_id == submission.id)
        .order_by(CatalogueSubmissionRow.row_number.asc())
        .all()
    )


# ---------------------------------------------------------------------------
# Publication into the catalogue hierarchy (admin approved records only)
# ---------------------------------------------------------------------------

def _upsert_spec(db: Session, product: CatalogueProduct, spec_key: str, spec_value: str, unit: Optional[str] = None) -> Optional[CatalogueProductSpec]:
    key = str(spec_key or "").strip()[:100]
    val = str(spec_value or "").strip()[:255]
    if not key or not val:
        return None
    existing = (
        db.query(CatalogueProductSpec)
        .filter(
            CatalogueProductSpec.product_id == product.id,
            CatalogueProductSpec.spec_key == key,
            CatalogueProductSpec.spec_value == val,
        )
        .first()
    )
    if existing:
        existing.verification_status = "verified"
        return existing
    spec = CatalogueProductSpec(
        product_id=product.id,
        spec_key=key,
        spec_value=val,
        unit=(unit or None),
        value_type="string",
        verification_status="verified",
    )
    db.add(spec)
    db.flush()
    return spec


def _publish_specs(db: Session, wrow: CatalogueSubmissionRow, vals: Dict[str, Any], product: CatalogueProduct) -> None:
    specs_json = _json_load(wrow.specifications_json, None)
    if isinstance(specs_json, dict):
        for k, v in list(specs_json.items())[:100]:
            if isinstance(v, (dict, list)):
                v = json.dumps(v, ensure_ascii=False)
            _upsert_spec(db, product, str(k), str(v))
    elif isinstance(specs_json, list):
        for item in specs_json[:100]:
            if isinstance(item, dict):
                key = item.get("name") or item.get("key") or item.get("spec_key")
                value = item.get("value") or item.get("spec_value")
                if key and value is not None:
                    _upsert_spec(db, product, str(key), str(value), item.get("unit"))
            else:
                _upsert_spec(db, product, "specification", str(item))
    spec_text = vals.get("specification")
    if spec_text:
        if ":" in str(spec_text) and len(str(spec_text)) < 180:
            k, v = str(spec_text).split(":", 1)
            if k.strip() and v.strip():
                _upsert_spec(db, product, k.strip(), v.strip(), vals.get("unit"))
            else:
                _upsert_spec(db, product, "specification", str(spec_text), vals.get("unit"))
        else:
            _upsert_spec(db, product, "specification", str(spec_text), vals.get("unit"))


def _add_publication(db: Session, submission: CatalogueSubmission, wrow: CatalogueSubmissionRow, *, action: str, entity_type: str, entity_id: str, listing_id: Optional[str], actor_id: Optional[str], details: Optional[Dict[str, Any]] = None) -> None:
    existing = (
        db.query(CataloguePublicationRecord)
        .filter(
            CataloguePublicationRecord.row_id == wrow.id,
            CataloguePublicationRecord.entity_type == entity_type,
            CataloguePublicationRecord.entity_id == entity_id,
        )
        .first()
    )
    if existing:
        existing.action = action
        existing.details_json = _json_dump(details or {})
        existing.published_at = existing.published_at or _now()
        return
    db.add(
        CataloguePublicationRecord(
            submission_id=submission.id,
            row_id=wrow.id,
            batch_id=submission.batch_id,
            vendor_id=wrow.vendor_id,
            action=action,
            entity_type=entity_type,
            entity_id=entity_id,
            listing_id=listing_id,
            details_json=_json_dump(details or {}),
            published_by=actor_id,
            published_at=_now(),
        )
    )


def _ensure_vendor_material_mapping(db: Session, vendor_id: str, listing: VendorProductListing) -> None:
    if not listing.material_id:
        return
    existing_map = (
        db.query(VendorMaterialMapping)
        .filter(
            VendorMaterialMapping.vendor_id == vendor_id,
            VendorMaterialMapping.material_id == listing.material_id,
        )
        .first()
    )
    if existing_map:
        existing_map.mapping_status = "verified"
        existing_map.mapping_source = "admin_approved"
        existing_map.vendor_unit = listing.unit
        existing_map.is_active = True
    else:
        db.add(
            VendorMaterialMapping(
                vendor_id=vendor_id,
                material_id=listing.material_id,
                mapping_status="verified",
                mapping_source="admin_approved",
                vendor_unit=listing.unit,
                is_active=True,
                notes=f"Published via catalogue submission {listing.import_batch_id or ''}",
            )
        )


def publish_row(db: Session, submission: CatalogueSubmission, wrow: CatalogueSubmissionRow, vendor: Vendor, user, *, update_existing_target: Optional[VendorProductListing] = None) -> Dict[str, Any]:
    vals = row_values(wrow)
    now_utc = _now()
    material = db.query(Material).filter(Material.id == wrow.matched_material_id).first() if wrow.matched_material_id else None
    if not material:
        raise ValueError(f"Row {wrow.row_number} has no mapped catalogue material")

    listing: Optional[VendorProductListing] = None
    action = "created"
    if update_existing_target is not None:
        listing = update_existing_target
        action = "updated"
    elif wrow.listing_id:
        listing = db.query(VendorProductListing).filter(VendorProductListing.id == wrow.listing_id).first()
        if listing:
            action = "updated"
    if listing is None:
        # Avoid duplicate active listings created by a repeated publication attempt.
        listing = (
            db.query(VendorProductListing)
            .filter(
                VendorProductListing.vendor_id == vendor.id,
                VendorProductListing.material_id == material.id,
                func.lower(VendorProductListing.product_name) == str(vals.get("product_name") or "").lower(),
                func.coalesce(VendorProductListing.brand, "") == (vals.get("brand") or ""),
                VendorProductListing.is_active == True,
            )
            .first()
        )
        if listing:
            action = "updated"

    listing_fields = dict(
        material_id=material.id,
        product_name=vals.get("product_name") or "",
        brand=vals.get("brand"),
        specification=vals.get("specification"),
        unit=vals.get("unit") or "Unit",
        unit_price_paise=vals.get("unit_price_paise"),
        gst_rate_bps=vals.get("gst_rate_bps"),
        gst_included=bool(vals.get("gst_included")),
        availability_status=vals.get("availability_status") or "in_stock",
        min_order_qty=vals.get("min_order_qty"),
        delivery_locations=_json_dump(vals.get("delivery_locations")) if vals.get("delivery_locations") else None,
        listing_status="approved",
        is_active=True,
        reviewed_by=user.id,
        reviewed_at=now_utc,
        review_notes="Approved and published via catalogue submission",
    )
    if listing:
        for k, v in listing_fields.items():
            setattr(listing, k, v)
        listing.updated_at = now_utc
    else:
        listing = VendorProductListing(
            vendor_id=vendor.id,
            import_batch_id=submission.batch_id,
            **listing_fields,
        )
        db.add(listing)
    db.flush()
    _ensure_vendor_material_mapping(db, vendor.id, listing)
    wrow.listing_id = listing.id
    _add_publication(
        db, submission, wrow,
        action=action, entity_type="vendor_listing", entity_id=listing.id,
        listing_id=listing.id, actor_id=user.id,
        details={"material_id": material.id, "action": action},
    )

    # Publish approved product/variant into the existing catalogue hierarchy using stable IDs.
    brand_id = wrow.matched_brand_id
    manufacturer_id = wrow.matched_manufacturer_id
    if brand_id and not manufacturer_id:
        b = db.query(Brand).filter(Brand.id == brand_id).first()
        manufacturer_id = b.manufacturer_id if b else None
    product_name = (vals.get("product_name") or "").strip()
    normalized_name = norm_text(product_name)
    brand_provided = bool(vals.get("brand"))
    product = None
    if wrow.matched_product_id:
        product = db.query(CatalogueProduct).filter(CatalogueProduct.id == wrow.matched_product_id).first()
    if product is None and normalized_name:
        q = db.query(CatalogueProduct).filter(
            CatalogueProduct.material_id == material.id,
            CatalogueProduct.normalized_name == normalized_name,
        )
        if brand_id:
            q = q.filter(CatalogueProduct.brand_id == brand_id)
        else:
            q = q.filter(CatalogueProduct.brand_id.is_(None))
        product = q.first()
    product_action = "updated"
    if product is None:
        product = CatalogueProduct(
            material_id=material.id,
            brand_id=brand_id,
            manufacturer_id=manufacturer_id,
            name=product_name[:255],
            normalized_name=normalized_name[:255],
            model_name=(vals.get("model_name") or None),
            product_type=(vals.get("material_type") or None),
            description=(vals.get("description") or None),
            verification_status="verified",
            is_orderable=True,
            is_active=True,
        )
        db.add(product)
        db.flush()
        product_action = "created"
    else:
        if vals.get("model_name"):
            product.model_name = vals.get("model_name")
        if vals.get("material_type"):
            product.product_type = vals.get("material_type")
        if vals.get("description"):
            product.description = vals.get("description")
        if brand_id and not product.brand_id:
            product.brand_id = brand_id
        if manufacturer_id and not product.manufacturer_id:
            product.manufacturer_id = manufacturer_id
        product.verification_status = "verified"
        product.is_orderable = True
        product.is_active = True
        db.flush()
    wrow.matched_product_id = product.id
    _add_publication(
        db, submission, wrow,
        action=product_action, entity_type="catalogue_product", entity_id=product.id,
        listing_id=listing.id, actor_id=user.id,
        details={"material_id": material.id, "brand_id": brand_id, "brand_text_unmatched": brand_provided and not brand_id},
    )
    _publish_specs(db, wrow, vals, product)

    link = (
        db.query(CatalogueMaterialProductLink)
        .filter(
            CatalogueMaterialProductLink.material_id == material.id,
            CatalogueMaterialProductLink.product_id == product.id,
            CatalogueMaterialProductLink.relation_type == "primary",
        )
        .first()
    )
    if link:
        link.verification_status = "verified"
    else:
        db.add(
            CatalogueMaterialProductLink(
                material_id=material.id,
                product_id=product.id,
                relation_type="primary",
                verification_status="verified",
            )
        )

    variant_label = (
        vals.get("model_name")
        or (f"{product_name} ({vals.get('sku_code')})" if vals.get("sku_code") else product_name)
        or product.name
    )[:255]
    variant_norm = norm_text(variant_label)[:255]
    variant = None
    if wrow.matched_variant_id:
        variant = db.query(CatalogueProductVariant).filter(CatalogueProductVariant.id == wrow.matched_variant_id).first()
    if variant is None and variant_norm:
        variant = (
            db.query(CatalogueProductVariant)
            .filter(
                CatalogueProductVariant.product_id == product.id,
                CatalogueProductVariant.normalized_variant_name == variant_norm,
            )
            .first()
        )
    variant_action = "updated"
    if variant is None:
        variant = CatalogueProductVariant(
            product_id=product.id,
            variant_name=variant_label,
            normalized_variant_name=variant_norm,
            unit=vals.get("unit") or "Unit",
            verification_status="verified",
            is_active=True,
        )
        db.add(variant)
        db.flush()
        variant_action = "created"
    else:
        if vals.get("unit"):
            variant.unit = vals.get("unit")
        variant.verification_status = "verified"
        variant.is_active = True
        db.flush()
    wrow.matched_variant_id = variant.id
    _add_publication(
        db, submission, wrow,
        action=variant_action, entity_type="product_variant", entity_id=variant.id,
        listing_id=listing.id, actor_id=user.id, details={"product_id": product.id},
    )

    display_label = " ".join(
        x for x in [product_name, vals.get("model_name") or "", vals.get("unit") or "", vals.get("sku_code") or ""] if x
    )[:500]
    normalized_label = norm_text(display_label)[:500] or variant_norm
    orderable = None
    if vals.get("sku_code"):
        orderable = (
            db.query(CatalogueOrderableVariant)
            .filter(
                CatalogueOrderableVariant.variant_id == variant.id,
                func.lower(CatalogueOrderableVariant.sku_code) == str(vals["sku_code"]).lower(),
            )
            .first()
        )
    if orderable is None:
        orderable = (
            db.query(CatalogueOrderableVariant)
            .filter(
                CatalogueOrderableVariant.variant_id == variant.id,
                CatalogueOrderableVariant.normalized_label == normalized_label,
            )
            .first()
        )
    orderable_action = "updated"
    if orderable is None:
        orderable = CatalogueOrderableVariant(
            variant_id=variant.id,
            product_id=product.id,
            material_id=material.id,
            sku_code=(vals.get("sku_code") or None),
            display_label=display_label or variant_label,
            normalized_label=normalized_label or variant_norm,
            unit=vals.get("unit") or "Unit",
            min_order_qty=vals.get("min_order_qty"),
            is_orderable=True,
            verification_status="verified",
            is_active=True,
        )
        db.add(orderable)
        db.flush()
        orderable_action = "created"
    else:
        if vals.get("sku_code"):
            orderable.sku_code = vals.get("sku_code")
        if vals.get("min_order_qty") is not None:
            orderable.min_order_qty = vals.get("min_order_qty")
        if vals.get("unit"):
            orderable.unit = vals.get("unit")
        orderable.is_orderable = True
        orderable.verification_status = "verified"
        orderable.is_active = True
        db.flush()
    _add_publication(
        db, submission, wrow,
        action=orderable_action, entity_type="orderable_variant", entity_id=orderable.id,
        listing_id=listing.id, actor_id=user.id,
        details={"product_id": product.id, "variant_id": variant.id, "sku_code": orderable.sku_code},
    )

    wrow.approval_status = "published"
    wrow.published_at = now_utc
    wrow.published_entity_type = "vendor_listing"
    wrow.published_entity_id = listing.id
    return {
        "row_number": wrow.row_number,
        "listing_id": listing.id,
        "listing_action": action,
        "material_id": material.id,
        "product_id": product.id,
        "variant_id": variant.id,
        "orderable_variant_id": orderable.id,
        "product_action": product_action,
    }
