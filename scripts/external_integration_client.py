#!/usr/bin/env python3
"""Independent NanjilBuilds external integration client.

Uses only API URL + API key. Read-only by default.
Demo writes (requirement creation) require --demo-write.
Never prints secrets or vendor response tokens.
"""
from __future__ import annotations

import argparse
import datetime as dt
import getpass
import json
import os
import sys
import urllib.error
import urllib.parse
import urllib.request
from typing import Any


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None  # never follow redirects (prevents API key forwarding)


def _is_loopback(url: str) -> bool:
    try:
        host = (urllib.parse.urlparse(url).hostname or "").lower()
    except Exception:
        return False
    return host in {"127.0.0.1", "localhost", "::1"}


def _validate_url(url: str) -> None:
    p = urllib.parse.urlparse(url)
    if p.scheme == "https":
        return
    if p.scheme == "http" and _is_loopback(url):
        return
    raise SystemExit("FAIL: API URL must use HTTPS (HTTP allowed only for loopback tests)")


def _req(method: str, url: str, key: str | None = None, body: Any = None, accept: str = "application/json"):
    _validate_url(url)
    data = None
    headers = {"Accept": accept}
    if key:
        headers["Authorization"] = f"Bearer {key}"
    if body is not None:
        data = json.dumps(body).encode("utf-8")
        headers["Content-Type"] = "application/json"
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    opener = urllib.request.build_opener(_NoRedirect)
    try:
        resp = opener.open(r, timeout=30)
        raw = resp.read()
        return resp.status, (resp.headers.get("content-type") or ""), raw
    except urllib.error.HTTPError as e:
        # Redirects are surfaced as HTTPError by NoRedirect handler in some cases; treat as failure.
        if 300 <= int(getattr(e, "code", 0)) < 400:
            raise SystemExit(f"FAIL: redirect blocked for {url} (will not forward credentials)")
        return e.code, (e.headers.get("content-type") or ""), e.read()


def j(method: str, url: str, key: str | None = None, body: Any = None):
    st, ct, raw = _req(method, url, key, body)
    payload = None
    if raw:
        try:
            payload = json.loads(raw.decode("utf-8"))
        except Exception:
            payload = {"_raw_text": raw[:500].decode("utf-8", "ignore")}
    return st, payload, ct


def need(cond: bool, msg: str):
    if not cond:
        raise SystemExit(f"FAIL: {msg}")


def is_iso_date(value: Any) -> bool:
    return isinstance(value, str) and len(value) >= 10 and value[4] == "-" and value[7] == "-"


def main() -> int:
    ap = argparse.ArgumentParser(description="Independent NanjilBuilds integration client (API URL + API key only)")
    ap.add_argument("--base-url", required=True, help="Base URL, e.g. http://127.0.0.1:8010")
    ap.add_argument("--api-key", help="API key (prefer --api-key-env or secure prompt)")
    ap.add_argument("--api-key-env", default="NANJIL_API_KEY", help="Env var name for API key (default: NANJIL_API_KEY)")
    ap.add_argument("--demo-write", action="store_true", help="Explicitly allow write demo (creates requirement/RFQ). Default is read-only.")
    ap.add_argument("--vendor-token-file", help="Path to file containing vendor response token (never printed). Optional.")
    ap.add_argument("--rfq-ref", help="RFQ id/number to inspect (read-only)")
    ap.add_argument("--po-ref", help="PO id/number to inspect/download (read-only)")
    ap.add_argument("--out-pdf", default="purchase-order.pdf", help="Where to save downloaded PO PDF")
    args = ap.parse_args()

    base = args.base_url.rstrip("/")
    key = args.api_key or os.environ.get(args.api_key_env)
    if not key:
        key = getpass.getpass("Integration API key: ")
    need(bool(key and key.strip()), "API key is required")
    key = key.strip()

    summary: dict[str, Any] = {"base_url": base, "mode": "demo-write" if args.demo_write else "read-only"}

    # 1) invalid key rejection
    st, payload, _ = j("GET", base + "/api/v1/integrations/purchase-orders", key="nb_live_invalid_key_000000")
    summary["invalid_key_status"] = st
    need(st in (401, 403), f"invalid key must be rejected (got {st})")

    # 2) authorized list purchase orders
    st, payload, _ = j("GET", base + "/api/v1/integrations/purchase-orders", key=key)
    summary["po_list_status"] = st
    need(st == 200, f"PO list failed ({st})")
    need(isinstance(payload, dict) and isinstance(payload.get("purchase_orders"), list), "PO list schema invalid: expected {purchase_orders: []}")
    po_list = payload["purchase_orders"]
    summary["po_list_count"] = len(po_list)
    for po in po_list[:5]:
        for field in ("po_id", "po_number", "status", "total_paise"):
            need(field in po, f"PO list item missing {field}")
        need(isinstance(po["total_paise"], int), "PO total_paise must be int (paise)")

    # 3) optional demo write: create requirement/RFQ
    req_ref = None
    rfq_ref = args.rfq_ref
    if args.demo_write:
        today = dt.date.today()
        req_body = {
            "builder_reference": f"EXT-DEMO-{today.strftime('%Y%m%d')}",
            "title": "Demo foundation materials",
            "delivery_location": "Nagercoil",
            "required_by": (today + dt.timedelta(days=10)).isoformat(),
            "collection_deadline": (dt.datetime.now(dt.timezone.utc) + dt.timedelta(days=2)).replace(microsecond=0).isoformat(),
            "comparison_window_minutes": 60,
            "items": [
                {"material": "OPC 53 Grade Cement", "quantity": 100, "unit": "bags"},
                {"material": "TMT Steel 12mm", "quantity": 2, "unit": "tonne"},
            ],
        }
        idem = f"idem-{req_body['builder_reference']}"
        headers_extra = None
        # send idempotency header via direct request
        data = json.dumps(req_body).encode('utf-8')
        r = urllib.request.Request(base + '/api/v1/integrations/requirements', data=data, method='POST',
            headers={'Accept':'application/json','Content-Type':'application/json','Authorization':f'Bearer {key}','Idempotency-Key':idem})
        try:
            resp = urllib.request.urlopen(r, timeout=30)
            st, payload = resp.status, json.loads(resp.read().decode('utf-8'))
        except urllib.error.HTTPError as e:
            st = e.code
            try: payload = json.loads(e.read().decode('utf-8'))
            except Exception: payload = None
        summary["requirement_create_status"] = st
        need(st in (200, 201), f"requirement creation failed ({st})")
        need(isinstance(payload, dict), "requirement create response must be object")
        req_ref = payload.get("requirement_id") or payload.get("id")
        rfq_ref = rfq_ref or payload.get("rfq_id")
        need(isinstance(req_ref, str) and req_ref, "requirement_id missing")
        summary["requirement_id"] = req_ref
        summary["rfq_id"] = rfq_ref

        # 4) fetch requirement
        st, payload, _ = j("GET", base + f"/api/v1/integrations/requirements/{urllib.parse.quote(req_ref)}", key=key)
        summary["requirement_fetch_status"] = st
        need(st == 200 and isinstance(payload, dict), "requirement fetch failed/schema invalid")
        for field in ("status",):
            need(field in payload, f"requirement missing {field}")
        need(('requirement_id' in payload) or ('id' in payload) or ('nanjil_requirement_id' in payload), 'requirement missing id field')
    else:
        summary["requirement_create_status"] = "SKIPPED_READ_ONLY"

    # 5) fetch rfq/quotes if known
    if rfq_ref:
        st, payload, _ = j("GET", base + f"/api/v1/integrations/rfqs/{urllib.parse.quote(rfq_ref)}", key=key)
        summary["rfq_fetch_status"] = st
        need(st == 200 and isinstance(payload, dict), "RFQ fetch failed/schema invalid")
        for field in ("status",):
            need(field in payload, f"RFQ missing {field}")
        need(('rfq_id' in payload) or ('id' in payload) or ('nanjil_rfq_id' in payload), 'RFQ missing id field')
        st, payload, _ = j("GET", base + f"/api/v1/integrations/rfqs/{urllib.parse.quote(rfq_ref)}/quotes", key=key)
        summary["quotes_status"] = st
        need(st == 200 and isinstance(payload, dict), "quotes fetch failed/schema invalid")
        quotes = payload.get("quotes") if isinstance(payload, dict) else None
        if quotes is None and isinstance(payload, dict):
            # tolerate alternate shapes
            quotes = payload.get("items") or []
        need(isinstance(quotes, list), "quotes must be a list")
        summary["quotes_count"] = len(quotes)
    else:
        summary["rfq_fetch_status"] = "SKIPPED_NO_RFQ"
        summary["quotes_status"] = "SKIPPED_NO_RFQ"

    # 6) optional public vendor form fetch (read-only, token supplied via file)
    if args.vendor_token_file and rfq_ref:
        token = open(args.vendor_token_file, "r", encoding="utf-8").read().strip()
        need(bool(token), "vendor token file was empty")
        st, _ct, raw = _req("GET", base + f"/api/v1/procurement/public-form/{urllib.parse.quote(rfq_ref)}?t={urllib.parse.quote(token)}")
        summary["public_form_status"] = st
        need(st == 200, f"public vendor form fetch failed ({st})")
        # token intentionally not printed

    # 7) PO detail + PDF
    po_ref = args.po_ref
    if not po_ref and po_list:
        po_ref = po_list[0].get("po_id") or po_list[0].get("id")
    if po_ref:
        st, payload, _ = j("GET", base + f"/api/v1/integrations/purchase-orders/{urllib.parse.quote(str(po_ref))}", key=key)
        summary["po_detail_status"] = st
        need(st == 200 and isinstance(payload, dict), "PO detail failed/schema invalid")
        for field in ("po_id", "po_number", "status", "total_paise", "items", "pdf_url"):
            need(field in payload, f"PO detail missing {field}")
        need(isinstance(payload["items"], list), "PO items must be list")
        pdf_url = str(payload.get("pdf_url") or "")
        need(pdf_url.startswith("/api/v1/integrations/purchase-orders/"), "PO detail pdf_url must use integration endpoint")
        summary["po_pdf_url"] = pdf_url
        st, ct, raw = _req("GET", base + pdf_url, key=key, accept="application/pdf")
        summary["po_pdf_status"] = st
        summary["po_pdf_content_type"] = ct
        summary["po_pdf_bytes"] = len(raw)
        need(st == 200, f"PO PDF download failed ({st})")
        need(raw[:4] == b"%PDF", "PO PDF content is not a PDF")
        with open(args.out_pdf, "wb") as f:
            f.write(raw)
        summary["po_pdf_saved_to"] = args.out_pdf
        # invalid key must not download
        st, _ct, _raw = _req("GET", base + pdf_url, key="nb_live_invalid_key_000000", accept="application/pdf")
        summary["po_pdf_invalid_key_status"] = st
        need(st in (401, 403), f"invalid key PDF download must be rejected (got {st})")
    else:
        summary["po_detail_status"] = "SKIPPED_NO_PO"
        summary["po_pdf_status"] = "SKIPPED_NO_PO"

    print(json.dumps(summary, indent=2))
    return 0


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except SystemExit:
        raise
    except Exception as e:
        print(f"FAIL: {e}", file=sys.stderr)
        raise SystemExit(2)
