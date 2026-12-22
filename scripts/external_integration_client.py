import os, sys, json, urllib.request, urllib.error, urllib.parse, argparse

def _req(method, url, key=None, body=None, accept='application/json'):
    data = None
    headers = {'Accept': accept}
    if key:
        headers['Authorization'] = f'Bearer {key}'
    if body is not None:
        data = json.dumps(body).encode('utf-8')
        headers['Content-Type'] = 'application/json'
    r = urllib.request.Request(url, data=data, headers=headers, method=method)
    try:
        resp = urllib.request.urlopen(r, timeout=30)
        raw = resp.read()
        ct = resp.headers.get('content-type','')
        return resp.status, ct, raw
    except urllib.error.HTTPError as e:
        raw = e.read()
        return e.code, e.headers.get('content-type',''), raw

def j(method, url, key=None, body=None):
    st, ct, raw = _req(method, url, key, body)
    try:
        payload = json.loads(raw.decode('utf-8')) if raw else None
    except Exception:
        payload = {'_raw': raw[:200].decode('utf-8', 'ignore')}
    return st, payload

def main():
    ap = argparse.ArgumentParser(description='Independent NanjilBuilds external integration client (API URL + API key only).')
    ap.add_argument('--base-url', required=True)
    ap.add_argument('--api-key', required=True)
    ap.add_argument('--vendor-token', help='Optional public vendor response token to submit a test quotation')
    ap.add_argument('--rfq-id', help='Optional RFQ id for quote/public-link checks')
    args = ap.parse_args()
    base = args.base_url.rstrip('/')
    key = args.api_key
    out = {}

    # invalid key check
    st, payload = j('GET', base + '/api/v1/integrations/purchase-orders', key='nb_live_invalid_key')
    out['invalid_key_status'] = st

    # requirement creation (idempotent)
    req_body = {
        'external_ref': 'EXT-DEMO-001',
        'idempotency_key': 'idem-demo-001',
        'project': {'external_ref': 'PRJ-DEMO-001', 'name': 'Demo Project'},
        'title': 'Demo foundation materials',
        'delivery_location': 'Nagercoil',
        'priority': 'HIGH',
        'required_by': '2026-12-30',
        'collection_deadline': '2026-12-29T10:00:00Z',
        'comparison_window_minutes': 60,
        'lines': [
            {'external_ref':'L1','name':'OPC 53 Grade Cement','category':'Materials','quantity':100,'unit':'bags'},
            {'external_ref':'L2','name':'TMT Steel 12mm','category':'Materials','quantity':2,'unit':'tonne'}
        ],
        'vendors': []
    }
    st, payload = j('POST', base + '/api/v1/integrations/requirements', key, req_body)
    out['requirement_create_status'] = st
    out['requirement_create'] = payload
    req_id = (payload or {}).get('requirement_id') or (payload or {}).get('id')
    rfq_id = (payload or {}).get('rfq_id')
    out['requirement_id'] = req_id
    out['rfq_id'] = rfq_id

    # requirement fetch
    if req_id:
        st, payload = j('GET', base + f'/api/v1/integrations/requirements/{req_id}', key)
        out['requirement_fetch_status'] = st
        out['requirement_fetch'] = payload
    rfq_id = rfq_id or args.rfq_id
    # rfq fetch
    if rfq_id:
        st, payload = j('GET', base + f'/api/v1/integrations/rfqs/{rfq_id}', key)
        out['rfq_fetch_status'] = st
        out['rfq_fetch'] = payload
        st, payload = j('GET', base + f'/api/v1/integrations/rfqs/{rfq_id}/quotes', key)
        out['quotes_status'] = st
        out['quotes_count'] = len((payload or {}).get('quotes', [])) if isinstance(payload, dict) else None
        out['quotes'] = payload

    # public vendor response link (no auth) - fetch form
    if rfq_id and args.vendor_token:
        st, ct, raw = _req('GET', base + f'/api/v1/procurement/public-form/{rfq_id}?t={urllib.parse.quote(args.vendor_token)}')
        out['public_form_status'] = st
        try:
            out['public_form'] = json.loads(raw.decode('utf-8'))
        except Exception:
            out['public_form_raw'] = raw[:300].decode('utf-8','ignore')

    # purchase orders
    st, payload = j('GET', base + '/api/v1/integrations/purchase-orders', key)
    out['po_list_status'] = st
    out['po_list_count'] = len(payload) if isinstance(payload, list) else (len((payload or {}).get('items',[])) if isinstance(payload, dict) else None)
    out['po_list'] = payload
    po_id = None
    if isinstance(payload, list) and payload:
        po_id = payload[0].get('id')
    elif isinstance(payload, dict):
        items = payload.get('items') or payload.get('purchase_orders') or []
        if items: po_id = items[0].get('id')
    if po_id:
        st, payload = j('GET', base + f'/api/v1/integrations/purchase-orders/{po_id}', key)
        out['po_detail_status'] = st
        out['po_detail'] = payload
        # authorized PDF download (same key)
        st, ct, raw = _req('GET', base + f'/api/v1/integrations/purchase-orders/{po_id}/pdf', key, accept='application/pdf')
        out['po_pdf_status'] = st
        out['po_pdf_content_type'] = ct
        out['po_pdf_bytes'] = len(raw)
        out['po_pdf_is_pdf'] = raw[:4] == b'%PDF'
        # invalid key PDF
        st, ct, raw = _req('GET', base + f'/api/v1/integrations/purchase-orders/{po_id}/pdf', 'nb_live_invalid', accept='application/pdf')
        out['po_pdf_invalid_key_status'] = st

    print(json.dumps(out, indent=2, default=str))

if __name__ == '__main__':
    main()
