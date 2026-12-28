# CONNECT AND BUILD external procurement API

These contracts apply to the Next.js handlers under `/api/v1/integrations`. Create a named key in Builder → Integrations and keep the one-time value in the calling server's secret store. Send `Authorization: Bearer <key>` over HTTPS and `Content-Type: application/json`. Never log the header or signed links. A key is scoped to the builder organisation. The current guard allows 120 requests per key in a rolling minute per server process. A distributed limit requires shared infrastructure.

## Create a purchase list

Send `POST /requirements` with an `Idempotency-Key` of 1–128 characters. Use one key per operation and retry the exact payload with that key. A replay returns 200 with the original references and `duplicate: true`. Different content with the same key, a repeated builder reference under a new key, and an unavailable project code return 409.

```json
{
  "builder_reference": "EXAMPLE-1234",
  "delivery_location": "Fixture site",
  "required_by": "2030-04-01",
  "items": [
    {"material_id": "mat_000113", "quantity": 2, "unit": "bag", "brand": "Open", "specifications": "Dry storage"},
    {"material": "Custom jig", "quantity": 1, "unit": "set"}
  ],
  "external_vendors": [{"vendor_ref": "local-1", "vendor_name": "Fixture Supplier"}]
}
```

Optional `project` accepts code and name. Omit it for the organisation's direct project. Use positive whole quantities. A unique name or alias can match a material. Custom and ambiguous names remain unlinked. Supply compatible verified `brand_id`, `product_id`, `product_variant_id` and `orderable_variant_id` for a specific product. Registered supplier IDs go in `nanjil_vendor_ids`.

A successful 200 response includes these fields, shown with illustrative identifiers.

```json
{"status":"rfq_created","requirement_id":"req_example","rfq_id":"rfq_example","revision":1,"invited_vendors_count":1}
```

## Follow the order

| Request | Result |
| --- | --- |
| GET /requirements/{ref} | Use the requirement ID, code or builder reference to retrieve status, RFQ history and current items |
| GET /rfqs/{ref} | Use the RFQ ID or number for collection timestamps, revision, items, confidential vendor links and purchase_orders with po_id, po_number, status and quote_id |
| POST /rfqs/{ref}/revise | Send e.g. `{"title":"Revised fixture order"}` to reuse the lines, or send replacement items. Follow the new rfq_id. Check history after a timeout before another revision |
| GET /rfqs/{ref}/quotes | Read comparison_matrix, totals in paise, revisions_by_vendor and can_award |
| POST /rfqs/{ref}/selection | Only on an authorised decision, send `{"quotation_reference":"quote_example"}` and a distinct Idempotency-Key. Read po_id, po_number, po_status and requires_manual_approval. Check purchase_orders before retrying an uncertain outcome |

A selected order may still require approval. Handle invalid state (400 or 409), bad or revoked key (401), disabled integration (403), unknown or out-of-scope record (404), validation (422), rate limit (429) and transient failures (5xx). Use backoff and reconcile writes before resending.

## Receive events

The authorised builder can save AMAL's custom signing secret in Builder → Integrations → Builder Webhook URL. Alternatively, Connect and Build generates a secret. The optional management field is `signing_secret` on `PUT /api/v1/integrations/webhook` (builder session, not the external API key). A custom value must be 16–512 UTF-8 bytes without control characters; exact bytes are preserved, encrypted at rest, and the response does not echo the secret. Omit the field to retain the existing secret, or request automatic rotation separately. A supplied custom secret and `rotate_secret: true` are mutually exclusive.

Save the signing secret separately. Verify `X-ConnectAndBuilds-Signature` as `sha256=` followed by the hex HMAC-SHA256 of the ASCII `X-ConnectAndBuilds-Timestamp`, a period and the exact raw body, using the UTF-8 secret and a constant-time comparison. Reject timestamps outside five minutes and deduplicate by `X-ConnectAndBuilds-Event-Id`. Legacy X-Nanjil-* headers remain available and carry identical values. Return 2xx after persisting the event. Use the settings test to check the recorded response.

## Local contract exercise

Run `python docs/architecture/amal_local.py` with a disposable local key at the hidden prompt. It uses loopback port 3415 and the C2.1 fixture. It creates a test requirement, checks replay and conflict, retrieves it, revises it, then checks an invalid selection. The separate `select_fixture` method is for an explicitly approved local fixture after quotation submission. Never use real procurement data.


## Stable AMAL item identity (API v1)

Supply an optional opaque, case-sensitive `external_item_id` of 1–128 characters for every item in a mapped requirement. No surrounding whitespace or control characters; duplicates in the same RFQ revision and partial mapping return 422. Omit on every item for a legacy unmapped request. A replacement revision of a mapped RFQ must supply unique IDs for every replacement item; reuse the same AMAL ID for the same logical line. Omitted/empty items reuse the existing lines. The original line records are immutable; RFQ line IDs change on every RFQ revision and requirement line IDs change for replacement lists.

Create and revision responses return `items` with `external_item_id`, `requirement_line_item_id` and `rfq_line_item_id`. The same mapping appears in requirement/RFQ GET, `requirement_items` and quotation comparison `items` / `line_items_by_requirement_id`, RFQ-created events, and quotation submitted/revised webhook items. No vendor-supplied external ID is trusted: the response resolves the identity from the RFQ's persisted requirement line. Legacy lines return null. IDs are scoped to the authenticated organisation and requirement revision, not globally unique. Replaying a create request with the same idempotency key returns the original RFQ's mapping.

**Tax and discounts:** vendor unit rates are GST-exclusive. `line_amount_paise = quantity × quoted_unit_rate_paise`; `tax_paise = floor(line_amount_paise × tax_rate_bps / 10000)`; `line_total_paise = line_amount_paise + tax_paise`. Sum line subtotals/taxes then add nonnegative delivery and other charges. All money is whole INR paise, 1800 basis points = 18%. No separate CGST/SGST/IGST split, inclusive rate input or structured discount allocation is currently implemented; the negotiated pre-tax rate may be entered as a net price. Do not subtract another discount or infer one.

See [AMAL item-mapping OpenAPI contract](AMAL_ITEM_MAPPING.openapi.json) and [controlled partner test procedure](AMAL_ITEM_MAPPING_TEST.md).

### Reusable quotation form link

On the deployed Next.js integration API, the successful requirement create, RFQ revision and RFQ detail responses include rfq_share_url (an HTTPS signed form URL, or null if unavailable/closed). The rfq.created webhook includes the same URL generated when the RFQ is created. AMAL should display this link or securely share it with suppliers. Each supplier starts a private quotation; no supplier account is required. Treat the URL as a limited capability: do not log or publicly publish it. The stable short URL is valid while the RFQ accepts submissions. Default 24 hours from creation, or use submission_hours: 48 or a timezone-aware submission_closes_at, limited by the delivery date. The 60-minute comparison checkpoint does not close submission. A later GET returns the available link, and closed RFQs remain visible to their authorized builder. Existing long signed links remain usable subject to their original validity. Existing vendor-specific quote_links still work. A successful webhook delivery is HTTP acceptance, not proof of AMAL processing the content.
