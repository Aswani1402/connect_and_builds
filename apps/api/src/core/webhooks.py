import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from typing import Any, Callable, Dict, List, Optional
from urllib.parse import quote as url_quote

from sqlalchemy.orm import Session
from sqlalchemy.exc import IntegrityError

from apps.api.src.core.security import create_vendor_invite_token, get_jwt_signing_secret
from apps.api.src.core.ssrf import OutboundUrlError, post_webhook_safely, validate_outbound_webhook_url
from packages.db.models import (
    ExternalVendorReference,
    Integration,
    PurchaseOrder,
    PurchaseOrderItem,
    Quote,
    QuoteLineItem,
    RFQ,
    RFQVendorInvitation,
    Requirement,
    Vendor,
    WebhookDelivery,
    WebhookEndpoint,
    WebhookScheduledJob,
)

RETRY_DELAYS_SECONDS = [60, 300, 1800, 7200, 43200] # 1m, 5m, 30m, 2h, 12h
DEFAULT_COMPARISON_WINDOW_MINUTES = 30
MAX_COMPARISON_WINDOW_MINUTES = 1440


def resolve_comparison_window_minutes(intg: Integration, rfq: Optional[RFQ] = None) -> int:
    """Resolve the quotation window: per-RFQ override, else integration default (30), 0 = immediate."""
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
    """Validate an inbound Connect and Builds webhook signature and reject stale replay attempts.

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


def build_rfq_comparison_data(db: Session, rfq: RFQ) -> dict:
    """Build deterministic quote comparison summary for Portal API, Integration API, and Webhooks."""
    quotes = db.query(Quote).filter(Quote.rfq_id == rfq.id).all()
    if not quotes:
        return {
            "rfq_id": rfq.id,
            "rfq_number": rfq.rfq_number,
            "revision": getattr(rfq, "revision", 1) or 1,
            "status": rfq.status,
            "quotes_count": 0,
            "suppliers_quoted": [],
            "comparison_matrix": [],
            "recommendation": None,
        }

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
        for li in lines:
            item_entry = {
                "quote_line_item_id": li.id,
                "requirement_line_item_id": li.requirement_line_item_id,
                "material_name": li.material_name,
                "brand": getattr(li, "brand", None),
                "quantity": int(li.quantity),
                "unit": li.unit,
                "unit_price_paise": int(li.unit_price_paise),
                "unit_price_inr": f"₹{li.unit_price_paise / 100:,.2f}",
                "tax_rate_bps": int(li.tax_rate_bps),
                "tax_rate_percent": li.tax_rate_bps / 100.0,
                "tax_paise": int(li.tax_paise),
                "total_paise": int(li.total_paise),
            }
            line_dict[li.material_name] = item_entry
            line_list.append(item_entry)

        summaries.append({
            "quote_id": q.id,
            "quote_number": q.quote_number,
            "status": q.status,
            "vendor_id": q.vendor_id,
            "external_vendor_ref": ext_refs.get(q.vendor_id),
            "vendor_source": "external" if q.vendor_id in ext_refs else "nanjilbuilds",
            "vendor_name": v.name if v else "Unknown",
            "vendor_town": v.town if v else "",
            "is_verified": bool(v.is_verified) if v else False,
            "subtotal_paise": int(q.subtotal_paise),
            "tax_paise": int(q.tax_paise),
            "delivery_paise": int(q.delivery_paise),
            "total_paise": int(q.total_paise),
            "total_inr": f"₹{q.total_paise / 100:,.2f}",
            "payment_terms": q.payment_terms,
            "delivery_timeline": getattr(q, "delivery_timeline", None),
            "valid_until": q.valid_until.isoformat() if q.valid_until else None,
            "submitted_at": q.created_at.isoformat() if q.created_at else None,
            "line_items": line_dict,
            "items": line_list,
        })

    summaries.sort(key=lambda x: x["total_paise"])
    best = summaries[0]
    return {
        "rfq_id": rfq.id,
        "rfq_number": rfq.rfq_number,
        "revision": getattr(rfq, "revision", 1) or 1,
        "status": rfq.status,
        "quotes_count": len(summaries),
        "suppliers_quoted": [s["vendor_name"] for s in summaries],
        "comparison_matrix": summaries,
        "recommendation": {
            "recommended_quote_id": best["quote_id"],
            "vendor_name": best["vendor_name"],
            "lowest_total_inr": best["total_inr"],
            "reason": "Lowest landed commercial price based on vendor-declared tax rates and local delivery.",
        },
    }


def _build_rfq_created_payload(db: Session, rfq: RFQ, req_obj: Optional[Requirement]) -> dict:
    invs = db.query(RFQVendorInvitation).filter(RFQVendorInvitation.rfq_id == rfq.id).all()
    ext_map = {
        r.shadow_vendor_id: r
        for r in db.query(ExternalVendorReference).filter(ExternalVendorReference.org_id == rfq.org_id).all()
    }
    base_url = _public_base_url()
    quote_links = []
    for inv in invs:
        tok = create_vendor_invite_token(rfq.id, inv.vendor_id)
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
        "quote_links": quote_links,
    }


def _build_quote_received_payload(db: Session, rfq: RFQ, req_obj: Optional[Requirement], quote: Quote) -> dict:
    v = db.query(Vendor).filter(Vendor.id == quote.vendor_id).first()
    ext = db.query(ExternalVendorReference).filter(
        ExternalVendorReference.org_id == rfq.org_id,
        ExternalVendorReference.shadow_vendor_id == quote.vendor_id,
    ).first()
    lines = db.query(QuoteLineItem).filter(QuoteLineItem.quote_id == quote.id).all()
    comp = build_rfq_comparison_data(db, rfq)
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
            "vendor": {
                "vendor_id": quote.vendor_id,
                "vendor_ref": ext.external_vendor_ref if ext else quote.vendor_id,
                "vendor_source": "external" if ext else "nanjilbuilds",
                "name": v.name if v else "Supplier",
            },
            "items": [
                {
                    "requirement_line_item_id": li.requirement_line_item_id,
                    "material": li.material_name,
                    "brand": getattr(li, "brand", None),
                    "requested_quantity": int(li.quantity),
                    "requested_unit": li.unit,
                    "quoted_unit_rate_paise": int(li.unit_price_paise),
                    "quoted_unit_rate": li.unit_price_paise / 100.0,
                    "gst_percent": li.tax_rate_bps / 100.0,
                    "tax_paise": int(li.tax_paise),
                    "line_amount_paise": int(li.tax_basis_paise),
                    "line_amount": li.tax_basis_paise / 100.0,
                    "line_total_paise": int(li.total_paise),
                }
                for li in lines
            ],
            "subtotal_paise": int(quote.subtotal_paise),
            "subtotal": quote.subtotal_paise / 100.0,
            "gst_amount_paise": int(quote.tax_paise),
            "gst_amount": quote.tax_paise / 100.0,
            "delivery_charges_paise": int(quote.delivery_paise),
            "delivery_charges": quote.delivery_paise / 100.0,
            "delivery_timeline": getattr(quote, "delivery_timeline", None),
            "payment_terms": quote.payment_terms,
            "valid_until": quote.valid_until.isoformat() if quote.valid_until else None,
            "total_amount_paise": int(quote.total_paise),
            "total_amount": quote.total_paise / 100.0,
            "currency": "INR",
            "submitted_at": quote.created_at.isoformat() if quote.created_at else datetime.now(timezone.utc).isoformat(),
        },
        "comparison_summary": {
            "quotes_count": comp["quotes_count"],
            "recommendation": comp["recommendation"],
            "ranked_quotes": [
                {
                    "quote_id": item["quote_id"],
                    "quote_number": item["quote_number"],
                    "vendor_name": item["vendor_name"],
                    "external_vendor_ref": item["external_vendor_ref"],
                    "total_paise": item["total_paise"],
                    "delivery_paise": item["delivery_paise"],
                    "delivery_timeline": item["delivery_timeline"],
                }
                for item in comp["comparison_matrix"]
            ],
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
        "vendor": {
            "vendor_id": po.vendor_id,
            "vendor_ref": ext.external_vendor_ref if ext else po.vendor_id,
            "vendor_source": "external" if ext else "nanjilbuilds",
            "name": v.name if v else "Supplier",
        },
        "subtotal_paise": int(po.subtotal_paise),
        "tax_paise": int(po.tax_paise),
        "delivery_paise": int(po.delivery_paise),
        "total_paise": int(po.total_paise),
        "total_inr": f"₹{po.total_paise / 100:,.2f}",
        "delivery_address": po.delivery_address,
        "expected_delivery_date": po.expected_delivery_date.isoformat() if getattr(po, "expected_delivery_date", None) else None,
        "pdf_url": po.pdf_url or f"/api/v1/procurement/purchase-orders/{po.id}/pdf",
        "items": [
            {
                "material_name": it.material_name,
                "quantity": int(it.quantity),
                "unit": it.unit,
                "unit_price_paise": int(it.unit_price_paise),
                "tax_rate_bps": int(it.tax_rate_bps),
                "total_paise": int(it.total_paise),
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
    return delivery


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

                evt_id = f"{event_id}:{ep.id}" if event_id else f"evt_{secrets.token_hex(12)}"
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
                    comp = build_rfq_comparison_data(db, rfq)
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
    return delivery_ids


def schedule_comparison_window_if_configured(
    db: Session, *, org_id: str, rfq: Optional[RFQ], start_now: bool = False
) -> List[dict]:
    """Enqueue the delayed comparison summary webhook (30-minute default, per-RFQ override).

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
            due_at = now + timedelta(minutes=win)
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
                    extra_data={"scheduled_job_id": job_id, "scheduled_for": scheduled_for_iso},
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
        except Exception:
            try:
                db.rollback()
            except Exception:
                pass
            # Failure must not mark job dispatched. Release ownership only if still ours so
            # the job can be reclaimed/retried; stale worker must not mutate recovered state.
            try:
                guarded_update_scheduled_job(
                    db,
                    job_id,
                    claim_id=claim_id,
                    lease_version=lease_version,
                    values={
                        "status": "pending",
                        "dispatched_at": None,
                        "locked_by": None,
                        "locked_at": None,
                        "lease_expires_at": None,
                        "claim_id": None,
                    },
                )
            except Exception:
                try:
                    db.rollback()
                except Exception:
                    pass
            continue
    return dispatched
