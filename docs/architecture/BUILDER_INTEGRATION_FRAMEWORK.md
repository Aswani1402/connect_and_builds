> Historical design. The [current external API contract](AMAL_API.md) supersedes the proposed endpoints and status codes below.

# NanjilBuilds — Builder Integration Framework Specification

**Document Status:** Proposed Architecture & Product Specification (Not Yet Implemented)  
**Source Blueprint:** `NanjilBuilds – Builder API & Webhook Integration`  
**Scope:** Canonical architecture for connecting external builder ERP/procurement applications (starting with **Amal** for Pratap Constructors) to the NanjilBuilds procurement workflow without duplicating core domain pipelines.

> [!IMPORTANT]
> Nothing described as **Proposed** in this specification is implemented in production code, APIs, UI, or database migrations yet. Existing Amal endpoints (`/api/v1/amal/webhook/indent`, `/api/v1/amal/status/{external_indent_id}`) and schema tables (`integration_credentials`, `amal_sync_logs`, `notification_logs`, `audit_logs`, `rfq_vendor_invitations`, `quotes`, `purchase_orders`) are documented explicitly in [Section I](#i-proposed-data-model-and-existing-schema-compatibility) so future phases extend rather than duplicate them.

---

## A. Product Concept

NanjilBuilds provides a multi-tenant web platform with builder and vendor portals. Through the **Builder Integration Framework**, a registered builder organisation can sign up on NanjilBuilds, obtain API credentials, configure an outbound webhook endpoint, and connect its own external procurement or ERP software.

- **First Planned Integration:** **Amal** (the construction management app used by Pratap Constructors), enabling Pratap Constructors to submit material indents from Amal, distribute RFQ links to their own WhatsApp vendor base and/or NanjilBuilds directory vendors, and receive vendor quotations back inside Amal automatically without double entry.
- **Generic Multi-Tenant Design:** All API authentication, credential hashing, webhook signing, idempotency tracking, vendor distribution, and audit logging must be designed generically for **any** builder organisation (`org_id`) and any external application (`integration_name` / integration instance). Amal-specific field names, tenant IDs, or hardcoded business rules must **never** be baked into core integration logic; legacy Amal paths are treated as the initial adapter/baseline to migrate onto this generic framework.

```
[Builder Portal UI] ──(1. Configure API Key + Webhook URL + Secret)──▶ [NanjilBuilds Integration Config]
[External App e.g. Amal] ──(2. POST /integrations/requirements + Idempotency-Key)──▶ [NanjilBuilds Requirement + RFQ Engine]
[NanjilBuilds] ──(3. Webhook rfq.created + signed vendor links)──▶ [External App Webhook Receiver]
[External App] ──(4. Forwards links via its own channel e.g. WhatsApp)──▶ [Builder's External Vendors]
[NanjilBuilds] ──(5. Optional invited marketplace links)──▶ [NanjilBuilds Directory Vendors]
[Vendors] ──(6. Open signed link, lock qty/unit, submit rates)──▶ [NanjilBuilds Quotation DB (server-validated)]
[NanjilBuilds] ──(7. Signed webhook quote.received / rfq.completed + retries)──▶ [External App Comparison Page]
```

---

## B. Inbound Builder API *(Proposed — Not Implemented)*

A registered and authenticated builder organisation (`buyer` / `approver` / `admin` within `org_type = "builder"`) can manage external app connections and expose machine-to-machine endpoints:

### Credential & App Management Capabilities *(Proposed)*
- Configure an external integration profile (`name`, enabled state, allowed events).
- Generate a cryptographically random API key scoped strictly to the builder's organisation (`org_id`).
- View/copy the plaintext API key **once** upon creation (only a salted/cryptographic hash and prefix are stored).
- View key creation timestamp (`created_at`) and usage timestamp (`last_used_at`).
- Instantly revoke and/or regenerate API keys.

### Proposed Inbound API Contracts *(Not Implemented)*

| Method & Path | Purpose | Status |
| :--- | :--- | :--- |
| `POST /api/v1/integrations/requirements` | Submit a purchase request / material indent | **Proposed (Not Implemented)** |
| `GET /api/v1/integrations/requirements/{id}` | Retrieve requirement & linked RFQ status | **Proposed (Not Implemented)** |
| `GET /api/v1/integrations/rfqs/{id}` | Retrieve RFQ details and invitation summary | **Proposed (Not Implemented)** |
| `GET /api/v1/integrations/rfqs/{id}/quotes` | Retrieve all validated quotations & comparison summary | **Proposed (Not Implemented)** |

**Authentication & Error Semantics *(Proposed)*:**
- **Authentication:** `Authorization: Bearer <API_KEY>` over mandatory HTTPS (supporting migration/coexistence with the existing `X-Amal-Key-Id` / `X-Amal-Timestamp` / `X-Amal-Signature` HMAC intake header scheme on legacy `/api/v1/amal/webhook/indent`).
- `401` / `403`: Missing, invalid, revoked, or wrong-organisation API key / cross-tenant resource access.
- `409` (or idempotent replay contract — see Business Rules / Section C): Duplicate `Idempotency-Key` / `builder_reference` detected; returns reference to the existing requirement without creating duplicates. *(Note: the source blueprint table lists `409: Duplicate idempotency key; returns the existing requirement`, whereas legacy `/amal/webhook/indent` currently returns `200 { "status": "already_processed", ... }`; payload/status reconciliation must be finalized cleanly during Phase 4).*
- `422`: Validation failure (e.g., missing required unit, `quantity <= 0`, missing delivery details, empty line items).
- `429`: Per-integration rate limit exceeded.

---

## C. Requirement Ingestion *(Proposed)*

Inbound requirements represent **Purchase Requests / Material Indents**, never issued Purchase Orders.

### Supported Inbound Payload Fields
- **Builder reference / external reference ID:** e.g., `builder_reference` / `external_indent_id` (unique per integration).
- **Project information:** Project code/ID or name (`project`).
- **Delivery location:** `delivery_location` / site address.
- **Required date:** `required_by` / delivery date.
- **Line items:** Material names (`material`), quantities (`quantity > 0`), units (`unit`), optional specifications (`specifications` / `spec_notes`), and optional category/material hints.

### Validation, Storage & Idempotency Rules
1. Authenticate API key $\rightarrow$ resolve authoritative `org_id` and `integration_id` (never trust caller-supplied `org_id`).
2. Enforce `Idempotency-Key` header (and/or composite `(org_id/integration_id, external_ref)` uniqueness) so re-sending the exact request never creates duplicate requirements or duplicate RFQs.
3. Validate items server-side (non-empty list, positive quantities, required units and delivery location).
4. Persist as a canonical `Requirement` + `RequirementLineItem` records preserving requested quantities, units, and external reference ID (`external_id`), with a permanent NanjilBuilds requirement code (`REQ-YYYYMMDD-NNN`).
5. **Automatic RFQ Creation:** Create the linked canonical `RFQ` (`RFQ-NGL-YYYY-NNNN`) and `RFQLineItem` / `ActiveRFQLineItemClaim` records atomically (building on the Task 10B-R concurrency fixes).
6. **Reconciliation with Existing Amal Intake:** `apps/api/src/modules/amal.py` (`POST /api/v1/amal/webhook/indent`) and Next.js `amalIndent` (`route.ts`) currently ingest Amal indents into `requirements` with `source="amal"` without auto-creating an RFQ and log only to `amal_sync_logs`. The generic `/api/v1/integrations/requirements` endpoint must unify both FastAPI and Next.js behavior rather than creating divergent schemas.

---

## D. RFQ Creation and Vendor Distribution

### Supported Distribution Models *(Confirmed Business Rule)*
The builder explicitly controls which vendor groups receive a created RFQ:
1. **Model A — NanjilBuilds Vendors:** Select matched/verified or preferred suppliers from the NanjilBuilds directory (`vendors`, matched via `VendorCategoryMapping`, `VendorAlias`, or `products_summary`).
2. **Model B — Builder's External Vendors:** Builder supplies or references its own external vendor list (e.g., Amal vendor references `AMAL-VND-12`). NanjilBuilds generates individual signed quote links for those vendor identities and sends them back to the builder's application via the `rfq.created` webhook so the builder app can forward them through its own channels (e.g., WhatsApp).
3. **Model C — Both:** Both NanjilBuilds directory vendors and the builder's external vendors receive individual invitations for the **same** RFQ, and all submitted quotations land in the same NanjilBuilds RFQ comparison view.

### Strict Security & Distribution Boundaries
- **Individual Identity-Bound Invitations Mandatory:** Every invited vendor—internal or external—must have an individual `RFQVendorInvitation` record and a unique **identity-bound signed link** (`/quote/{rfq_id}?t=<signed_token>`). Generic/shared RFQ URLs are strictly prohibited so no vendor can submit quotes under another vendor's identity.
- **Preserve Task 4 / Task 9 Invitation Security:** External vendor invitations must integrate cleanly into the existing HMAC-SHA256 signed-token verification (`verify_vendor_invite_token` / `verifyVendorInviteToken` + active `rfq_vendor_invitations` row + `declined` check) and RFQ confidentiality rules (vendors see only their own invitation/quotes, never competitors').
- **No Automated WhatsApp/SMS Sending:** NanjilBuilds **must not** automatically send WhatsApp or SMS messages to external or internal vendors in this framework. Amal (or the external builder app) forwards its own vendors' signed links through its own communication channels. (Existing `apps/api/src/modules/notifications.py` mock consent log remains separate.)
- **Post-RFQ Edits:** **Recommended (to confirm):** Any edits after RFQ creation should produce a new RFQ revision rather than mutating an in-flight RFQ silently.

### Canonical Status Flow
```text
received ──▶ rfq_created ──▶ sent ──▶ quoting ──▶ closed ──▶ awarded (by builder only) ──▶ PO
```
*(Existing `RFQ.status` uses `open | closed | awarded | cancelled | expired` and `Requirement.status` uses `draft | submitted | rfq_created | quoted | awarded | closed`; mapping/additive status states must preserve backward compatibility with open RFQ guards.)*

---

## E. Vendor Quotation Experience

When a vendor (internal or external guest) opens their signed link (`/quote/[id]?t=...`), no full NanjilBuilds account login is required because the HMAC-SHA256 signed token authenticates `(rfq_id, vendor_id)` against the active invitation record.

### Field Mutability Matrix

| Field Group | Vendor Permissions | Enforcement |
| :--- | :--- | :--- |
| **Material, quantity, unit, specifications, delivery location** | **Read-only** | Enforced **on the server** (Next.js & FastAPI), not only in browser UI; submitted line quantities/units/materials are overridden/validated from canonical `requirement_line_items` / `rfq_line_items`. |
| **Unit rate, GST %, brand, delivery charges, delivery time, payment terms, validity, remarks** | **Editable** | Validated server-side (integer paise math, valid `tax_rate_bps`, non-negative delivery, at least one priced line item). |

> [!NOTE]
> **Schema Gap Identified for Section E:** Current `quotes` and `quote_line_items` tables store `unit_price_paise`, `tax_rate_bps`, `delivery_paise`, `valid_until`, `payment_terms`, and `notes`, while the UI form (`/quote/[id]/page.tsx`) also supports line `remarks` and notes. **Explicit first-class `brand` and `delivery_time` fields are not yet present in `quote_line_items` / `quotes`** and must be added cleanly when implementing Phase 7.

---

## F. Outbound Webhooks *(Proposed — Not Implemented)*

NanjilBuilds pushes lifecycle updates back to the builder application's HTTPS webhook URL:

### Proposed Event Types
- `rfq.created` — Sent once the RFQ and individual signed vendor links (`quote_links` pairing external `vendor_ref` + signed URL) are created.
- `quote.received` — *(Recommended)* Sent immediately each time a vendor submits or revises a validated quotation, enabling real-time comparison updates in the external app.
- `rfq.completed` — *(Recommended)* Sent when the RFQ closes, containing the final quotation comparison summary.

### Payload & Delivery Guarantees
- **Headers & Signing:**
  - `X-Nanjil-Timestamp`: Unix epoch seconds of transmission.
  - `X-Nanjil-Signature`: `sha256=<hex>`, computed as `HMAC_SHA256(webhook_secret, f"{timestamp}." + raw_request_body)`.
- **Event Identification & Deduplication:** Every webhook carries a unique `event_id` (e.g., `evt_...`). Outbound delivery records persist `event_id` to deduplicate scheduling; receivers ignore repeated `event_id`s and reject timestamps older than **5 minutes** (`|now - timestamp| < 300s`).
- **Retry & Exponential Backoff Policy *(Blueprint Specification)*:**
  - Attempt failed deliveries across an exponential schedule at approximately **1 min, 5 min, 30 min, 2 h, 12 h**, then mark the delivery as **failed**.
  - Record every attempt, HTTP response code, response excerpt/error, and next retry timestamp in webhook delivery logs.
  - Provide **manual retry** from Builder Portal Integration Activity/Logs and allow polling via `GET /api/v1/integrations/rfqs/{id}/quotes` as fallback recovery.
- **Transactional Failure Isolation (Critical):** Webhook queuing/delivery is strictly decoupled from quotation persistence. **A failing, unreachable, or timing-out webhook endpoint must NEVER roll back, delete, or lose a stored quotation or RFQ.**

---

## G. Security Architecture *(Required Controls)*

| Control | Requirement |
| :--- | :--- |
| **API Key Generation & Storage** | Cryptographically random keys (e.g., `nb_live_...`), shown **once** at generation. Stored strictly as cryptographic hashes (with short display prefix for identification); never stored or logged in plaintext. |
| **Secret Separation** | Inbound API keys (External App $\rightarrow$ NanjilBuilds) and Outbound Webhook Signing Secrets (`whsec_...`, NanjilBuilds $\rightarrow$ External App) must be distinct secrets. |
| **Encrypted Webhook Secrets** | Outbound webhook signing secrets must be stored encrypted at rest (symmetric envelope encryption via dedicated server key, never plaintext `String` columns). *(Note: Legacy `IntegrationCredential.secret_key` currently stores plaintext HMAC secrets in SQLite/Postgres — must be migrated/upgraded in Phase 2/3!)* |
| **Transport Security** | Mandatory HTTPS for all external API requests and outbound webhook target URLs (reject plaintext `http://` webhook targets in production). |
| **Tenant Isolation** | Every API credential resolves strictly to one `org_id`. Builders can never read or mutate another organisation's requirements, RFQs, invitations, quotes, POs, or webhook logs. |
| **Instant Revocation** | Deactivating or regenerating an API key must take effect immediately across both FastAPI and Next.js. |
| **Rate Limiting & Replay Defense** | Per-key/org rate limiting (`429`); inbound `Idempotency-Key` protection; outbound HMAC-SHA256 signatures + `X-Nanjil-Timestamp` 5-minute window + `event_id` deduplication. |
| **Audit Logging Without Secret Leakage** | Record key creation, rotation, revocation, webhook updates, inbound ingestion, and quote submissions in immutable audit logs. **Never log raw API keys, bearer tokens, HMAC secret keys, webhook signing secrets, or vendor private tokens in application logs, audit `details`, or delivery logs.** |

---

## H. Procurement and Approval Rules

The Builder Integration Framework must preserve all existing NanjilBuilds commercial integrity and approval gates:

1. **Material Indent $\neq$ Purchase Order:** An inbound external requirement is strictly a purchase request / material indent.
2. **RFQ Creation & Vendor Bidding:** NanjilBuilds creates the RFQ and collects server-validated quotations from invited NanjilBuilds and/or external vendors.
3. **Human Comparison & Explicit Approval:** The builder reviews the comparison matrix, and an authorised builder approver (`approver` / `admin` in the owning organisation — never buyers or external automation) explicitly approves the winning quotation.
4. **No Automatic Awarding:** **NanjilBuilds must never automatically award a quotation or issue a Purchase Order** upon quote arrival or RFQ completion.
5. **Single-PO Concurrency Invariants Preserved:** Approval triggers the existing canonical-locked PO issuance (`award_quote_and_create_po` / `awardQuote`), backed by `uq_purchase_orders_quote_id` and `document_counters`.
6. **External POs (Future Optional Rule):** *(Recommended to confirm in Phase 2)* If an integration later notifies NanjilBuilds that a PO was issued externally in the builder's ERP, it may be recorded explicitly as an external settlement only after builder confirmation—not auto-issued by NanjilBuilds.

---

## I. Proposed Data Model and Existing Schema Compatibility

### Existing Schema Inventory (Directly Inspected)

Before proposing any new migrations, the existing codebase already contains the following tables:

1. **`integration_credentials`** ([integrations.py:4-16](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/integrations.py#L4-L16)):
   - Existing columns: `id`, `org_id`, `integration_name` (default `'amal'`), `client_id` (unique), `secret_key` (plaintext HMAC secret currently), `is_active`, `created_at`, `updated_at`.
   - Gap: Stores plaintext `secret_key` (shared HMAC only), lacks hashed Bearer API key fields (`api_key_hash`, `key_prefix`, `last_used_at`, `revoked_at`) and lacks webhook configuration fields.
2. **`amal_sync_logs`** ([integrations.py:18-32](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/integrations.py#L18-L32)):
   - Existing columns: `id`, `org_id`, `external_indent_id`, `status`, `requirement_id`, `request_payload`, `response_payload`, `error_message`, `created_at`, `updated_at`.
   - **Schema Drift Warning:** Next.js `route.ts:3092` inserts `(id, external_indent_id, requirement_id, status, payload, created_at, updated_at)` which references column `payload` instead of `request_payload` and omits `org_id`! Unify this before production use.
   - Gap: Named specifically for `amal`, lacks generic `integration_id`, HTTP `idempotency_key` + request hash, and unique constraint scoped by `(integration_id, idempotency_key)`.
3. **`notification_logs`** ([integrations.py:34-42](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/integrations.py#L34-L42)):
   - Existing columns: `id`, `channel`, `recipient`, `template_name`, `status`, `payload`, `created_at`, `updated_at`.
   - Role: WhatsApp/in-app/email mock notification log — **keep separate** from transactional `webhook_deliveries` so outbound webhook retry state/HTTP status tracking stays strongly typed.
4. **`requirements` & `requirement_line_items`** ([procurement.py:22-55](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/procurement.py#L22-L55)):
   - **Reuse directly!** `requirements` ALREADY has `source` (`'portal' | 'amal'`), `external_id`, `requirement_code`, `org_id`, `project_id`, `delivery_address`, `delivery_date`, and `created_by`.
   - Candidate minimal extension: Nullable `integration_id` FK (and unique composite `(integration_id, external_id)` where non-null) rather than creating a second `integration_requirements` table.
5. **`rfqs`, `rfq_line_items`, `active_rfq_line_item_claims`** ([procurement.py:56-127](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/procurement.py#L56-L127)):
   - **Reuse directly!** Candidate optional `revision` integer column on `rfqs` if post-RFQ edit revisions are adopted later.
6. **`rfq_vendor_invitations`** ([procurement.py:89-105](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/procurement.py#L89-L105)):
   - Existing unique index `ix_rvi_rfq_vendor (rfq_id, vendor_id)` + lifecycle columns (`status`, `first_opened_at`, `first_responded_at`).
   - Gap: Currently `vendor_id` is `NOT NULL` referencing `vendors.id` (marketplace/claimed vendors). External builder vendors (e.g., `AMAL-VND-12` owned by a specific builder org without polluting the public directory) need careful modeling so they cannot appear in public directory listings.
7. **`quotes`, `quote_line_items`, `purchase_orders`, `purchase_order_items`** ([commercial.py](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/commercial.py)):
   - **Reuse directly!** Only additive `brand` (nullable text on `quote_line_items`) and `delivery_timeline` (nullable text on `quotes`) would be needed for full Section E parity.
8. **`audit_logs`** ([auth_org.py:32-43](file:///C:/Users/Aswini_Ayappan/OneDrive/Desktop/najil_builds/NanjilBuilds/packages/db/models/auth_org.py#L32-L43)):
   - **Reuse directly!** `AuditLog` already indexes `org_id`, `user_id`, `action`, `entity_type`, `entity_id`, and JSON `details`. New integration actions (`INTEGRATION_KEY_CREATED`, `INTEGRATION_KEY_REVOKED`, `WEBHOOK_UPDATED`, `EXTERNAL_REQ_INGESTED`, `WEBHOOK_DELIVERY_RETRIED`) fit natively here without needing a separate `integration_audit_events` table unless high-volume partitioning is required later.

### Candidate Entities Assessment *(Proposed — Do Not Create Tables Yet)*

| Candidate Entity | Disposition | Rationale & Compatibility Mapping |
| :--- | :--- | :--- |
| **`integrations`** | **New Table (Proposed)** | Generic integration profile per `org_id`: `id`, `org_id`, `provider` (e.g. `generic`, `amal`), `display_name`, `is_enabled`, timestamps. Replaces ad-hoc grouping in `integration_credentials`. |
| **`integration_api_credentials`** | **Extend / Evolve `integration_credentials`** | Rather than keeping a competing table, evolve `integration_credentials` (or replace cleanly with backfill) to store `integration_id`, `key_prefix`, `api_key_hash` (hashed Bearer token), legacy optional encrypted HMAC secret during transition, `is_active`, `created_by`, `last_used_at`, `revoked_at`. |
| **`webhook_endpoints` (configuration)** | **New Table (Proposed)** | Stores `integration_id`, HTTPS `url`, `signing_secret_encrypted`, `secret_prefix`, subscribed `events` (JSON/array e.g. `["rfq.created","quote.received","rfq.completed"]`), `is_enabled`, `last_verified_at`. Separate from API credentials per Section G. |
| **`webhook_deliveries`** | **New Table (Proposed)** | Outbox & retry log: `id`, `webhook_endpoint_id`, `integration_id`, `org_id`, `event_id` (UNIQUE), `event_type`, `entity_type`, `entity_id`, `payload_json`, `attempt_count`, `status` (`pending|delivered|retrying|failed`), `last_http_status`, `last_error`, `next_retry_at`, `delivered_at`. |
| **`inbound_idempotency_records`** | **New Table or Generalized `amal_sync_logs` (Proposed)** | Scoped by `(integration_id, idempotency_key)` UNIQUE + `external_ref` + `request_hash` + `requirement_id` + HTTP response snapshot (`response_status`, `response_body`). Supersedes/absorbs `amal_sync_logs` cleanly. |
| **`external_vendor_references`** | **New Table (Proposed)** | Maps builder-owned external vendors (`org_id`, `integration_id`, `external_vendor_ref`, `vendor_name`, optional `contact_hint`, optional `linked_vendor_id`) **or** scoped non-directory `vendors` flag (`is_public_directory`), preventing builder-private vendor lists from leaking into public `/vendors` search! |
| **`external_vendor_invitations`** | **Extend `rfq_vendor_invitations` (Preferred)** | Reuse `rfq_vendor_invitations` as the single invitation authority (avoiding split quote-auth bugs): add nullable `vendor_source` (`nanjil | external`), `external_vendor_ref_id` FK, optional `token_jti` / `token_hash` & `expires_at` alongside `vendor_id` so every invitation uses one unified signed-token & `locked_inv` concurrency check. *(Wait: review carefully in Phase 2 whether external vendors create scoped `Vendor(is_public=False)` rows vs nullable `vendor_id` with CHECK constraint so `quotes.vendor_id` FK stays valid.)* |
| **`integration_audit_events`** | **Reuse `audit_logs` (Preferred)** | Reuse existing `audit_logs` (`AuditLog`) with dedicated `INTEGRATION_*` / `WEBHOOK_*` action names to avoid fragmented audit trails. |

---

## J. Builder Portal Experience *(Proposed UI — Not Implemented)*

**Target Route (Proposed):** `Builder Portal → Settings → Integrations → API & Webhooks`

### Planned UI Panels (4 Sections)
1. **API Credentials Panel:**
   - Generate new API key, display full key **once** in a copy-protected modal with warning that it cannot be viewed again.
   - Display key prefix (`nb_live_...`), created timestamp, last-used timestamp, active status, and **Revoke / Regenerate** controls.
2. **NanjilBuilds Endpoint Documentation Panel:**
   - Display builder-specific API Base URL (`https://api.nanjilbuilds.in` / deployment origin), proposed endpoints (`POST /api/v1/integrations/requirements`, `GET /api/v1/integrations/requirements/{id}`, `GET /api/v1/integrations/rfqs/{id}`, `GET /api/v1/integrations/rfqs/{id}/quotes`), required headers (`Authorization`, `Idempotency-Key`), and copyable JSON examples.
3. **Builder Webhook Configuration Panel:**
   - HTTPS Webhook URL input + endpoint verification.
   - Generate/rotate & reveal masked webhook signing secret (`whsec_...`).
   - Event checkboxes (`rfq.created`, `quote.received`, `rfq.completed`).
   - **Send Test Webhook** button and **Enable / Disable Integration** toggle.
4. **Activity & Delivery Logs Panel:**
   - Recent inbound requirements received, RFQs created, and quotations received.
   - Webhook delivery status table (`event_id`, `event`, HTTP status code, attempt count, next retry time, last error) with **Manual Retry** action.

*(Note: Currently `apps/web/src/app/portal/builder/page.tsx` contains a manual "Amal ERP Import" modal calling `/amal/webhook/indent` directly via builder JWT; in Phase 9, that UI will be replaced or consolidated under `Settings → Integrations → API & Webhooks`.)*

---

## Business Rules Requiring Confirmation Before Implementation

Per Section 10 of the source integration blueprint, the following rules are **explicitly marked by status** until signed off prior to Phase 4 / Phase 7 / Phase 8 coding:

1. **Vendor Distribution (Confirmed):** Builders can invite NanjilBuilds vendors, their own external vendors via the integrated app, or both on the same RFQ.
2. **Quotation Webhook Cadence (Recommended — Unconfirmed):** Push `quote.received` immediately upon each validated quotation submission, plus `rfq.completed` with the final comparison matrix upon RFQ closure.
3. **Purchase Order Creation Gate (Recommended — Unconfirmed):** PO is created **only** after the builder compares quotations and an authorised approver explicitly approves a quote; support for recording externally issued ERPs POs is deferred to a later phase.
4. **Duplicate Idempotency HTTP Status (Needs Reconciliation):** Source blueprint specifies `409: Duplicate idempotency key; returns the existing requirement`, whereas legacy `/amal/webhook/indent` returns `200 already_processed`. Phase 4 must lock down the exact HTTP status & response envelope (`409` vs `200` idempotent replay).
5. **Post-RFQ Modifications (Recommended — Unconfirmed):** Edits to a requirement after RFQ creation should create a new RFQ revision rather than altering an open bidding RFQ in place.
