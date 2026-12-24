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
