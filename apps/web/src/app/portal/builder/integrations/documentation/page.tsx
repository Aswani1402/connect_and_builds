import Link from "next/link";

export const metadata = {
  title: "Builder API Documentation | Connect and Build",
};

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="space-y-3 border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_#2C2624]">
      <h2 className="border-b-2 border-[#2C2624] pb-2 text-base font-black uppercase">{title}</h2>
      <div className="space-y-2 text-xs font-bold text-[#2C2624]">{children}</div>
    </section>
  );
}

export default function BuilderIntegrationDocumentationPage() {
  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-wrap items-center justify-between gap-3 border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_#2C2624]">
        <div>
          <div className="text-[11px] font-black uppercase tracking-wider">Builder Portal → Integrations</div>
          <h1 className="text-2xl font-black uppercase tracking-tight">Builder API Documentation</h1>
        </div>
        <Link
          href="/portal/builder/integrations"
          className="border-2 border-[#2C2624] bg-[#FEF7EC] px-4 py-2 text-xs font-black uppercase shadow-[2px_2px_0px_#2C2624]"
        >
          ← Back to settings
        </Link>
      </div>

      <Section title="Authentication">
        <p>
          Send <code>Authorization: Bearer &lt;API key&gt;</code> on every inbound request. Keys are issued per builder
          organisation, shown once, stored only as a SHA-256 hash, and can be revoked or regenerated from the settings
          page. A request authenticated with another builder&apos;s key can never read or mutate your data.
        </p>
        <p>
          POST requests should include a unique <code>Idempotency-Key</code> header. Replaying the same key with the
          same payload returns the original result instead of creating a duplicate RFQ or Purchase Order.
        </p>
      </Section>

      <Section title="API key creation and management">
        <ul className="list-disc space-y-1 pl-5">
          <li><strong>API Key Name</strong> (required): a label you choose, for example <code>My ERP Integration</code>. It identifies the key&apos;s purpose.</li>
          <li><strong>Generated API key</strong> (secret): returned once. The displayed prefix depends on environment configuration (for example <code>nb_test_...</code> or <code>nb_live_...</code>).</li>
          <li>The key name and secret are different values. The name is metadata; the secret authenticates requests.</li>
          <li>Each key shows name, masked prefix, created time, last used time, status, and Regenerate/Revoke actions.</li>
          <li>Multiple named keys can exist for the same builder organisation; revoking one does not revoke others.</li>
          <li>Regenerating creates a new secret and revokes the previous key immediately. Revoked keys cannot authenticate.</li>
        </ul>
      </Section>

      <Section title="Inbound endpoints">
        <ul className="space-y-1.5">
          <li><code>POST /integrations/requirements</code> — create a requirement and RFQ from your purchase requirement.</li>
          <li><code>GET /integrations/requirements/&#123;ref&#125;</code> — fetch by Connect and Build reference or your external reference.</li>
          <li><code>GET /integrations/rfqs/&#123;ref&#125;</code> — RFQ details plus signed vendor quotation links.</li>
          <li><code>POST /integrations/rfqs/&#123;ref&#125;/revise</code> — create the next RFQ revision.</li>
          <li><code>external_item_id</code>: optional 1–128 character AMAL line reference; supply unique IDs for every item when using mapping. Keep the same ID for each logical line in replacement revisions. Create, RFQ reads/revisions, comparison and quotation webhooks return it alongside internal line IDs; old unmapped lines return null.</li>
          <li><code>GET /integrations/rfqs/&#123;ref&#125;/quotes</code> — quotations and the comparison matrix.</li>
          <li><code>POST /integrations/rfqs/&#123;ref&#125;/selection</code> — select a quotation and create the Purchase Order.</li>
        </ul>
        <p className="text-[10px] text-[#2C2624]/70">
          All paths are relative to the API URL shown on the settings page (for example <code>https://your-domain/api/v1</code>).
        </p>
      </Section>

      <Section title="Create a requirement">
        <pre className="overflow-x-auto border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-[11px] leading-relaxed">
{`POST /integrations/requirements
Authorization: Bearer nb_...
Idempotency-Key: 3c1d...
Content-Type: application/json

{
  "builder_reference": "ER-IND-1042",
  "project": { "code": "PRJ-001", "name": "Site A Project" },
  "title": "Cement and steel indent",
  "delivery_location": "Project site address",
  "required_by": "2026-12-20",
  "submission_deadline": "2026-12-18",
  "comparison_window_minutes": 60,
  "items": [
    { "material": "OPC 53 Cement", "quantity": 100, "unit": "Bags", "specifications": "50kg fresh stock" }
  ],
  "nanjil_vendor_ids": [],
  "external_vendors": [
    { "vendor_ref": "V-77", "name": "Local Supplier", "phone": "98421..." }
  ]
}`}
        </pre>
        <p>
          The response uses legacy integration field names for backward compatibility: <code>nanjil_requirement_id</code>, <code>nanjil_rfq_id</code>, and the created status.
          Validation errors return HTTP 422 with a specific item-level message; duplicate builder references or
          idempotency replays return the existing record rather than creating a second RFQ.
        </p>
      </Section>

      <Section title="Vendor invitation and quotation flow">
        <p>
          Connect and Build hosts the vendor quotation form. Each invited vendor receives an unguessable, expiring signed
          link that shows the RFQ materials, quantities, units, specifications, delivery location and deadline. Vendors
          enter rate, quoted quantity, taxes, delivery charges, availability, delivery timeline and remarks, review the
          values, and submit. Connect and Build validates the submission, records the response time, and rejects duplicate or
          unauthorized submissions. Vendors never gain access to the builder&apos;s database.
        </p>
      </Section>

      <Section title="Quotation window and comparison">
        <p>
          Quotation collection starts at issue and defaults to 60 minutes. A saved integration setting or a per-RFQ override takes precedence. Each submitted quotation produces an
          immediate <code>quote.received</code> webhook. When the window ends, the comparison becomes ready and a{" "}
          <code>rfq.comparison_ready</code> webhook summarises each vendor&apos;s unit rate, total, taxes, charges,
          timeline and availability. Connect and Build never selects the cheapest quotation automatically.
        </p>
      </Section>

      <Section title="Select a quotation">
        <pre className="overflow-x-auto border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-[11px] leading-relaxed">
{`POST /integrations/rfqs/RFQ-NGL-2026-0001/selection
Authorization: Bearer nb_...
Idempotency-Key: 9a2f...
Content-Type: application/json

{ "quotation_reference": "QTE-NGL-2026-0007", "notes": "Selected after comparison" }`}
        </pre>
        <p>
          The quotation must belong to the RFQ and to your organisation. Existing approval rules are enforced: below the
          automatic threshold the PO is issued; above it the PO is created as <code>pending_approval</code> and must be
          approved by your authorised builder approvers in the portal. Selecting an already-awarded quotation or RFQ
          returns HTTP 409. No payment processing is performed.
        </p>
      </Section>

      <Section title="Outbound webhooks">
        <p>Connect and Build can generate a signing secret, or the authorised builder can supply AMAL&apos;s custom secret from Integrations → Builder Webhook URL. A supplied secret must be 16–512 UTF-8 bytes without control characters; it is stored encrypted and is never returned in settings. Management requests may send <code>signing_secret</code> on <code>PUT /api/v1/integrations/webhook</code> using a builder session. Omit it to keep an existing secret; automatic rotation and a custom secret cannot be requested together.</p>
        <p>Supported events: <code>rfq.created</code>, <code>quote.received</code>, <code>quotation.submitted</code>, <code>quotation.revised</code>, <code>rfq.comparison_ready</code>, <code>rfq.comparison.ready</code>, <code>rfq.completed</code>, <code>rfq.collection_extended</code>, <code>purchase_order.created</code>, <code>purchase_order.status_updated</code>, plus on-demand <code>webhook.test</code>. Event availability depends on the workflow action; treat unknown fields as forward-compatible.</p>
        <p>Every delivery is a JSON POST with the Connect and Build headers below. The legacy X-Nanjil headers are still sent with identical values to support existing clients.</p>
        <ul className="space-y-1">
          <li><code>X-ConnectAndBuilds-Event</code> — event name</li>
          <li><code>X-ConnectAndBuilds-Event-Id</code> — stable event id (deduplicate on this)</li>
          <li><code>X-ConnectAndBuilds-Timestamp</code> — Unix seconds</li>
          <li><code>X-ConnectAndBuilds-Signature: sha256=…</code> — HMAC-SHA256 of <code>&#123;timestamp&#125;.&#123;raw body&#125;</code></li>
        </ul>
        <p>
          Compute the expected signature with your signing secret, compare it in constant time, and reject timestamps
          outside your tolerance window. Deliveries that fail or time out are retried with backoff (1m, 5m, 30m, 2h,
          12h) and recorded for review; duplicate event ids must be treated as already processed.
        </p>
        <pre className="overflow-x-auto border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-[11px] leading-relaxed">
{`{
  "event": "rfq.comparison_ready",
  "event_id": "evt_...",
  "timestamp": "2026-12-12T10:31:00.000Z",
  "builder_reference": "ER-IND-1042",
  "nanjil_rfq_id": "RFQ-NGL-2026-0001",
  "comparison_window_minutes": 60,
  "comparison": { "quotes_count": 3, "comparison_matrix": [ ... ] },
  "scheduled_job_id": "whj_...",
  "scheduled_for": "2026-12-12T10:30:00.000Z"
}`}
        </pre>
      </Section>

      <Section title="Data-sharing boundaries">
        <p>
          Only procurement data listed above is exchanged: requirements, RFQ materials and quantities, quotations,
          Purchase Order status, and permitted vendor contact details needed for a decision. Connect and Build never exposes
          its database credentials, passwords, API keys, other builders&apos; records, unrelated users or internal
          analytics. Vendor records from another organisation are represented only by the references you supplied.
        </p>
      </Section>

      <Section title="Errors and rate limits">
        <p>
          Errors return <code>&#123; "detail": "…" &#125;</code> with 401 (missing/invalid key), 403 (disabled integration or
          wrong organisation), 404 (unknown RFQ or quotation), 409 (duplicate reference or already awarded), 422
          (validation) and 429 (rate limit). Each API key is limited to 120 requests per minute. Retries of 5xx network
          failures are never automatic for writes; reuse the same Idempotency-Key to recover safely.
        </p>
      </Section>
    </div>
  );
}
