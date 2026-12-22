# API_DOCUMENTATION.md — REST Endpoints Specification

Base URL: `http://localhost:8000/api/v1`

---

## 1. Authentication (`/auth`)

| Method | Endpoint | Description | Auth Required |
| :--- | :--- | :--- | :--- |
| `POST` | `/auth/login` | Form login returning JWT token, user details, and organization | None |
| `POST` | `/auth/register` | Register new builder or vendor user and organization | None |
| `GET` | `/auth/me` | Fetch authenticated user profile & tenant info | Bearer JWT |

---

## 2. Materials Catalogue (`/catalogue`)

| Method | Endpoint | Description | Auth Required |
| :--- | :--- | :--- | :--- |
| `GET` | `/catalogue/categories` | List all 10 canonical categories with counts | None |
| `GET` | `/catalogue/categories/{id}/subcategories` | List 184 subcategories for a given category | None |
| `GET` | `/catalogue/materials` | Search and paginate 6,319 materials (`q`, `category_id`, `page`, `limit`) | None |
| `GET` | `/catalogue/materials/{id}` | Detailed specification and unit for a material | None |

---

## 3. Vendor Directory (`/vendors`)

| Method | Endpoint | Description | Auth Required |
| :--- | :--- | :--- | :--- |
| `GET` | `/vendors` | Search 272 vendors by town, products, or category | None |
| `GET` | `/vendors/{id}` | Detailed vendor profile with mapped categories | None |
| `POST` | `/vendors/{id}/claim` | Vendor self-claim with DPDP WhatsApp opt-in consent | None |
| `POST` | `/vendors/{id}/verification` | Submit verification documentation (GST, trade license) | Bearer JWT |

---

## 4. Projects & Procurement Workflow (`/projects`, `/procurement`)

| Method | Endpoint | Description | Auth Required |
| :--- | :--- | :--- | :--- |
| `GET` | `/projects` | List builder projects (Tenant isolated) | Bearer JWT |
| `POST` | `/projects` | Create new construction project (`prj_...`) | Bearer JWT |
| `POST` | `/procurement/requirements` | Submit material requirement indent with line items | Bearer JWT |
| `GET` | `/procurement/requirements` | List requirements for organization projects | Bearer JWT |
| `POST` | `/procurement/rfqs` | Create RFQ & auto-match suppliers by subcategory | Bearer JWT |
| `GET` | `/procurement/rfqs` | List active RFQs with supplier invitation status | Bearer JWT |
| `POST` | `/procurement/quotes` | Submit supplier quotation (integer paise & GST rate) | None (Public/Vendor) |
| `GET` | `/procurement/quotes/compare/{rfq_id}` | Side-by-side comparison matrix with landed cost | Bearer JWT |
| `POST` | `/procurement/quotes/{id}/award` | Award quote and generate PO (Approver role only) | Approver / Admin |
| `GET` | `/procurement/purchase-orders` | List purchase orders with status tracking | Bearer JWT |
| `PATCH`| `/procurement/purchase-orders/{id}/status` | Update PO status (`acknowledged`, `delivered`) | Bearer JWT |

---

## 5. External Integrations & Admin (`/amal`, `/notifications`, `/admin`)

| Method | Endpoint | Description | Auth Required |
| :--- | :--- | :--- | :--- |
| `POST` | `/amal/webhook/indent` | Idempotent Amal ERP indent intake webhook | Header Signature |
| `GET` | `/amal/status/{external_id}`| Sync procurement status back to Amal ERP | None |
| `POST` | `/notifications/dispatch` | Queue WhatsApp/SMS notification (checks opt-in) | Buyer / Admin |
| `POST` | `/notifications/whatsapp/webhook` | Handle delivery receipts and STOP opt-out events | None |
| `GET` | `/admin/overview` | Platform launch statistics & record counts | Admin Role |
| `GET` | `/admin/verifications` | Vendor claim verification review queue | Admin Role |
| `POST` | `/admin/verifications/{id}/review` | Approve or reject vendor verification | Admin Role |
| `GET` | `/admin/audit-logs` | Tamper-evident operational audit trail | Admin Role |

---

## 6. Builder Integration & External Purchase-List API (`/integrations`)

Builder applications authenticate with an API key generated from the builder
portal (`/portal/builder/integrations`). The organization is always resolved
from the authenticated credential — never from a request field. Keys are
stored hash-only; the plaintext key is returned once at creation or rotation.

Header: `Authorization: Bearer nb_test_<key>` (we show `nb_test_` in test/dev;
`nb_live_` is only minted in production).

### Portal management (Bearer JWT, builder roles)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `GET` | `/integrations/config` | Integration, API key metadata, webhook config, recent deliveries (no secrets) |
| `PATCH`| `/integrations/config` | Update display name/provider/enable state/comparison window |
| `POST` | `/integrations/api-keys` | Generate API key (plaintext returned once) |
| `POST` | `/integrations/api-keys/{id}/regenerate` | Rotate key; previous key stops working immediately |
| `POST` | `/integrations/api-keys/{id}/revoke` | Revoke key |
| `PUT`  | `/integrations/webhook` | Configure/update webhook URL and subscribed events (`rotate_secret` to rotate signing secret) |
| `POST` | `/integrations/webhook/test` | Queue a test event |
| `POST` | `/integrations/webhook/deliveries/{id}/retry` | Retry a failed delivery |
| `GET` | `/integrations/rfqs/{ref}/digest-status` | Quotation digest checkpoint status |
| `POST` | `/integrations/rfqs/{ref}/extend-collection` | Extend the quotation collection window |

### Inbound purchase-list API (Bearer API key)

| Method | Endpoint | Description |
| :--- | :--- | :--- |
| `POST` | `/integrations/requirements` | Submit a material purchase list; creates Requirement + RFQ atomically |
| `GET`  | `/integrations/requirements/{ref}` | Fetch by Connect and Builds reference or builder reference |
| `GET`  | `/integrations/rfqs/{ref}` | Fetch RFQ with signed vendor quote links |
| `POST` | `/integrations/rfqs/{ref}/revise` | Create the next RFQ revision |
| `GET`  | `/integrations/rfqs/{ref}/quotes` | Fetch quotations and comparison matrix |
| `POST` | `/integrations/rfqs/{ref}/selection` | Select a quotation and issue the PO |
| `GET`  | `/integrations/purchase-orders` | List Purchase Orders for the organization |
| `GET`  | `/integrations/purchase-orders/{ref}` | Fetch a Purchase Order |
| `POST` | `/integrations/webhooks/dispatch-due` | Dispatch due scheduled jobs (cron/admin) |

Constraints:
- `Idempotency-Key` header is **required**. Replaying the same key with the same
  payload returns the original result; reusing a key with a different payload
  is rejected. Duplicate RFQs are never created.
- Request body is capped at **1 MB** (measured on actual received bytes) and at
  **200 line items** per request.
- Each item requires a material name/code (or service id/code), `quantity > 0`
  and a `unit`. Quantities/units are normalized; catalogue matches are reported
  as `matched`, `unmatched` or `ambiguous` — ambiguous items are flagged and
  never silently resolved.
- `comparison_window_minutes` must be between `0` and `1440`.

Example request:

```http
POST /api/v1/integrations/requirements
Authorization: Bearer nb_test_xxxxxxxxxxxxxxxx
Idempotency-Key: 3c1d9b5e-4e7c-4c0b-9a75-0e8d2c6f1a11
Content-Type: application/json

{
  "builder_reference": "AMAL-INDENT-2026-0042",
  "title": "Kanyakumari site — cement & steel",
  "delivery_location": "Site 4, Nagercoil, Kanyakumari 629001",
  "expected_delivery_date": "2026-12-28",
  "comparison_window_minutes": 30,
  "items": [
    { "material": "OPC 53 Grade Cement", "quantity": 120, "unit": "bag" },
    { "material_code": "STL-TMT-12", "quantity": 2.5, "unit": "tonne" }
  ]
}
```

Example response (`200 OK`):

```json
{
  "requirement_id": "req_01j...",
  "requirement_code": "REQ-NGL-2026-0007",
  "builder_reference": "AMAL-INDENT-2026-0042",
  "rfq_id": "rfq_01j...",
  "rfq_number": "RFQ-NGL-2026-0011",
  "revision": 1,
  "status": "created",
  "items": [
    { "line": 1, "material": "OPC 53 Grade Cement", "match_status": "matched", "material_id": "mat_..." },
    { "line": 2, "material": "STL-TMT-12", "match_status": "unmatched", "material_id": null }
  ]
}
```

Validation errors return `422` with a human-readable `detail` (for example
`Item #1: quantity must be greater than zero.`). Auth failures return `401`;
a disabled integration or wrong organization returns `403`/`404` without
leaking other organizations' data.

### Webhook events

`rfq.created`, `quote.received`, `rfq.comparison_ready`, `rfq.completed`,
`rfq.collection_extended`, `purchase_order.created`,
`purchase_order.status_updated`.

Webhook payloads are signed with `X-ConnectAndBuilds-Signature: sha256=<hmac>` (the legacy `X-Nanjil-Signature` alias is also sent) over
`"{timestamp}.{raw_body}"`. Destinations must be public HTTPS URLs; private
networks, loopback, link-local addresses and redirects to prohibited
destinations are rejected (SSRF protection).

