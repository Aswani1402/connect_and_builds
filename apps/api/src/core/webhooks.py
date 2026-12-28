import base64
import hashlib
import hmac
import json
import os
import re
import secrets
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import quote as url_quote

from sqlalchemy import text
from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError

from apps.api.src.core.security import create_vendor_invite_token, get_jwt_signing_secret
from apps.api.src.core.rfq_short_link import registered_rfq_share_url
from apps.api.src.core.ssrf import OutboundUrlError, post_webhook_safely, validate_outbound_webhook_url
from packages.db.models import (
    ExternalVendorReference,
    Integration,
    PurchaseOrder,
    PurchaseOrderItem,
    Quote,
    QuoteLineItem,
    RFQ,
    RFQDigestCheckpoint,
    RFQVendorInvitation,
    Requirement,
    Vendor,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookScheduledJob,
)

RETRY_DELAYS_SECONDS = [60, 300, 1800, 7200, 43200] # 1m, 5m, 30m, 2h, 12h
DEFAULT_COMPARISON_WINDOW_MINUTES = 60
MAX_COMPARISON_WINDOW_MINUTES = 1440


def resolve_comparison_window_minutes(intg: Integration, rfq: Optional[RFQ] = None) -> int:
    """Resolve the quotation window: per-RFQ override, else integration default (60), 0 = immediate."""
    override = getattr(rfq, "comparison_window_minutes", None) if rfq is not None else None
    if override is not None:
        try:
            val = int(override)
        except (TypeError, ValueError):
            val = None
        if val is not None and val >= 0:
            return min(val, MAX_COMPARISON_WINDOW_MINUTES)
    raw = getattr(intg, "comparison_window_minutes", None)
    if raw is None:
        return DEFAULT_COMPARISON_WINDOW_MINUTES
    try:
        base = int(raw)
    except (TypeError, ValueError):
        base = DEFAULT_COMPARISON_WINDOW_MINUTES
    return min(max(base, 0), MAX_COMPARISON_WINDOW_MINUTES)


def _get_encryption_key() -> bytes:
    raw = (os.getenv("INTEGRATION_ENCRYPTION_KEY") or "").strip()
    if raw:
        return hashlib.sha256(raw.encode("utf-8")).digest()
    base = get_jwt_signing_secret().encode("utf-8")
    return hmac.new(base, b"nanjilbuilds:webhook_secret_enc:v1", hashlib.sha256).digest()


def _keystream(enc_key: bytes, nonce: bytes, length: int) -> bytes:
    out = bytearray()
    counter = 0
    while len(out) < length:
        block = hmac.new(enc_key, nonce + counter.to_bytes(4, "big"), hashlib.sha256).digest()
        out.extend(block)
        counter += 1
    return bytes(out[:length])


def _get_fernet() -> "Fernet":
    """Derive a Fernet key (32 url-safe bytes) from the configured secret material."""
    from cryptography.fernet import Fernet

    raw = (
        os.getenv("WEBHOOK_ENCRYPTION_KEY")
        or os.getenv("INTEGRATION_ENCRYPTION_KEY")
        or ""
    ).strip()
    if not raw:
        raw = get_jwt_signing_secret()
    if not raw:
        raise ValueError("No secret material configured for webhook encryption")
    key = base64.urlsafe_b64encode(hashlib.sha256(raw.encode("utf-8")).digest())
    return Fernet(key)


def encrypt_webhook_secret(plaintext: str) -> str:
    """Encrypt a webhook signing secret with Fernet (authenticated encryption)."""
    token = _get_fernet().encrypt(plaintext.encode("utf-8")).decode("ascii")
    return f"fernet_v1:{token}"


def _decrypt_legacy_enc_v1(blob: str) -> str:
    """Backward-compatible decryption for secrets written by the previous custom cipher."""
    raw = base64.urlsafe_b64decode(blob.encode("ascii"))
    if len(raw) < 48:
        raise ValueError("Corrupted webhook secret payload")
    nonce, ct, tag = raw[:16], raw[16:-32], raw[-32:]
    enc_key = _get_encryption_key()
    expected_tag = hmac.new(enc_key, b"tag:" + nonce + ct, hashlib.sha256).digest()
    if not hmac.compare_digest(tag, expected_tag):
        raise ValueError("Webhook secret authentication tag mismatch")
    ks = _keystream(enc_key, nonce, len(ct))
    pt = bytes(a ^ b for a, b in zip(ct, ks))
    return pt.decode("utf-8")


def decrypt_webhook_secret(ciphertext: str) -> str:
    """Decrypt a stored webhook signing secret.

    New values use standard Fernet authenticated encryption; legacy `enc_v1:` values
    remain readable so existing deployments can migrate without data loss.
    """
    if ciphertext.startswith("fernet_v1:"):
        from cryptography.fernet import InvalidToken

        try:
            return _get_fernet().decrypt(ciphertext[len("fernet_v1:"):].encode("ascii")).decode("utf-8")
        except InvalidToken as exc:
            raise ValueError("Webhook secret authentication failed") from exc
    if ciphertext.startswith("enc_v1:"):
        return _decrypt_legacy_enc_v1(ciphertext[len("enc_v1:"):])
    raise ValueError("Unsupported webhook secret encoding")


def sign_webhook_payload(secret: str, timestamp: int, raw_body: bytes) -> str:
    signed = f"{timestamp}.".encode("utf-8") + raw_body
    digest = hmac.new(secret.encode("utf-8"), signed, hashlib.sha256).hexdigest()
    return f"sha256={digest}"


def verify_webhook_signature(
    secret: str,
    timestamp_header: Optional[str],
    signature_header: Optional[str],
    raw_body: bytes,
    *,
    tolerance_seconds: int = 300,
    now: Optional[int] = None,
) -> bool:
    """Validate an inbound Connect and Build webhook signature and reject stale replay attempts.

    Consumers should call this with the raw request body *before* JSON parsing. The
    signed value is ``<unix_timestamp>.<raw_body>`` using HMAC-SHA256. Timestamps outside
    the tolerance window are rejected even when the signature itself is valid.
    """
    if not timestamp_header or not signature_header:
        return False
    try:
        timestamp = int(timestamp_header)
    except (TypeError, ValueError):
        return False
    current = int(time.time()) if now is None else int(now)
    if tolerance_seconds < 0 or abs(current - timestamp) > tolerance_seconds:
        return False
    expected = sign_webhook_payload(secret, timestamp, raw_body)
    return hmac.compare_digest(expected, signature_header.strip())


def _default_http_post(url: str, body_bytes: bytes, headers: Dict[str, str], timeout: float = 5.0) -> tuple[int, str]:
    return post_webhook_safely(url, body_bytes, headers, timeout)


# Monkeypatchable transport hook for deterministic tests
http_post_transport: Callable[[str, bytes, Dict[str, str], float], tuple[int, str]] = _default_http_post


def _public_base_url() -> str:
    return (os.getenv("NANJIL_PUBLIC_BASE_URL") or "https://connectandbuilds.vercel.app").rstrip("/")


_COMPARISON_EXCLUDED_QUOTE_STATUSES = {"rejected", "cancelled", "withdrawn", "draft"}


def _comparison_norm_unit(unit) -> str:
    return " ".join(str(unit or "").strip().lower().split())


def _comparison_ts(value) -> float:
    if value is None:
        return 0.0
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value.replace("Z", "+00:00")).timestamp()
        except ValueError:
            return 0.0
    if getattr(value, "tzinfo", None) is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.timestamp()


def build_rfq_comparison_data(db: Session, rfq: RFQ, submitted_through: Optional[datetime] = None) -> dict:
    """Deterministic quotation comparison matrix (parity with Next.js builder).

    Includes each RFQ's expected requirement lines so every quote can be checked
    for missing / unpriced / mismatched lines, and marks superseded vendor
    revisions so older submissions stay in history without being recommended or
    awarded. Filtering/sorting is left to callers; stored data is never mutated.
    """
    query = db.query(Quote).filter(Quote.rfq_id == rfq.id)
    if submitted_through is not None:
        # Quote timestamps are UTC-naive; the checkpoint is UTC-aware.
        cutoff = submitted_through.astimezone(timezone.utc).replace(tzinfo=None)
        query = query.filter(Quote.created_at <= cutoff)
    quotes = query.all()

    expected_items = []
    rfq_line_items = list(getattr(rfq, "line_items", None) or [])
    rfq_line_items.sort(key=lambda ri: (
        getattr(ri, "issue_order", None) is None,
        int(getattr(ri, "issue_order", 0) or 0),
        str(getattr(ri, "id", "") or ""),
    ))
    for ri in rfq_line_items:
        rli = getattr(ri, "requirement_line_item", None)
        if not rli:
            continue
        expected_items.append({
            "requirement_line_item_id": rli.id,
            "rfq_line_item_id": ri.id,
            "external_item_id": getattr(rli, "external_item_id", None),
            "material_name": rli.material_name,
            "requirement_kind": getattr(rli, "requirement_kind", None) or ("service" if getattr(rli, "service_id", None) else "material"),
            "subcategory_name": rli.subcategory_name or "General",
            "spec_notes": rli.spec_notes or None,
            "quantity": int(rli.quantity or 0),
            "unit": rli.unit,
            "duration_text": getattr(rli, "duration_text", None),
            "capacity_or_workers": getattr(rli, "capacity_or_workers", None),
            "target_price_paise": int(rli.target_price_paise) if getattr(rli, "target_price_paise", None) is not None else None,
        })

    identity_by_rli = {item["requirement_line_item_id"]: item for item in expected_items}
    invitation_rows = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq.id).all()
    invited_ids = {
        i.vendor_id for i in invitation_rows
        if (i.status or "").strip().lower() != "declined"
    }
    quoted_vendor_ids = {q.vendor_id for q in quotes}
    quoted_invited_count = len([v for v in invited_ids if v in quoted_vendor_ids])
    from apps.api.src.core.rfq_collection import rfq_submission_closes_at
    close = rfq_submission_closes_at(rfq)
    summary = {
        "invited_vendors": len(invited_ids),
        "quotes_received": len(quotes),
        "pending_responses": max(0, len(invited_ids) - quoted_invited_count),
        "closing_time": close.isoformat() if close is not None else None,
    }

    base = {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "revision": getattr(rfq, "revision", 1) or 1,
        "status": rfq.status,
        "quotes_count": 0,
        "suppliers_quoted": [],
        "comparison_matrix": [],
        "requirement_items": expected_items,
        "summary": summary,
        "recommendation": None,
    }
    if not quotes:
        return base

    def _is_active(q: Quote) -> bool:
        status = (q.status or "").strip().lower()
        return status not in _COMPARISON_EXCLUDED_QUOTE_STATUSES and not (
            submitted_through is not None and status == "invalid"
        )

    # Latest active quotation per vendor is the awardable revision; earlier
    # active revisions remain listed as history with is_superseded=True.
    latest_by_vendor: Dict[str, Quote] = {}
    for q in quotes:
        if not _is_active(q):
            continue
        cur = latest_by_vendor.get(q.vendor_id)
        def order_key(row: Quote):
            return (
                int(getattr(row, "revision_number", 1) or 1) if submitted_through is not None else 0,
                _comparison_ts(row.created_at), row.id,
            )
        if cur is None or order_key(q) > order_key(cur):
            latest_by_vendor[q.vendor_id] = q
    latest_ids = {q.id for q in latest_by_vendor.values()}

    ext_refs = {
        r.shadow_vendor_id: r.external_vendor_ref
        for r in db.query(ExternalVendorReference).filter(ExternalVendorReference.org_id == rfq.org_id).all()
    }
    summaries = []
    for q in quotes:
        v = db.query(Vendor).filter(Vendor.id == q.vendor_id).first()
        lines = db.query(QuoteLineItem).filter(QuoteLineItem.quote_id == q.id).all()
        line_dict = {}
        line_list = []
        line_by_rli: Dict[str, dict] = {}
        line_by_name: Dict[str, List[dict]] = {}
        for li in lines:
            item_entry = {
                "quote_line_item_id": li.id,
                "requirement_line_item_id": li.requirement_line_item_id,
                "rfq_line_item_id": identity_by_rli.get(li.requirement_line_item_id, {}).get("rfq_line_item_id"),
                "external_item_id": identity_by_rli.get(li.requirement_line_item_id, {}).get("external_item_id"),
                "material_id": getattr(li, "material_id", None),
                "material_name": li.material_name,
                "material_id": getattr(li, "material_id", None),
                "category_id": getattr(li, "category_id", None),
                "subcategory_id": getattr(li, "subcategory_id", None),
                "material_code": getattr(li, "material_code", None),
                "brand": getattr(li, "brand", None),
                "manufacturer": getattr(li, "manufacturer", None),
                "variant": getattr(li, "variant", None),
                "sku": getattr(li, "sku", None),
                "remarks": getattr(li, "remarks", None),
                "quantity": int(li.quantity),
                "unit": li.unit,
                "unit_price_paise": int(li.unit_price_paise),
                "unit_price_inr": f"₹{li.unit_price_paise / 100:,.2f}",
                "tax_rate_bps": int(li.tax_rate_bps),
                "tax_rate_percent": li.tax_rate_bps / 100.0,
                "tax_paise": int(li.tax_paise),
                "total_paise": int(li.total_paise),
                "brand_id": getattr(li, "brand_id", None),
                "product_id": getattr(li, "product_id", None),
                "product_variant_id": getattr(li, "product_variant_id", None),
                "orderable_variant_id": getattr(li, "orderable_variant_id", None),
                "selected_product_label": getattr(li, "selected_product_label", None),
                "selected_variant_label": getattr(li, "selected_variant_label", None),
            }
            rli_key = str(li.requirement_line_item_id or "").strip()
            if rli_key:
                line_by_rli[rli_key] = item_entry
            name_key = str(li.material_name or "").strip()
            line_dict[name_key] = item_entry
            line_by_name.setdefault(name_key, []).append(item_entry)
            line_list.append(item_entry)

        missing_items: List[str] = []
        mismatches: List[str] = []
        for exp in expected_items:
            candidates = line_by_name.get(exp["material_name"]) or []
            matched = line_by_rli.get(exp["requirement_line_item_id"]) or (
                candidates[0] if len(candidates) == 1 else None
            )
            if not matched:
                missing_items.append(exp["material_name"])
                continue
            if matched["quantity"] != exp["quantity"] or _comparison_norm_unit(matched["unit"]) != _comparison_norm_unit(exp["unit"]):
                mismatches.append(exp["material_name"])
            if not matched["unit_price_paise"] or matched["unit_price_paise"] <= 0:
                if exp["material_name"] not in missing_items:
                    missing_items.append(exp["material_name"])
        if expected_items:
            is_comparable = len(missing_items) == 0 and len(mismatches) == 0
        else:
            is_comparable = any(line["unit_price_paise"] > 0 for line in line_list)

        status_norm = (q.status or "").strip().lower()
        active = _is_active(q)
        is_latest_revision = q.id in latest_ids
        is_superseded = active and not is_latest_revision
        latest_q = latest_by_vendor.get(q.vendor_id)
        can_award = active and is_latest_revision and status_norm != "awarded"

        summaries.append({
            "quote_id": q.id,
            "quote_number": q.quote_number,
            "status": q.status,
            "vendor_id": q.vendor_id,
            "external_vendor_ref": ext_refs.get(q.vendor_id),
            "vendor_source": "external" if q.vendor_id in ext_refs else "nanjilbuilds",
            "vendor_name": v.name if v else "Unknown",
            "vendor_town": v.town if v else "",
            "contact_person": getattr(v, "contact_person", None) if v else None,
            "contact_phone": getattr(v, "phone", None) if v else None,
            "is_verified": bool(v.is_verified) if v else False,
            "subtotal_paise": int(q.subtotal_paise),
            "tax_paise": int(q.tax_paise),
            "delivery_paise": int(q.delivery_paise),
            "other_charges_paise": int(getattr(q, "other_charges_paise", 0) or 0),
            "total_paise": int(q.total_paise),
            "total_inr": f"₹{q.total_paise / 100:,.2f}",
            "payment_terms": q.payment_terms,
            "delivery_timeline": getattr(q, "delivery_timeline", None),
            "delivery_location": getattr(q, "delivery_location", None),
            "delivery_terms": getattr(q, "delivery_terms", None),
            "valid_until": q.valid_until.isoformat() if q.valid_until else None,
            "notes": getattr(q, "notes", None),
            "revision_number": int(getattr(q, "revision_number", 1) or 1),
            "previous_quote_id": getattr(q, "previous_quote_id", None),
            "submission_outcome": getattr(q, "submission_outcome", None),
            "submitted_at": q.created_at.isoformat() if q.created_at else None,
            "is_comparable": is_comparable,
            "missing_items": missing_items,
            "unit_or_qty_mismatches": mismatches,
            "is_latest_revision": is_latest_revision,
            "is_superseded": is_superseded,
            "superseded_by_quote_id": (latest_q.id if (is_superseded and latest_q is not None) else None),
            "superseded_by_quote_number": (latest_q.quote_number if (is_superseded and latest_q is not None) else None),
            "can_award": can_award,
            "line_items": line_dict,
            "line_items_by_requirement_id": line_by_rli,
            "items": line_list,
        })

    summaries.sort(key=lambda x: (x["total_paise"], x["quote_id"]))
    best = next((m for m in summaries if m["is_comparable"] and m["can_award"]), None)
    return {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "revision": getattr(rfq, "revision", 1) or 1,
        "status": rfq.status,
        "quotes_count": len(summaries),
        "suppliers_quoted": [s["vendor_name"] for s in summaries],
        "comparison_matrix": summaries,
        "requirement_items": expected_items,
        "summary": summary,
        "recommendation": {
            "recommended_quote_id": best["quote_id"],
            "vendor_name": best["vendor_name"],
            "lowest_total_inr": best["total_inr"],
            "reason": "Lowest total landed price among complete, like-for-like quotations. This is a comparison aid only — the builder must review and choose the supplier.",
        } if best else None,
    }


def _build_rfq_created_payload(db: Session, rfq: RFQ, req_obj: Optional[Requirement]) -> dict:
    from apps.api.src.core.rfq_collection import collection_fields
    invs = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq.id).all()
    ext_map = {
        r.shadow_vendor_id: r
        for r in db.query(ExternalVendorReference).filter(ExternalVendorReference.org_id == rfq.org_id).all()
    }
    base_url = _public_base_url()
    quote_links = []
    for inv in invs:
        from apps.api.src.core.rfq_collection import invitation_ttl_seconds
        tok = create_vendor_invite_token(rfq.id, inv.vendor_id, ttl_seconds=invitation_ttl_seconds(inv))
        signed_path = f"/quote/{rfq.id}?t={url_quote(tok, safe='')}"
        v = db.query(Vendor).filter(Vendor.id == inv.vendor_id).first()
        ext = ext_map.get(inv.vendor_id)
        quote_links.append({
            "vendor_source": "external" if ext else "nanjilbuilds",
            "vendor_ref": ext.external_vendor_ref if ext else inv.vendor_id,
            "vendor_id": inv.vendor_id,
            "vendor_name": ext.vendor_name if ext else (v.name if v else "Supplier"),
            "signed_path": signed_path,
            "url": f"{base_url}{signed_path}",
        })
    return {
        "builder_reference": req_obj.external_id if req_obj else None,
        "nanjil_requirement_id": req_obj.requirement_code if req_obj else rfq.requirement_id,
        "requirement_id": rfq.requirement_id,
        "nanjil_rfq_id": rfq.rfq_number,
        "rfq_id": rfq.id,
        "revision": getattr(rfq, "revision", 1) or 1,
        **collection_fields(rfq),
        "rfq_share_url": registered_rfq_share_url(rfq, req_obj, base_url),
        "quote_links": quote_links,
        "items": [{"requirement_line_item_id": ri.requirement_line_item.id, "rfq_line_item_id": ri.id, "external_item_id": getattr(ri.requirement_line_item, "external_item_id", None), "material": ri.requirement_line_item.material_name, "quantity": int(ri.requirement_line_item.quantity), "unit": ri.requirement_line_item.unit} for ri in rfq.line_items if ri.requirement_line_item],
    }


def _build_quote_received_payload(db: Session, rfq: RFQ, req_obj: Optional[Requirement], quote: Quote) -> dict:
    v = db.query(Vendor).filter(Vendor.id == quote.vendor_id).first()
    ext = db.query(ExternalVendorReference).filter(
        ExternalVendorReference.org_id == rfq.org_id,
        ExternalVendorReference.shadow_vendor_id == quote.vendor_id,
    ).first()
    lines = db.query(QuoteLineItem).filter(QuoteLineItem.quote_id == quote.id).all()
    comp = build_rfq_comparison_data(db, rfq)
    identity_by_rli = {item["requirement_line_item_id"]: item for item in comp.get("requirement_items", [])}
    return {
        "builder_reference": req_obj.external_id if req_obj else None,
        "nanjil_requirement_id": req_obj.requirement_code if req_obj else rfq.requirement_id,
        "nanjil_rfq_id": rfq.rfq_number,
        "rfq_id": rfq.id,
        "revision": getattr(rfq, "revision", 1) or 1,
        "quote": {
            "quote_id": quote.quote_number,
            "id": quote.id,
            "quote_number": quote.quote_number,
            "status": getattr(quote, "status", None),
            "revision_number": int(getattr(quote, "revision_number", 1) or 1),
            "previous_quote_id": getattr(quote, "previous_quote_id", None),
            "vendor": {
                "vendor_id": quote.vendor_id,
                "vendor_ref": ext.external_vendor_ref if ext else quote.vendor_id,
                "vendor_source": "external" if ext else "nanjilbuilds",
                "name": v.name if v else "Supplier",
            },
            "items": [
                {
                    "requirement_line_item_id": li.requirement_line_item_id,
                    "rfq_line_item_id": identity_by_rli.get(li.requirement_line_item_id, {}).get("rfq_line_item_id"),
                    "external_item_id": identity_by_rli.get(li.requirement_line_item_id, {}).get("external_item_id"),
                    "material_id": getattr(li, "material_id", None),
                    "material": li.material_name,
                    "material_id": getattr(li, "material_id", None),
                    "category_id": getattr(li, "category_id", None),
                    "subcategory_id": getattr(li, "subcategory_id", None),
                    "material_code": getattr(li, "material_code", None),
                    "brand": getattr(li, "brand", None),
                    "manufacturer": getattr(li, "manufacturer", None),
                    "variant": getattr(li, "variant", None),
                    "sku": getattr(li, "sku", None),
                    "remarks": getattr(li, "remarks", None),
                    "requested_quantity": int(li.quantity),
                    "requested_unit": li.unit,
                    "quoted_unit_rate_paise": int(li.unit_price_paise),
                    "quoted_unit_rate": li.unit_price_paise / 100.0,
                    "gst_percent": li.tax_rate_bps / 100.0,
                    "tax_paise": int(li.tax_paise),
                    "line_amount_paise": int(li.tax_basis_paise),
                    "line_amount": li.tax_basis_paise / 100.0,
                    "line_total_paise": int(li.total_paise),
                    "brand_id": getattr(li, "brand_id", None),
                    "product_id": getattr(li, "product_id", None),
                    "product_variant_id": getattr(li, "product_variant_id", None),
                    "orderable_variant_id": getattr(li, "orderable_variant_id", None),
                    "selected_product_label": getattr(li, "selected_product_label", None),
                    "selected_variant_label": getattr(li, "selected_variant_label", None),
                }
                for li in lines
            ],
            "subtotal_paise": int(quote.subtotal_paise),
            "subtotal": quote.subtotal_paise / 100.0,
            "gst_amount_paise": int(quote.tax_paise),
            "gst_amount": quote.tax_paise / 100.0,
            "delivery_charges_paise": int(quote.delivery_paise),
            "delivery_charges": quote.delivery_paise / 100.0,
            "other_charges_paise": int(getattr(quote, "other_charges_paise", 0) or 0),
            "other_charges": int(getattr(quote, "other_charges_paise", 0) or 0) / 100.0,
            "delivery_timeline": getattr(quote, "delivery_timeline", None),
            "delivery_location": getattr(quote, "delivery_location", None),
            "delivery_terms": getattr(quote, "delivery_terms", None),
            "payment_terms": quote.payment_terms,
            "valid_until": quote.valid_until.isoformat() if quote.valid_until else None,
            "notes": getattr(quote, "notes", None),
            "total_amount_paise": int(quote.total_paise),
            "total_amount": quote.total_paise / 100.0,
            "currency": "INR",
            "submission_outcome": getattr(quote, "submission_outcome", None),
            "submitted_at": quote.created_at.isoformat() if quote.created_at else datetime.now(timezone.utc).isoformat(),
        },
        # Privacy: never expose competitor quotes, rates or ranking to webhook consumers.
        "comparison_summary": {
            "quotes_count": comp["quotes_count"],
        },
    }


def _build_purchase_order_payload(
    db: Session,
    po: PurchaseOrder,
    rfq: Optional[RFQ],
    req_obj: Optional[Requirement],
    extra_data: Optional[dict] = None,
) -> dict:
    v = db.query(Vendor).filter(Vendor.id == po.vendor_id).first()
    ext = db.query(ExternalVendorReference).filter(
        ExternalVendorReference.org_id == po.org_id,
        ExternalVendorReference.shadow_vendor_id == po.vendor_id,
    ).first()
    po_items = db.query(PurchaseOrderItem).filter(PurchaseOrderItem.purchase_order_id == po.id).all()
    payload: Dict[str, Any] = {
        "builder_reference": req_obj.external_id if req_obj else None,
        "nanjil_requirement_id": req_obj.requirement_code if req_obj else (rfq.requirement_id if rfq else None),
        "nanjil_rfq_id": rfq.rfq_number if rfq else None,
        "rfq_id": po.rfq_id,
        "quote_id": po.quote_id,
        "po_id": po.id,
        "po_number": po.po_number,
        "status": po.status,
        "delivery_status": getattr(po, "delivery_status", None) or "pending",
        "rfq_number": getattr(po, "rfq_number", None) or (rfq.rfq_number if rfq else None),
        "quote_number": getattr(po, "quote_number", None),
        "vendor": {
            "vendor_id": po.vendor_id,
            "vendor_ref": ext.external_vendor_ref if ext else po.vendor_id,
            "vendor_source": "external" if ext else "nanjilbuilds",
            "name": v.name if v else "Supplier",
        },
        "subtotal_paise": int(po.subtotal_paise),
        "tax_paise": int(po.tax_paise),
        "delivery_paise": int(po.delivery_paise),
        "other_charges_paise": int(getattr(po, "other_charges_paise", 0) or 0),
        "total_paise": int(po.total_paise),
        "total_inr": f"₹{po.total_paise / 100:,.2f}",
        "delivery_address": po.delivery_address,
        "expected_delivery_date": po.expected_delivery_date.isoformat() if getattr(po, "expected_delivery_date", None) else None,
        "pdf_url": po.pdf_url or f"/api/v1/procurement/purchase-orders/{po.id}/pdf",
        "items": [
            {
                "material_id": getattr(it, "material_id", None),
                "material_name": it.material_name,
                "material_id": getattr(it, "material_id", None),
                "category_id": getattr(it, "category_id", None),
                "subcategory_id": getattr(it, "subcategory_id", None),
                "material_code": getattr(it, "material_code", None),
                "brand": getattr(it, "brand", None),
                "manufacturer": getattr(it, "manufacturer", None),
                "variant": getattr(it, "variant", None),
                "sku": getattr(it, "sku", None),
                "quantity": int(it.quantity),
                "unit": it.unit,
                "unit_price_paise": int(it.unit_price_paise),
                "tax_rate_bps": int(it.tax_rate_bps),
                "total_paise": int(it.total_paise),
                "brand_id": getattr(it, "brand_id", None),
                "product_id": getattr(it, "product_id", None),
                "product_variant_id": getattr(it, "product_variant_id", None),
                "orderable_variant_id": getattr(it, "orderable_variant_id", None),
                "selected_product_label": getattr(it, "selected_product_label", None),
                "selected_variant_label": getattr(it, "selected_variant_label", None),
            }
            for it in po_items
        ],
    }
    if extra_data:
        payload.update(extra_data)
    return payload


def _attempt_delivery(
    db: Session,
    delivery: WebhookDelivery,
    endpoint: WebhookEndpoint,
    *,
    claim_id: Optional[str] = None,
    lease_version: Optional[int] = None,
) -> WebhookDelivery:
    now = datetime.now(timezone.utc)
    ts = int(now.timestamp())
    body_bytes = delivery.payload_json.encode("utf-8")
    try:
        validate_outbound_webhook_url(endpoint.url, resolve_dns=True)
        secret = decrypt_webhook_secret(endpoint.signing_secret_encrypted)
        sig = sign_webhook_payload(secret, ts, body_bytes)
        headers = {
            "Content-Type": "application/json",
            "User-Agent": "ConnectAndBuilds-Webhooks/1.0",
            "X-ConnectAndBuilds-Timestamp": str(ts),
            "X-ConnectAndBuilds-Signature": sig,
            "X-ConnectAndBuilds-Event": delivery.event_type,
            "X-ConnectAndBuilds-Event-Id": delivery.event_id,
            # Legacy aliases remain identical for existing ERP integrations.
            "X-Nanjil-Timestamp": str(ts),
            "X-Nanjil-Signature": sig,
            "X-Nanjil-Event": delivery.event_type,
            "X-Nanjil-Event-Id": delivery.event_id,
        }
        status_code, resp_excerpt = http_post_transport(endpoint.url, body_bytes, headers, 5.0)
        delivery.attempt_count = int(delivery.attempt_count or 0) + 1
        delivery.last_http_status = status_code
        if 200 <= status_code < 300:
            delivery.status = "delivered"
            delivery.delivered_at = now
            delivery.next_retry_at = None
            delivery.last_error = None
            endpoint.last_verified_at = now
        else:
            delivery.last_error = f"HTTP {status_code}: {resp_excerpt[:300]}"
            idx = delivery.attempt_count - 1
            if idx < len(RETRY_DELAYS_SECONDS):
                delivery.status = "retrying"
                delivery.next_retry_at = now + timedelta(seconds=RETRY_DELAYS_SECONDS[idx])
            else:
                delivery.status = "failed"
                delivery.next_retry_at = None
    except OutboundUrlError:
        delivery.attempt_count = int(delivery.attempt_count or 0) + 1
        delivery.last_http_status = None
        delivery.last_error = "Webhook endpoint URL is not permitted."
        idx = delivery.attempt_count - 1
        if idx < len(RETRY_DELAYS_SECONDS):
            delivery.status = "retrying"
            delivery.next_retry_at = now + timedelta(seconds=RETRY_DELAYS_SECONDS[idx])
        else:
            delivery.status = "failed"
            delivery.next_retry_at = None
    except Exception:
        delivery.attempt_count = int(delivery.attempt_count or 0) + 1
        delivery.last_http_status = None
        delivery.last_error = "Webhook delivery failed due to a transport error."
        idx = delivery.attempt_count - 1
        if idx < len(RETRY_DELAYS_SECONDS):
            delivery.status = "retrying"
            delivery.next_retry_at = now + timedelta(seconds=RETRY_DELAYS_SECONDS[idx])
        else:
            delivery.status = "failed"
            delivery.next_retry_at = None

    # 28H-A optional claim-aware stale-worker guard. Direct callers (claim_id is
    # None) preserve the legacy unconditional commit exactly. Queued workers that
    # claimed the row pass their claim token/version; if the lease expired and another
    # worker reclaimed ownership, this stale result must NOT overwrite the newer state.
    if claim_id is not None:
        from packages.db.session import SessionLocal as _ClaimCheckSession

        chk = _ClaimCheckSession()
        try:
            current = (
                chk.query(WebhookDelivery.claim_id, WebhookDelivery.lease_version)
                .filter(WebhookDelivery.id == delivery.id)
                .first()
            )
        finally:
            chk.close()
        is_owner = (
            current is not None
            and current[0] == claim_id
            and (lease_version is None or current[1] == lease_version)
        )
        if not is_owner:
            # Discard this stale worker's dirty in-memory result without committing;
            # the current lease owner's row/result is left untouched.
            db.rollback()
            return delivery
        # Claim-aware owner path: the attempt is finished and ownership was verified,
        # so release the processing lease. Otherwise a completed worker leaves a
        # future lease_expires_at that blocks explicit manual retry / recovery until
        # the TTL lapses. Legacy direct callers (claim_id None) never enter this branch.
        delivery.claim_id = None
        delivery.locked_by = None
        delivery.lease_expires_at = None

    db.commit()
    if str(getattr(delivery, "status", "") or "").lower() == "delivered":
        try:
            _reconcile_digest_checkpoint_from_delivery(delivery)
        except Exception:
            # Delivery is already confirmed/committed; checkpoint repair is retried by recovery.
            pass
    return delivery


def stable_delivery_event_id(logical_event_id: str, endpoint_id: str) -> str:
    """Unique per-endpoint outbox event id that always fits event_id(String(64)).

    Deterministic for retries/replays. Uses the legacy ``logical:endpoint`` form when
    it fits, otherwise a deterministic 12-hex endpoint suffix, then a bounded digest.
    """
    logical_event_id = str(logical_event_id)
    endpoint_id = str(endpoint_id)
    full = f"{logical_event_id}:{endpoint_id}"
    if len(full) <= 64:
        return full
    endpoint_hash = hashlib.sha256(endpoint_id.encode("utf-8")).hexdigest()
    for take in (12, 8, 7, 6):
        candidate = f"{logical_event_id}:{endpoint_hash[:take]}"
        if len(candidate) <= 64:
            return candidate
    return "evt_" + hashlib.sha256(full.encode("utf-8")).hexdigest()[:40]


def _reconcile_digest_checkpoint_from_delivery(delivery: WebhookDelivery, session=None) -> bool:
    """Advance a digest checkpoint only after its outbox delivery is confirmed delivered."""
    if str(getattr(delivery, "status", "") or "").lower() != "delivered":
        return False
    # Strip the optional per-endpoint suffix (logical[:endpoint-or-hash]).
    logical = str(getattr(delivery, "event_id", "") or "").split(":", 1)[0]
    if not logical.startswith("evt_job_whj_digest_"):
        return False
    job_id = logical[len("evt_job_"):]
    match = re.search(r"_g(\d+)_(?:15|30|45|final)$", job_id)
    event_generation = int(match.group(1)) if match else None
    if event_generation is None:
        return False

    own_session = session is None
    if own_session:
        from packages.db.session import SessionLocal

        s = SessionLocal()
    else:
        s = session
    try:
        cp = s.query(RFQDigestCheckpoint).filter(RFQDigestCheckpoint.job_id == job_id).first()
        if cp is None:
            return False
        status = str(cp.status or "").lower()
        if status in ("delivered", "superseded", "cancelled") or cp.delivered_at is not None:
            return False
        rfq = s.query(RFQ).filter(RFQ.id == cp.rfq_id).first()
        if rfq is None:
            return False
        rfq_generation = int(getattr(rfq, "collection_generation", 1) or 1)
        cp_generation = int(cp.generation or 0)
        if cp_generation != event_generation or cp_generation != rfq_generation:
            return False
        now = datetime.now(timezone.utc)
        window = json.loads(delivery.payload_json or "{}").get("digest") or {}
        changes = {}
        if window.get("generation") == cp_generation and window.get("stage") == cp.stage:
            changes = {k: int(window[k]) for k in ("new_count", "revised_count", "cumulative_count")}
            cursor = window.get("cursor") or {}
            if cursor.get("quote_id") and cursor.get("created_at"):
                changes.update(last_quote_id=cursor["quote_id"],
                               last_quote_created_at=datetime.fromisoformat(cursor["created_at"]))
        updated = (
            s.query(RFQDigestCheckpoint)
            .filter(
                RFQDigestCheckpoint.id == cp.id,
                RFQDigestCheckpoint.generation == rfq_generation,
                ~RFQDigestCheckpoint.status.in_(["delivered", "superseded", "cancelled"]),
            )
            .update(
                {
                    **changes,
                    "status": "delivered",
                    "delivered_at": now,
                    "updated_at": now,
                },
                synchronize_session=False,
            )
        )
        if updated:
            s.commit()
            return True
        s.rollback()
        return False
    except Exception:
        try:
            s.rollback()
        except Exception:
            pass
        return False
    finally:
        if own_session:
            s.close()


def recover_delivered_digest_checkpoints(batch_size: int = 100) -> dict:
    """Repair delivered digest outbox rows whose checkpoint advance was interrupted."""
    from packages.db.session import SessionLocal

    limit = max(1, min(int(batch_size or 100), 200))
    summary = {"scanned": 0, "reconciled": 0, "errors": 0}
    s = SessionLocal()
    try:
        rows = (
            s.query(WebhookDelivery)
            .filter(
                WebhookDelivery.status == "delivered",
                WebhookDelivery.delivered_at.isnot(None),
                WebhookDelivery.event_id.like("evt_job_whj_digest_%"),
            )
            .order_by(WebhookDelivery.delivered_at.asc())
            .limit(limit)
            .all()
        )
        for delivery in rows:
            summary["scanned"] += 1
            try:
                saved_id = delivery.id
                delivery_copy = s.query(WebhookDelivery).filter(WebhookDelivery.id == saved_id).first()
                if delivery_copy is not None and _reconcile_digest_checkpoint_from_delivery(delivery_copy, session=s):
                    summary["reconciled"] += 1
            except Exception:
                summary["errors"] += 1
    except Exception:
        summary["errors"] += 1
    finally:
        try:
            s.close()
        except Exception:
            pass
    return summary


def _payload_identity(payload_json: str) -> str:
    """Normalize payload for logical identity comparison (ignore volatile timestamp)."""
    try:
        obj = json.loads(payload_json)
        if isinstance(obj, dict):
            obj = {k: v for k, v in obj.items() if k != "timestamp"}
        return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    except Exception:
        return str(payload_json or "")


def _stable_delivery_matches(
    deliv: WebhookDelivery,
    *,
    org_id: str,
    integration_id: str,
    event_type: str,
    entity_type: str,
    entity_id: str,
    payload_json: str,
) -> bool:
    return (
        str(deliv.org_id or "") == str(org_id)
        and str(deliv.integration_id or "") == str(integration_id)
        and str(deliv.event_type or "") == str(event_type)
        and str(deliv.entity_type or "") == str(entity_type)
        and str(deliv.entity_id or "") == str(entity_id)
        and _payload_identity(str(deliv.payload_json or "")) == _payload_identity(payload_json)
    )


def emit_integration_event_best_effort(
    db: Session,
    *,
    org_id: str,
    event_type: str,
    entity_type: str,
    entity_id: str,
    rfq: Optional[RFQ] = None,
    req_obj: Optional[Requirement] = None,
    quote: Optional[Quote] = None,
    po: Optional[PurchaseOrder] = None,
    extra_data: Optional[dict] = None,
    event_id: Optional[str] = None,
    worker_id: Optional[str] = None,
    raise_on_error: bool = False,
) -> List[str]:
    """
    Create and attempt delivery for outbound webhooks AFTER primary commit.
    Never throws or rolls back caller transactions on downstream failures.

    When event_id is provided (scheduled/stable events), delivery creation is
    conflict-safe: an existing delivery with the same event id is reused only when it
    represents the same logical event. Conflicting identity/payload is rejected.
    A delivered event is not re-sent.
    """
    delivery_ids: List[str] = []
    try:
        integrations = (
            db.query(Integration)
            .filter(Integration.org_id == org_id, Integration.is_enabled == True)
            .all()
        )
        if not integrations:
            return []

        for intg in integrations:
            endpoints = (
                db.query(WebhookEndpoint)
                .filter(
                    WebhookEndpoint.integration_id == intg.id,
                    WebhookEndpoint.is_enabled == True,
                )
                .all()
            )
            for ep in endpoints:
                try:
                    subscribed = json.loads(ep.subscribed_events or "[]")
                except Exception:
                    subscribed = []
                if event_type != "webhook.test" and event_type not in subscribed:
                    continue

                evt_id = (
                    stable_delivery_event_id(event_id, ep.id)
                    if event_id
                    else f"evt_{secrets.token_hex(12)}"
                )
                body: Dict[str, Any] = {
                    "event": event_type,
                    "event_id": evt_id,
                    "timestamp": datetime.now(timezone.utc).isoformat(),
                }
                if event_type == "rfq.created" and rfq is not None:
                    body.update(_build_rfq_created_payload(db, rfq, req_obj))
                elif event_type == "quote.received" and rfq is not None and quote is not None:
                    body.update(_build_quote_received_payload(db, rfq, req_obj, quote))
                    win_mins = resolve_comparison_window_minutes(intg, rfq)
                    body["comparison_window_minutes"] = win_mins
                elif event_type in {"rfq.completed", "rfq.comparison_ready"} and rfq is not None:
                    digest = (extra_data or {}).get("digest")
                    cutoff = None
                    if digest:
                        raw_cutoff = (extra_data or {}).get("comparison_cutoff")
                        if not isinstance(raw_cutoff, str):
                            raise ValueError("Scheduled comparison requires its checkpoint cutoff")
                        cutoff = datetime.fromisoformat(raw_cutoff.replace("Z", "+00:00"))
                        if cutoff.tzinfo is None:
                            raise ValueError("Scheduled comparison cutoff must be timezone-aware")
                    comp = (build_rfq_comparison_data(db, rfq, submitted_through=cutoff)
                            if digest else build_rfq_comparison_data(db, rfq))
                    if digest and digest.get("stage") == "final":
                        latest = [row for row in comp["comparison_matrix"]
                                  if row["is_latest_revision"] and not row["is_superseded"]]
                        body["comparison_scope"] = "final_snapshot"
                        comp = dict(comp, quotes_count=len(latest),
                                    suppliers_quoted=[row["vendor_name"] for row in latest],
                                    comparison_matrix=latest)
                    elif digest:
                        matrix = {row["quote_id"]: row for row in comp["comparison_matrix"]}
                        delta = [matrix[i] for i in digest["quote_ids"] if i in matrix]
                        body["comparison_scope"] = "delta"
                        comp = {"rfq_id": rfq.id, "quotes_count": len(delta), "comparison_matrix": delta}
                    body.update({
                        "builder_reference": req_obj.external_id if req_obj else None,
                        "nanjil_requirement_id": req_obj.requirement_code if req_obj else rfq.requirement_id,
                        "nanjil_rfq_id": rfq.rfq_number,
                        "rfq_id": rfq.id,
                        "revision": getattr(rfq, "revision", 1) or 1,
                        "comparison_window_minutes": resolve_comparison_window_minutes(intg, rfq),
                        "comparison": comp,
                    })
                elif event_type in {"purchase_order.created", "purchase_order.status_updated"} and po is not None:
                    body.update(_build_purchase_order_payload(db, po, rfq, req_obj, extra_data=extra_data))
                if extra_data and event_type not in {"purchase_order.created", "purchase_order.status_updated"}:
                    body.update(extra_data)

                payload_json = json.dumps(body)
                deliv = None
                existing = db.query(WebhookDelivery).filter(WebhookDelivery.event_id == evt_id).first()
                if existing is not None:
                    if not _stable_delivery_matches(
                        existing,
                        org_id=org_id,
                        integration_id=intg.id,
                        event_type=event_type,
                        entity_type=entity_type,
                        entity_id=entity_id,
                        payload_json=payload_json,
                    ):
                        raise ValueError(f"conflicting_delivery_identity:{evt_id}")
                    deliv = existing
                    if deliv.status == "delivered":
                        delivery_ids.append(deliv.id)
                        continue
                else:
                    deliv = WebhookDelivery(
                        webhook_endpoint_id=ep.id,
                        integration_id=intg.id,
                        org_id=org_id,
                        event_id=evt_id,
                        event_type=event_type,
                        entity_type=entity_type,
                        entity_id=entity_id,
                        payload_json=payload_json,
                        attempt_count=0,
                        status="pending",
                    )
                    db.add(deliv)
                    try:
                        db.commit()
                    except IntegrityError:
                        db.rollback()
                        existing = db.query(WebhookDelivery).filter(WebhookDelivery.event_id == evt_id).first()
                        if existing is None:
                            raise
                        if not _stable_delivery_matches(
                            existing,
                            org_id=org_id,
                            integration_id=intg.id,
                            event_type=event_type,
                            entity_type=entity_type,
                            entity_id=entity_id,
                            payload_json=payload_json,
                        ):
                            raise ValueError(f"conflicting_delivery_identity:{evt_id}")
                        deliv = existing
                        if deliv.status == "delivered":
                            delivery_ids.append(deliv.id)
                            continue
                    else:
                        db.refresh(deliv)

                # 28H-A: claim this exact delivery before outbound HTTP so overlapping
                # inline/retry/cron workers cannot double-deliver it. The claim commits a
                # short processing lease; no DB row lock is held across the HTTP request.
                from apps.api.src.core.webhook_claims import claim_delivery_by_id
                claim_token = claim_delivery_by_id(
                    db, deliv.id, worker_id=worker_id or f"inline:{org_id}"
                )
                if not claim_token:
                    # Another worker owns/handles this delivery, or it is no longer
                    # claimable (terminal/active lease). Do not POST; close the read tx.
                    db.rollback()
                    if raise_on_error:
                        raise RuntimeError(f"delivery_not_claimable:{evt_id}")
                    continue
                _attempt_delivery(
                    db,
                    deliv,
                    ep,
                    claim_id=claim_token["claim_id"],
                    lease_version=claim_token.get("lease_version"),
                )
                delivery_ids.append(deliv.id)
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
        if raise_on_error:
            raise
    return delivery_ids


def schedule_comparison_window_if_configured(
    db: Session, *, org_id: str, rfq: Optional[RFQ], start_now: bool = False
) -> List[dict]:
    """Enqueue the delayed comparison summary webhook (60-minute default, per-RFQ override).

    ``start_now`` advances an already-pending job when the RFQ closes early so an
    approved early close still delivers the summary immediately.
    """
    scheduled: List[dict] = []
    if not rfq:
        return scheduled
    try:
        integrations = (
            db.query(Integration)
            .filter(
                Integration.org_id == org_id,
                Integration.is_enabled == True,
            )
            .all()
        )
        now = datetime.now(timezone.utc)
        for intg in integrations:
            existing = (
                db.query(WebhookScheduledJob)
                .filter(
                    WebhookScheduledJob.integration_id == intg.id,
                    WebhookScheduledJob.rfq_id == rfq.id,
                    WebhookScheduledJob.event_type == "rfq.comparison_ready",
                    WebhookScheduledJob.status.in_(["pending", "dispatched"]),
                )
                .first()
            )
            if existing:
                if existing.status == "pending" and start_now:
                    existing.scheduled_for = now
                    db.commit()
                    db.refresh(existing)
                scheduled.append({"job_id": existing.id, "scheduled_for": existing.scheduled_for.isoformat(), "status": existing.status})
                continue
            win = resolve_comparison_window_minutes(intg, rfq)
            if win <= 0:
                continue
            # A late first quote must not restart collection. Legacy RFQs may
            # have no stored deadline, so retain their original fallback.
            due_at = rfq.collection_deadline or now + timedelta(minutes=win)
            if due_at.tzinfo is None:
                due_at = due_at.replace(tzinfo=timezone.utc)
            job = WebhookScheduledJob(
                org_id=org_id,
                integration_id=intg.id,
                rfq_id=rfq.id,
                event_type="rfq.comparison_ready",
                scheduled_for=due_at,
                status="pending",
            )
            db.add(job)
            db.commit()
            db.refresh(job)
            scheduled.append({"job_id": job.id, "scheduled_for": due_at.isoformat(), "status": "pending"})
    except Exception:
        try:
            db.rollback()
        except Exception:
            pass
    return scheduled


def dispatch_due_comparison_jobs(
    db: Session,
    *,
    org_id: Optional[str] = None,
    force: bool = False,
) -> List[dict]:
    """Dispatch due scheduled comparison jobs using atomic claim/lease ownership.

    Jobs are claimed before dispatch (SKIP LOCKED on PG, atomic CAS on SQLite fallback),
    so concurrent workers/overlapping cron runs cannot dispatch the same job. Expired
    processing leases are reclaimable. Completion is ownership-guarded so a stale worker
    cannot mark a reclaimed job dispatched.
    """
    from apps.api.src.core.webhook_claims import (
        claim_due_jobs,
        guarded_update_scheduled_job,
        release_scheduled_job_after_failure,
        stable_scheduled_event_id,
    )

    now = datetime.now(timezone.utc)
    worker_id = f"dispatcher:{secrets.token_hex(6)}"
    claimed_jobs = claim_due_jobs(
        db,
        worker_id=worker_id,
        batch_size=100,
        lease_seconds=120,
        now=now,
        org_id=org_id,
        force=force,
    )
    dispatched: List[dict] = []
    for claim in claimed_jobs:
        job_id = claim["id"]
        claim_id = claim["claim_id"]
        lease_version = int(claim.get("lease_version") or 0)
        job_rfq_id = claim.get("rfq_id")
        job_org_id = claim.get("org_id")
        job_event_type = claim.get("event_type") or "rfq.comparison_ready"
        scheduled_for_iso = claim.get("scheduled_for")
        try:
            rfq = db.query(RFQ).filter(RFQ.id == job_rfq_id).first() if job_rfq_id else None
            req_obj = db.query(Requirement).filter(Requirement.id == rfq.requirement_id).first() if rfq else None

            digest = None
            comparison_cutoff = None
            # Digest jobs must never run for a superseded/terminal checkpoint or an
            # old collection generation, even if they were already claimed.
            if str(job_id).startswith("whj_digest_"):
                cp = (
                    db.query(RFQDigestCheckpoint)
                    .filter(RFQDigestCheckpoint.job_id == job_id)
                    .first()
                )
                rfq_generation = int(getattr(rfq, "collection_generation", 1) or 1) if rfq else 0
                cp_status = str(cp.status or "").lower() if cp else ""
                if (
                    cp is None
                    or rfq is None
                    or cp_status in ("delivered", "superseded", "cancelled")
                    or int(cp.generation or 0) != rfq_generation
                ):
                    guarded_update_scheduled_job(
                        db,
                        job_id,
                        claim_id=claim_id,
                        lease_version=lease_version,
                        values={
                            "status": "cancelled",
                            "last_error": "digest_checkpoint_superseded_or_terminal",
                            "locked_by": None,
                            "locked_at": None,
                            "lease_expires_at": None,
                            "claim_id": None,
                        },
                    )
                    continue

                checkpoint_time = cp.scheduled_for
                if checkpoint_time is not None:
                    if checkpoint_time.tzinfo is None:
                        checkpoint_time = checkpoint_time.replace(tzinfo=timezone.utc)
                    checkpoint_time = checkpoint_time.astimezone(timezone.utc)
                if checkpoint_time is None or checkpoint_time > datetime.now(timezone.utc):
                    # The claimed job may have been forced early or rescheduled;
                    # never deliver a future checkpoint as a completed snapshot.
                    guarded_update_scheduled_job(
                        db, job_id, claim_id=claim_id, lease_version=lease_version,
                        values={"status": "pending", "locked_by": None, "claim_id": None,
                                "locked_at": None, "lease_expires_at": None},
                    )
                    continue
                comparison_cutoff = checkpoint_time.isoformat()
                if db.get_bind().dialect.name == "postgresql":
                    digest = db.scalar(text("select cb_digest_window(:job)"), {"job": job_id})
                    if not digest:
                        guarded_update_scheduled_job(
                            db, job_id, claim_id=claim_id, lease_version=lease_version,
                            values={"status": "pending", "locked_by": None, "claim_id": None,
                                    "locked_at": None, "lease_expires_at": None},
                        )
                        continue

            deliv_ids: List[str] = []
            if rfq is not None and job_org_id:
                deliv_ids = emit_integration_event_best_effort(
                    db,
                    org_id=job_org_id,
                    event_type=job_event_type,
                    entity_type="rfq",
                    entity_id=rfq.id,
                    rfq=rfq,
                    req_obj=req_obj,
                    extra_data={"scheduled_job_id": job_id, "scheduled_for": scheduled_for_iso,
                                **({"digest": digest, "comparison_cutoff": comparison_cutoff} if digest else {})},
                    event_id=stable_scheduled_event_id(job_id),
                    worker_id=worker_id,
                    raise_on_error=True,
                )
            finished_at = datetime.now(timezone.utc)
            updated = guarded_update_scheduled_job(
                db,
                job_id,
                claim_id=claim_id,
                lease_version=lease_version,
                values={
                    "status": "dispatched",
                    "dispatched_at": finished_at,
                    "delivery_ids_json": json.dumps(deliv_ids),
                    "locked_by": None,
                    "locked_at": None,
                    "lease_expires_at": None,
                    "claim_id": None,
                },
            )
            if updated:
                dispatched.append({
                    "job_id": job_id,
                    "rfq_id": job_rfq_id,
                    "delivery_ids": deliv_ids,
                    "dispatched_at": finished_at.isoformat(),
                })
            # stale worker lost ownership: do not overwrite newer state
        except Exception as exc:
            try:
                db.rollback()
            except Exception:
                pass
            # Ownership-guarded bounded retry: release the lease, record the failure,
            # apply backoff and re-arm as pending, or dead-letter to terminal failed
            # after MAX_SCHEDULED_JOB_ATTEMPTS. A stale worker (lost lease) mutates nothing.
            try:
                release_scheduled_job_after_failure(
                    db,
                    job_id,
                    claim_id=claim_id,
                    lease_version=lease_version,
                    error=exc,
                )
            except Exception:
                try:
                    db.rollback()
                except Exception:
                    pass
            continue
    try:
        recover_delivered_digest_checkpoints(batch_size=100)
    except Exception:
        pass
    return dispatched
