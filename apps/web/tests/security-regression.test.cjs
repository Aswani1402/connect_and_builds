const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");
const dns = require("node:dns");
// Unit tests below supply an isolated webhook transport. Stub only their
// documented example.com endpoint resolution; production SSRF logic and
// dedicated private-IP / rebinding tests remain unchanged.
const originalLookup = dns.promises.lookup;
dns.promises.lookup = async (host, options) => {
  if (host === "example.com" && options?.all === true) return [{ address: "93.184.216.34", family: 4 }];
  return originalLookup(host, options);
};
after(() => { dns.promises.lookup = originalLookup; });

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_COMPILED_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-web-sec-test-"));

// Ephemeral isolated test secrets (never real or production credentials)
const TEST_JWT_SECRET = "isolated_next_perm_jwt_secret_key_min_32_chars";
const TEST_INVITE_SECRET = "isolated_next_perm_rfq_invite_secret_32_chars";

process.env.JWT_SECRET_KEY = TEST_JWT_SECRET;
process.env.SECRET_KEY = TEST_JWT_SECRET;
process.env.RFQ_INVITE_SECRET = TEST_INVITE_SECRET;

function compileTargetFiles() {
  const files = [
    path.join(WEB_ROOT, "src", "lib", "site-url.ts"),
    path.join(WEB_ROOT, "src", "lib", "document-counters.ts"),
    path.join(WEB_ROOT, "src", "lib", "audit.ts"),
    path.join(WEB_ROOT, "src", "lib", "purchase-award.ts"),
    path.join(WEB_ROOT, "src", "lib", "neon.ts"),
    path.join(WEB_ROOT, "src", "lib", "server-auth.ts"),
    path.join(WEB_ROOT, "src", "lib", "po-pdf.ts"),
    path.join(WEB_ROOT, "src", "lib", "ssrf.ts"),
    path.join(WEB_ROOT, "src", "lib", "integrations.ts"),
    path.join(WEB_ROOT, "src", "lib", "services-catalogue.ts"),
    path.join(WEB_ROOT, "src", "lib", "vendor-catalog-import.ts"),
    path.join(WEB_ROOT, "src", "lib", "whatsapp.ts"),
    path.join(WEB_ROOT, "src", "lib", "units.ts"),
    path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts"),
  ];
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    esModuleInterop: true,
    resolveJsonModule: true,
    skipLibCheck: true,
    strict: false,
    baseUrl: WEB_ROOT,
    rootDir: path.join(WEB_ROOT, "src"),
    outDir: TMP_COMPILED_DIR,
    paths: {
      "@/*": ["src/*"],
    },
  };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram(files, options, host);
  const emitResult = program.emit();
  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);
  if (diagnostics.length > 0) {
    const formatted = ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: () => WEB_ROOT,
      getCanonicalFileName: (f) => f,
      getNewLine: () => "\n",
    });
    throw new Error(`TypeScript compilation failed:\n${formatted}`);
  }
}

compileTargetFiles();

function createMockDb({ lifecycleColumnsPresent = true, documentCountersPresent = true } = {}) {
  let seqTick = 1;
  const nextIso = () => new Date(Date.UTC(2026, 11, 2, 12, 0, seqTick++)).toISOString();
  const state = {
    lifecycleColumnsPresent,
    documentCountersPresent,
    document_counters: [],
    active_rfq_line_item_claims: [],
    organizations: [
      { id: "org_builder", name: "KBuilders Constructions", org_type: "builder", is_active: true, auto_approve_under_paise: 5000000, second_approval_above_paise: 50000000 },
      { id: "org_va", name: "Anjaneya Traders", org_type: "vendor", is_active: true },
      { id: "org_vb", name: "Kumari Steels", org_type: "vendor", is_active: true },
      { id: "org_unclaimed_spoof", name: "Legacy Unclaimed Hardware", org_type: "vendor", is_active: true },
      { id: "org_unverified", name: "Unverified Supplier", org_type: "vendor", is_active: true },
      { id: "org_claimant", name: "Fresh Claimant Vendor Org", org_type: "vendor", is_active: true },
      { id: "org_admin", name: "NanjilBuilds Admin", org_type: "admin", is_active: true },
    ],
    users: [
      { id: "usr_buyer", org_id: "org_builder", email: "buyer@kbuilders.in", full_name: "Buyer One", role: "buyer", is_active: true },
      { id: "usr_approver", org_id: "org_builder", email: "approver@kbuilders.in", full_name: "Approver One", role: "approver", is_active: true },
      { id: "usr_va", org_id: "org_va", email: "va@anjaneya.in", full_name: "Vendor A Admin", role: "vendor_admin", is_active: true },
      { id: "usr_vb", org_id: "org_vb", email: "vb@kumari.in", full_name: "Vendor B Admin", role: "vendor_admin", is_active: true },
      { id: "usr_spoof", org_id: "org_unclaimed_spoof", email: "spoof@test.in", full_name: "Spoof User", role: "vendor_admin", is_active: true },
      { id: "usr_unverified", org_id: "org_unverified", email: "unv@test.in", full_name: "Unverified User", role: "vendor_admin", is_active: true },
      { id: "usr_claimant", org_id: "org_claimant", email: "claimant@test.in", full_name: "Claimant User", role: "vendor_admin", is_active: true },
      { id: "usr_admin", org_id: "org_admin", email: "admin@nanjilbuilds.in", full_name: "Platform Admin", role: "admin", is_active: true },
    ],
    vendors: [
      { id: "vnd_a", org_id: "org_va", name: "Anjaneya Traders", town: "Nagercoil", phone: "9842100001", contact_person: "Arun", address: "Nagercoil", pincode: "629001", is_verified: true, is_active: true, verification_status: "verified", created_at: "2026-11-01T09:00:00Z", updated_at: "2026-11-01T09:00:00Z" },
      { id: "vnd_b", org_id: "org_vb", name: "Kumari Steels", town: "Marthandam", phone: "9842100002", contact_person: "Babu", address: "Marthandam", pincode: "629165", is_verified: true, is_active: true, verification_status: "verified", created_at: "2026-11-01T09:00:00Z", updated_at: "2026-11-01T09:00:00Z" },
      { id: "vnd_unclaimed", org_id: null, name: "Legacy Unclaimed Hardware", town: "Thuckalay", phone: "9842100003", contact_person: "Legacy", address: "Thuckalay", pincode: "629175", is_verified: false, is_active: true, verification_status: "unverified", created_at: "2026-11-01T09:00:00Z", updated_at: "2026-11-01T09:00:00Z" },
      { id: "vnd_unverified", org_id: "org_unverified", name: "Unverified Supplier", town: "Kuzhithurai", phone: "9842100004", contact_person: "Pending", address: "Kuzhithurai", pincode: "629163", is_verified: false, is_active: true, verification_status: "pending", created_at: "2026-11-01T09:00:00Z", updated_at: "2026-11-01T09:00:00Z" },
    ],
    vendor_verifications: [],
    vendor_product_listings: [],
    vendor_materials: [],
    vendor_services: [],
    materials: [
      { id: "mat_1", material_code: "MAT-000001", name: "OPC 53 Cement", spec: "50Kg", unit: "Bags", subcategory_id: "sub_1", category_id: "cat_1" },
    ],
    material_subcategories: [{ id: "sub_1", name: "Cement, lime and binders", category_id: "cat_1" }],
    vendor_categories: [
      { id: "vc_1", vendor_id: "vnd_a", subcategory_name: "Cement, lime and binders" },
      { id: "vc_2", vendor_id: "vnd_b", subcategory_name: "Cement, lime and binders" },
    ],
    projects: [
      { id: "prj_1", org_id: "org_builder", name: "Vadasery Complex", project_code: "PRJ-001", site_address: "Vadasery, Nagercoil", town: "Nagercoil", status: "active" },
    ],
    requirements: [
      { id: "req_1", requirement_code: "REQ-20261201-001", org_id: "org_builder", project_id: "prj_1", title: "Cement Indent", source: "portal", status: "submitted", delivery_address: "Vadasery, Nagercoil", delivery_date: "2027-12-20", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" },
      { id: "req_2", requirement_code: "REQ-20261201-002", org_id: "org_builder", project_id: "prj_1", title: "Steel Indent", source: "portal", status: "submitted", delivery_address: "Thuckalay", delivery_date: "2027-12-22", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" },
    ],
    requirement_line_items: [
      { id: "rli_1", requirement_id: "req_1", material_id: "mat_1", material_name: "OPC 53 Cement", subcategory_name: "Cement, lime and binders", quantity: 100, unit: "Bags", spec_notes: "Fresh stock" },
      { id: "rli_2", requirement_id: "req_2", material_id: "mat_2", material_name: "Fe550 TMT Bar", subcategory_name: "Reinforcing steel", quantity: 5, unit: "Tonnes", spec_notes: "12mm" },
    ],
    rfqs: [
      { id: "rfq_1", org_id: "org_builder", requirement_id: "req_1", rfq_number: "RFQ-NGL-2026-0001", title: "RFQ 1", status: "open", submission_deadline: "2027-12-10", delivery_address: "Vadasery, Nagercoil", instructions: "Include GST", created_at: "2026-12-01T10:05:00Z", updated_at: "2026-12-01T10:05:00Z" },
      { id: "rfq_2", org_id: "org_builder", requirement_id: "req_2", rfq_number: "RFQ-NGL-2026-0002", title: "RFQ 2", status: "open", submission_deadline: "2027-01-15", delivery_address: "Thuckalay", instructions: "Include GST", created_at: "2026-12-01T10:05:00Z", updated_at: "2026-12-01T10:05:00Z" },
    ],
    rfq_line_items: [
      { id: "rfqi_1", rfq_id: "rfq_1", requirement_line_item_id: "rli_1" },
      { id: "rfqi_2", rfq_id: "rfq_2", requirement_line_item_id: "rli_2" },
    ],
    rfq_vendor_invitations: [],
    quotes: [],
    quote_line_items: [],
    purchase_orders: [],
    purchase_order_items: [],
    purchase_order_approvals: [],
    quote_approval_requests: [],
    quote_approval_decisions: [],
    purchase_order_revisions: [],
    purchase_order_events: [],
    purchase_order_deliveries: [],
    purchase_order_delivery_events: [],
    goods_receipt_notes: [],
    goods_receipt_items: [],
    po_invoices: [],
    po_payments: [],
    audit_logs: [],
    integrations: [],
    integration_credentials: [],
    webhook_endpoints: [],
    webhook_deliveries: [],
    webhook_scheduled_jobs: [],
    notification_logs: [],
    inbound_idempotency_records: [],
    amal_sync_logs: [],
    external_vendor_references: [],
    whatsapp_consents: [],
  };

  const inboundSnapshot = () =>
    JSON.parse(
      JSON.stringify({
        projects: state.projects,
        requirements: state.requirements,
        requirement_line_items: state.requirement_line_items,
        rfqs: state.rfqs,
        rfq_line_items: state.rfq_line_items,
        active_rfq_line_item_claims: state.active_rfq_line_item_claims,
        rfq_vendor_invitations: state.rfq_vendor_invitations,
        vendors: state.vendors,
        external_vendor_references: state.external_vendor_references,
        inbound_idempotency_records: state.inbound_idempotency_records,
        amal_sync_logs: state.amal_sync_logs,
        audit_logs: state.audit_logs,
      })
    );
  const restoreInbound = (snap) => {
    for (const key of Object.keys(snap)) state[key] = snap[key];
  };
  const newInviteRow = (id, rfqId, vendorId) => ({
    id,
    rfq_id: rfqId,
    vendor_id: vendorId,
    status: "invited",
    token_nonce: crypto.randomBytes(24).toString("hex"),
    revoked_at: null,
    token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    created_at: nextIso(),
    updated_at: nextIso(),
  });
  const runInboundCreateMock = (p) => {
    const existingIdem = state.inbound_idempotency_records.find(
      (r) => r.integration_id === p.integration_id && r.idempotency_key === p.idempotency_key
    );
    if (existingIdem) {
      return { outcome: "existing", existing: { ...existingIdem } };
    }
    const existingExt = state.requirements.find(
      (r) => r.org_id === p.org_id && r.external_id === p.builder_ref
    );
    if (existingExt) {
      const existingRfq = state.rfqs
        .filter((r) => r.requirement_id === existingExt.id)
        .sort((a, b) => Number(b.revision || 1) - Number(a.revision || 1))[0];
      return {
        outcome: "duplicate_ref",
        requirement_code: existingExt.requirement_code,
        requirement_id: existingExt.id,
        rfq_number: existingRfq?.rfq_number || null,
        rfq_id: existingRfq?.id || null,
        status: existingExt.status,
      };
    }
    const snap = inboundSnapshot();
    try {
      state.inbound_idempotency_records.push({
        id: p.claim_id,
        integration_id: p.integration_id,
        org_id: p.org_id,
        idempotency_key: p.idempotency_key,
        external_ref: p.builder_ref,
        request_hash: p.request_hash,
        response_status: 102,
        response_body: "{}",
        created_at: nextIso(),
        updated_at: nextIso(),
      });
      let projectId = p.project_id;
      if (!projectId) {
        const proj = p.project || {};
        projectId = proj.id;
        state.projects.push({
          id: proj.id,
          org_id: p.org_id,
          name: proj.name,
          project_code: proj.project_code,
          site_address: proj.site_address || "",
          town: proj.town || "",
          pincode: proj.pincode || "",
          status: "active",
        });
      } else {
        const found = state.projects.find((x) => x.id === projectId && x.org_id === p.org_id);
        if (!found) throw new Error("project not found for organisation");
      }
      const ts = nextIso();
      const reqRow = {
        id: p.requirement_id,
        requirement_code: p.requirement_code,
        org_id: p.org_id,
        project_id: projectId,
        title: p.title,
        source: p.provider,
        integration_id: p.integration_id,
        external_id: p.builder_ref,
        status: "rfq_created",
        delivery_address: p.delivery_location,
        delivery_date: p.delivery_date || null,
        created_by: p.created_by,
        created_at: ts,
        updated_at: ts,
      };
      state.requirements.push(reqRow);
      for (const item of p.items || []) {
        state.requirement_line_items.push({
          id: item.id,
          requirement_id: p.requirement_id,
          external_item_id: item.external_item_id ?? null,
          material_id: item.material_id || null,
          service_id: item.service_id || null,
          material_name: item.material_name,
          subcategory_name: item.subcategory_name,
          quantity: Number(item.quantity),
          unit: item.unit,
          spec_notes: item.spec_notes || null,
          duration_text: item.duration_text || null,
          capacity_or_workers: item.capacity_or_workers || null,
          target_price_paise:
            item.target_price_paise === undefined || item.target_price_paise === null
              ? null
              : Number(item.target_price_paise),
        });
      }
      const rfqRow = {
        id: p.rfq_id,
        org_id: p.org_id,
        requirement_id: p.requirement_id,
        rfq_number: p.rfq_number,
        revision: 1,
        title: p.rfq_title,
        status: "open",
        submission_deadline: p.submission_deadline || null,
        delivery_address: p.delivery_location || null,
        instructions: p.instructions || null,
        created_at: ts,
        updated_at: ts,
      };
      if (
        p.comparison_window_minutes !== null &&
        p.comparison_window_minutes !== undefined &&
        p.comparison_window_minutes !== ""
      ) {
        rfqRow.comparison_window_minutes = Number(p.comparison_window_minutes);
      }
      state.rfqs.push(rfqRow);
      for (const item of p.items || []) {
        state.rfq_line_items.push({
          id: item.rfq_line_item_id,
          rfq_id: p.rfq_id,
          requirement_line_item_id: item.id,
        });
        if (
          !state.active_rfq_line_item_claims.some(
            (c) => c.requirement_line_item_id === item.id
          )
        ) {
          state.active_rfq_line_item_claims.push({
            requirement_line_item_id: item.id,
            rfq_id: p.rfq_id,
          });
        }
      }
      let invited = 0;
      for (const nv of p.nanjil_vendors || []) {
        const vendor = state.vendors.find(
          (v) => v.id === nv.vendor_id && v.is_active === true && v.is_public_directory === true
        );
        if (!vendor) continue;
        if (
          !state.rfq_vendor_invitations.some(
            (i) => i.rfq_id === p.rfq_id && i.vendor_id === vendor.id
          )
        ) {
          state.rfq_vendor_invitations.push(newInviteRow(nv.invitation_id, p.rfq_id, vendor.id));
          invited += 1;
        }
      }
      for (const ext of p.external_vendors || []) {
        let shadowId = state.external_vendor_references.find(
          (e) => e.org_id === p.org_id && e.external_vendor_ref === ext.vendor_ref
        )?.shadow_vendor_id;
        if (!shadowId) {
          shadowId = ext.shadow_vendor_id;
          state.vendors.push({
            id: shadowId,
            org_id: null,
            name: ext.vendor_name,
            phone: ext.contact_hint || "0000000000",
            contact_person: ext.vendor_name,
            town: "",
            is_verified: false,
            is_active: true,
            is_public_directory: false,
            verification_status: "unverified",
            lead_origin: "builder_external",
            duplicate_review_status: "clear",
            created_at: ts,
            updated_at: ts,
          });
          state.external_vendor_references.push({
            id: ext.evr_id,
            org_id: p.org_id,
            integration_id: p.integration_id,
            external_vendor_ref: ext.vendor_ref,
            vendor_name: ext.vendor_name,
            contact_hint: ext.contact_hint || null,
            shadow_vendor_id: shadowId,
            created_at: ts,
            updated_at: ts,
          });
        }
        if (
          !state.rfq_vendor_invitations.some(
            (i) => i.rfq_id === p.rfq_id && i.vendor_id === shadowId
          )
        ) {
          state.rfq_vendor_invitations.push(newInviteRow(ext.invitation_id, p.rfq_id, shadowId));
          invited += 1;
        }
      }
      const resp = {
        nanjil_requirement_id: p.requirement_code,
        requirement_id: p.requirement_id,
        nanjil_rfq_id: p.rfq_number,
        rfq_id: p.rfq_id,
        revision: 1,
        status: "rfq_created",
        invited_vendors_count: invited,
        internal_id: p.requirement_id,
        external_po_id: p.external_po_id,
        external_builder_reference: p.builder_ref,
        external_project_id: p.external_project_id || null,
        po_number: p.po_number || null,
        source_system: p.source_system,
        received_at: p.received_at,
        unmapped_fields: p.unmapped_fields || [],
      };
      if (state.failInboundAmalLog) {
        throw new Error("simulated amal_sync_logs write failure");
      }
      state.amal_sync_logs.push({
        id: p.amal_log_id,
        org_id: p.org_id,
        external_indent_id: String(p.builder_ref || "").slice(0, 100),
        status: "processed",
        requirement_id: p.requirement_id,
        request_payload: JSON.stringify(p.raw_payload),
        response_payload: JSON.stringify(resp),
        error_message:
          (p.unmapped_fields || []).length > 0
            ? `Unmapped fields reported: ${p.unmapped_fields.join(", ")}`
            : null,
        created_at: ts,
        updated_at: ts,
      });
      const claim = state.inbound_idempotency_records.find((r) => r.id === p.claim_id);
      claim.external_ref = p.builder_ref;
      claim.requirement_id = p.requirement_id;
      claim.rfq_id = p.rfq_id;
      claim.response_status = 200;
      claim.response_body = JSON.stringify(resp);
      claim.updated_at = nextIso();
      state.audit_logs.push({
        id: p.audit_id,
        org_id: p.org_id,
        user_id: null,
        action: "INTEGRATION_REQUIREMENT_CREATED",
        entity_type: "requirement",
        entity_id: p.requirement_id,
        details: JSON.stringify({
          builder_reference: p.builder_ref,
          rfq_number: p.rfq_number,
          invited,
        }),
      });
      return {
        outcome: "created",
        response: resp,
        requirement: reqRow,
        rfq: rfqRow,
        project: state.projects.find((x) => x.id === projectId),
        req_title: p.title,
        invited_count: invited,
      };
    } catch (e) {
      restoreInbound(snap);
      throw e;
    }
  };
  const runReviseRfqMock = (p) => {
    const old = state.rfqs.find((r) => r.id === p.old_rfq_id && r.org_id === p.org_id);
    if (!old) return { outcome: "not_found" };
    if (["awarded", "cancelled"].includes(String(old.status || "").toLowerCase())) {
      return { outcome: "invalid_status", status: old.status };
    }
    const req = state.requirements.find((r) => r.id === old.requirement_id);
    if (!req) return { outcome: "requirement_not_found" };
    const snap = inboundSnapshot();
    try {
      const ts = nextIso();
      const newItems = Array.isArray(p.items) ? p.items : [];
      if (newItems.length > 0) {
        for (const item of newItems) {
          state.requirement_line_items.push({
            id: item.id,
            requirement_id: req.id,
            external_item_id: item.external_item_id ?? null,
            material_id: item.material_id || null,
            service_id: item.service_id || null,
            material_name: item.material_name,
            subcategory_name: item.subcategory_name,
            quantity: Number(item.quantity),
            unit: item.unit,
            spec_notes: item.spec_notes || null,
          });
        }
      }
      const oldRliIds = state.rfq_line_items
        .filter((x) => x.rfq_id === old.id)
        .map((x) => x.requirement_line_item_id);
      state.active_rfq_line_item_claims = state.active_rfq_line_item_claims.filter(
        (c) => c.rfq_id !== old.id
      );
      old.status = "closed";
      old.updated_at = ts;
      const newRfq = {
        id: p.new_rfq_id,
        org_id: p.org_id,
        requirement_id: req.id,
        rfq_number: p.rfq_number,
        revision: Number(p.revision),
        parent_rfq_id: old.id,
        title: p.title,
        status: "open",
        submission_deadline: p.submission_deadline || null,
        delivery_address: p.delivery_address || null,
        instructions: p.instructions || null,
        created_at: ts,
        updated_at: ts,
      };
      if (
        p.comparison_window_minutes !== null &&
        p.comparison_window_minutes !== undefined &&
        p.comparison_window_minutes !== ""
      ) {
        newRfq.comparison_window_minutes = Number(p.comparison_window_minutes);
      }
      state.rfqs.push(newRfq);
      if (newItems.length > 0) {
        newItems.forEach((item, idx) => {
          state.rfq_line_items.push({
            id: (p.rfq_line_item_ids || [])[idx] || `rfl_${crypto.randomBytes(12).toString("hex")}`,
            rfq_id: newRfq.id,
            requirement_line_item_id: item.id,
          });
          if (
            !state.active_rfq_line_item_claims.some(
              (c) => c.requirement_line_item_id === item.id
            )
          ) {
            state.active_rfq_line_item_claims.push({
              requirement_line_item_id: item.id,
              rfq_id: newRfq.id,
            });
          }
        });
      } else {
        for (const rliId of oldRliIds) {
          state.rfq_line_items.push({
            id: `rfl_${crypto.randomBytes(12).toString("hex")}`,
            rfq_id: newRfq.id,
            requirement_line_item_id: rliId,
          });
          if (
            !state.active_rfq_line_item_claims.some(
              (c) => c.requirement_line_item_id === rliId
            )
          ) {
            state.active_rfq_line_item_claims.push({
              requirement_line_item_id: rliId,
              rfq_id: newRfq.id,
            });
          }
        }
      }
      for (const inv of state.rfq_vendor_invitations.filter((i) => i.rfq_id === old.id)) {
        if (["declined", "revoked"].includes(String(inv.status || "").toLowerCase())) continue;
        if (
          !state.rfq_vendor_invitations.some(
            (i) => i.rfq_id === newRfq.id && i.vendor_id === inv.vendor_id
          )
        ) {
          state.rfq_vendor_invitations.push(
            newInviteRow(`rvi_${crypto.randomBytes(12).toString("hex")}`, newRfq.id, inv.vendor_id)
          );
        }
      }
      if (state.failReviseAfterClose) {
        throw new Error("simulated revision failure after closing old RFQ");
      }
      return {
        outcome: "revised",
        rfq: newRfq,
        previous_rfq_id: old.id,
        revision: Number(p.revision),
        requirement: req,
      };
    } catch (e) {
      restoreInbound(snap);
      throw e;
    }
  };

  const quoteApprovalTier = (orgId, total) => {
    const org = state.organizations.find((o) => o.id === orgId);
    const limit = org?.auto_approve_under_paise || 5000000;
    const second = Math.max(limit, org?.second_approval_above_paise || 50000000);
    return total <= limit ? 0 : total <= second ? 1 : 2;
  };
  const quoteApprovalEligible = (orgId, id) => {
    const quote = state.quotes.find((q) => q.id === id);
    const rfq = state.rfqs.find((r) => r.id === quote?.rfq_id && r.org_id === orgId);
    const req = state.requirements.find((r) => r.id === rfq?.requirement_id);
    return Boolean(rfq && req && ["open","issued","active","submitted"].includes(rfq.status)
      && !["awarded","cancelled","rejected","withdrawn","draft"].includes(quote.status)
      && !["closed","awarded","cancelled","draft"].includes(req.status)
      && (!quote.valid_until || quote.valid_until >= new Date().toISOString().slice(0,10))
      && !state.quotes.some((q) => q.rfq_id === rfq.id && q.vendor_id === quote.vendor_id &&
        q.id !== quote.id && q.status !== "draft" && (q.revision_number || 1) > (quote.revision_number || 1))
      && !state.purchase_orders.some((p) => p.quote_id === quote.id || (p.rfq_id === rfq.id && p.status !== "cancelled")));
  };
  const quoteApprovalReady = (orgId, id, required) => {
    const request = state.quote_approval_requests.find((a) => a.org_id === orgId && a.quote_id === id);
    const quote = state.quotes.find((q) => q.id === id);
    return Boolean(request && quote && request.quote_revision === (quote.revision_number || 1)
      && request.total_paise === quote.total_paise && quoteApprovalEligible(orgId,id)
      && quoteApprovalTier(orgId,quote.total_paise) === required
      && state.quote_approval_decisions.filter((d) => d.quote_id === id).length >= required);
  };

  async function sql(rawQuery, params = []) {
    const q = rawQuery.replace(/\s+/g, " ").trim().toLowerCase();
    if (q.startsWith("select quote_id from quote_approval_requests where quote_id = $1 and org_id = $2")) {
      return state.quote_approval_requests.filter(a => a.quote_id === params[0] && a.org_id === params[1]);
    }
    if (q.startsWith("select cb_quote_preapproval_ready(")) {
      return [{ ready: quoteApprovalReady(params[0], params[1], params[2]) }];
    }
    if (q.startsWith("select cb_quote_approval_action(")) {
      const [orgId,userId,id,action,reason] = params;
      const user = state.users.find(u => u.id === userId && u.org_id === orgId);
      const quote = state.quotes.find(q => q.id === id);
      if (!user || !(action === "approve" ? user.role === "approver" : ["buyer","builder"].includes(user.role))) return [{outcome:"forbidden"}];
      if (!quote || !state.rfqs.some(r => r.id === quote.rfq_id && r.org_id === orgId)) return [{outcome:"not_found"}];
      if (!quoteApprovalEligible(orgId,id)) return [{outcome:"stale"}];
      const required = quoteApprovalTier(orgId,quote.total_paise);
      if (!required) return [{outcome:"not_required"}];
      const request = state.quote_approval_requests.find(a => a.quote_id === id);
      if (action === "request") {
        if (request) return [{outcome:"existing"}];
        state.quote_approval_requests.push({quote_id:id,org_id:orgId,requested_by:userId,quote_revision:quote.revision_number || 1,total_paise:quote.total_paise,reason,created_at:nextIso()});
        return [{outcome:"requested"}];
      }
      if (!request) return [{outcome:"no_request"}];
      const decisions = state.quote_approval_decisions.filter(d => d.quote_id === id);
      if (decisions.some(d => d.approver_user_id === userId)) return [{outcome:"existing"}];
      if (decisions.length >= required) return [{outcome:"approval_complete"}];
      state.quote_approval_decisions.push({quote_id:id,approver_user_id:userId,reason,created_at:nextIso()});
      return [{outcome:"approved"}];
    }
    if (q.startsWith("select a.quote_id, a.org_id, a.requested_by, a.quote_revision")) {
      const [orgId,userId,rfqId] = params;
      return state.quote_approval_requests.filter(a => a.org_id === orgId).map(a => {
        const quote = state.quotes.find(q => q.id === a.quote_id);
        const rfq = state.rfqs.find(r => r.id === quote?.rfq_id);
        const po = state.purchase_orders.find(p => p.quote_id === a.quote_id);
        const decisions = state.quote_approval_decisions.filter(d => d.quote_id === a.quote_id);
        const required = quoteApprovalTier(orgId,quote.total_paise);
        return {
          ...a,rfq_id:rfq.id,rfq_number:rfq.rfq_number,quote_number:quote.quote_number,
          vendor_name:state.vendors.find(v=>v.id===quote.vendor_id)?.name,
          requester_name:state.users.find(u=>u.id===a.requested_by)?.full_name,
          po_id:po?.id,po_number:po?.po_number,required_approvals:required,
          approvals_recorded:decisions.length,approved_by_me:decisions.some(d=>d.approver_user_id===userId),
          approval_status:po?"issued":!quoteApprovalEligible(orgId,quote.id)?"stale":quoteApprovalReady(orgId,quote.id,required)?"ready":"pending",
        };
      }).filter(a => !rfqId || a.rfq_id === rfqId);
    }

    if (q.includes("from rfqs r left join requirements req") && q.includes("left join organizations o") && (q.startsWith("select count(*)::int c") || q.startsWith("select r.id, r.rfq_number, coalesce(r.title"))) {
      let rows = state.rfqs.map((r) => {
        const req = state.requirements.find((x) => x.id === r.requirement_id);
        const org = state.organizations.find((x) => x.id === r.org_id);
        const open = ["open", "issued", "active", "submitted"].includes(r.status);
        const overdue = open && (r.submission_closes_at ? Date.parse(r.submission_closes_at) <= Date.now() : Boolean(r.submission_deadline && r.submission_deadline < new Date().toISOString().slice(0, 10)));
        return { ...r, title: r.title || req?.title, requirement_code: req?.requirement_code, builder_name: org?.name, overdue, quotes_count: state.quotes.filter((x) => x.rfq_id === r.id).length, purchase_orders_count: state.purchase_orders.filter((x) => x.rfq_id === r.id).length };
      });
      let i = 0;
      if (q.includes("where lower(r.status) in")) { rows = rows.filter((r) => ["open", "issued", "active", "submitted"].includes(r.status)); if (q.split("where lower(r.status) in")[1]?.includes("and (coalesce(r.submission_closes_at")) rows = rows.filter((r) => r.overdue); }
      else if (q.includes("where lower(r.status) =")) rows = rows.filter((r) => r.status === params[i]).map((r) => r), i++;
      if (q.includes("strpos(lower(concat_ws")) { const term = params[i++]; rows = rows.filter((r) => [r.rfq_number, r.title, r.requirement_code, r.builder_name].join(" ").toLowerCase().includes(term)); }
      if (q.startsWith("select count")) return [{ c: rows.length }];
      return rows.sort((a, b) => String(b.created_at).localeCompare(String(a.created_at)) || String(b.id).localeCompare(String(a.id))).slice(params[i + 1], params[i + 1] + params[i]);
    }

    if (q.includes("information_schema.columns") && q.includes("rfq_vendor_invitations")) {
      return [{ c: state.lifecycleColumnsPresent ? 2 : 0 }];
    }
    if (q.includes("information_schema.tables") && q.includes("document_counters")) {
      return [{ c: state.documentCountersPresent ? 1 : 0 }];
    }
    if (q.startsWith("select u.id, u.email, u.full_name, u.role, u.org_id, u.token_version, o.org_type, o.name as org_name from users u") || q.startsWith("select u.id, u.email, u.full_name, u.role, u.org_id, o.org_type, o.name as org_name from users u")) {
      const u = state.users.find((x) => x.id === params[0] && x.is_active);
      if (!u) return [];
      const o = state.organizations.find((x) => x.id === u.org_id);
      return [{ ...u, org_type: o?.org_type || null, org_name: o?.name || null }];
    }
    if (q.startsWith("insert into audit_logs")) {
      state.audit_logs.push({ id: params[0], org_id: params[1], user_id: params[2], action: params[3], entity_type: params[4], entity_id: params[5], details: params[6] });
      return [];
    }
    if (q === "select nanjil_inbound_create_requirement($1::jsonb) as result") {
      return [{ result: runInboundCreateMock(JSON.parse(params[0])) }];
    }
    if (q === "select nanjil_revise_rfq($1::jsonb) as result") {
      return [{ result: runReviseRfqMock(JSON.parse(params[0])) }];
    }
    if (q === "select created_at, collection_original_deadline, collection_deadline, id, org_id, status, submission_deadline, requirement_id, submission_closes_at from rfqs where id = $1 and org_id = $2") {
      return state.rfqs.filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (q.startsWith("update rfqs set share_code_hash=$3 where id=$1 and org_id=$2")) {
      const row = state.rfqs.find(r=>r.id===params[0] && r.org_id===params[1] &&
        ["open","issued","active","submitted"].includes(r.status));
      if (!row) return [];
      if (state.rfqs.some(r=>r.id!==row.id && r.share_code_hash===params[2])) throw new Error("unique digest");
      row.share_code_hash = params[2];
      return [{id:row.id}];
    }
    if (q === "select * from rfqs where share_code_hash=$1") return state.rfqs.filter(r=>r.share_code_hash===params[0]);
    if (q === "select * from rfqs where id=$1 and org_id=$2") return state.rfqs.filter(r=>r.id===params[0] && r.org_id===params[1]);
    if (q === "select * from rfqs where id=$1") return state.rfqs.filter(r=>r.id===params[0]);
    if (q === "select * from requirements where id=$1 and org_id=$2") return state.requirements.filter(r=>r.id===params[0] && r.org_id===params[1]);
    if (q === "select * from rfqs where id = $1 and org_id = $2") return state.rfqs.filter(r=>r.id===params[0] && r.org_id===params[1]);
    if (q === "select * from requirements where id = $1 and org_id = $2 and (integration_id is not null or external_id is not null)") return state.requirements.filter(r=>r.id===params[0] && r.org_id===params[1] && (r.integration_id || r.external_id));
    if (q.startsWith("select q.id, q.quote_number, q.revision_number, q.previous_quote_id, q.status, q.total_paise,")) return state.quotes.filter(r=>r.rfq_id===params[0]).map(r=>({...r,vendor_name:state.vendors.find(v=>v.id===r.vendor_id)?.name}));
    if (q.startsWith("select id,event_id,event_type,entity_type,entity_id,status,attempt_count,last_http_status,last_error,")) return state.webhook_deliveries.filter(d=>d.org_id===params[0] && ((d.entity_type==="rfq" && d.entity_id===params[1]) || (d.entity_type==="quote" && state.quotes.some(q=>q.rfq_id===params[1] && q.id===d.entity_id))));
    if (q === "select * from rfqs where id = $1") return state.rfqs.filter((r) => r.id === params[0]);
    if (q === "select * from rfqs where rfq_number = $1") return state.rfqs.filter((r) => r.rfq_number === params[0]);
    if (q === "select * from rfqs where id = $1 or rfq_number = $1") return state.rfqs.filter((r) => r.id === params[0] || r.rfq_number === params[0]);
    if (q === "select id, org_id, rfq_number, status from rfqs where id = $1 or rfq_number = $1") {
      return state.rfqs
        .filter((r) => r.id === params[0] || r.rfq_number === params[0])
        .map((r) => ({ id: r.id, org_id: r.org_id, rfq_number: r.rfq_number, status: r.status }));
    }
    if (q === "select * from requirements where id = $1") return state.requirements.filter((r) => r.id === params[0]);
    if (q === "select id, org_id from requirements where id = $1") {
      return state.requirements.filter((r) => r.id === params[0]).map((r) => ({ id: r.id, org_id: r.org_id }));
    }
    if (q.startsWith("select id, rfq_id, vendor_id, status, token_nonce, revoked_at, token_expires_at from rfq_vendor_invitations where id = $1 and rfq_id = $2 and vendor_id = $3")) {
      return state.rfq_vendor_invitations.filter(
        (i) => i.id === params[0] && i.rfq_id === params[1] && i.vendor_id === params[2]
      );
    }
    if (q.startsWith("select id, status, revoked_at, token_expires_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2")) {
      return state.rfq_vendor_invitations
        .filter((i) => i.rfq_id === params[0] && i.vendor_id === params[1])
        .map((i) => ({
          id: i.id,
          status: i.status,
          revoked_at: i.revoked_at || null,
          token_expires_at: i.token_expires_at || null,
        }));
    }
    if (q.startsWith("select id, status, revoked_at, token_nonce, token_expires_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2")) {
      return state.rfq_vendor_invitations
        .filter((i) => i.rfq_id === params[0] && i.vendor_id === params[1])
        .map((i) => ({
          id: i.id,
          status: i.status,
          revoked_at: i.revoked_at || null,
          token_nonce: i.token_nonce || null,
          token_expires_at: i.token_expires_at || null,
        }));
    }
    if (q.startsWith("select id, status, revoked_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2")) {
      return state.rfq_vendor_invitations.filter((i) => i.rfq_id === params[0] && i.vendor_id === params[1]);
    }
    if (q.startsWith("update rfq_vendor_invitations set status = 'revoked'")) {
      const inv = state.rfq_vendor_invitations.find((i) => i.id === params[0] && i.rfq_id === params[1]);
      if (!inv) return [];
      inv.status = "revoked";
      inv.revoked_at = inv.revoked_at || nextIso();
      inv.updated_at = nextIso();
      return [inv];
    }
    if (q.startsWith("select id, rfq_id, vendor_id, status, revoked_at from rfq_vendor_invitations where rfq_id = $1")) {
      return state.rfq_vendor_invitations.filter(
        (i) => i.rfq_id === params[0] && (i.id === params[1] || i.vendor_id === params[1])
      );
    }
    if (q.startsWith("select r.*, p.name as project_name, p.project_code from requirements r")) {
      return state.requirements
        .filter((r) => r.id === params[0])
        .map((r) => {
          const pr = state.projects.find((p) => p.id === r.project_id);
          return { ...r, project_name: pr?.name || null, project_code: pr?.project_code || null };
        });
    }
    if (q.startsWith("select * from requirements where id = $1 or requirement_code = $1")) {
      return state.requirements.filter((r) => r.id === params[0] || r.requirement_code === params[0]);
    }
    if (q.startsWith("select * from projects where id = $1") || q.startsWith("select id, name, project_code, town from projects where id = $1")) {
      return state.projects.filter((p) => p.id === params[0]);
    }
    if (q.startsWith("select name from organizations where id = $1") || q.startsWith("select * from organizations where id = $1")) {
      return state.organizations.filter((o) => o.id === params[0]);
    }
    if (q.startsWith("select id from vendors where id in (") && q.includes("is_active = true")) {
      return state.vendors.filter(v => params.slice(1).includes(v.id) && v.is_active !== false &&
        (v.is_public_directory !== false || state.external_vendor_references.some(e => e.shadow_vendor_id === v.id && e.org_id === params[0]))).map(v => ({ id: v.id }));
    }
    if (q.startsWith("select * from vendors where id = $1") || q.startsWith("select id from vendors where id = $1") || q.startsWith("select id, org_id from vendors where id = $1") || q.startsWith("select id, is_verified from vendors where id = $1") || q.startsWith("select id, is_verified, verification_status, trust_level from vendors where id = $1")) {
      return state.vendors.filter((v) => v.id === params[0]);
    }
    if (q.startsWith("select * from vendors where org_id = $1")) {
      return state.vendors.filter((v) => v.org_id === params[0]);
    }
    if (q.startsWith("select category_name, subcategory_name from vendor_categories where vendor_id = $1")) {
      return state.vendor_categories.filter((c) => c.vendor_id === params[0]);
    }
    if (q.includes("from vendor_materials vm join materials m")) return [];
    if (q.includes("from vendor_services vs join services s")) return [];
    if (q.startsWith("select id, name, material_code from materials where id = $1") || q.startsWith("select id from materials where id = $1") || q.startsWith("select id, material_code, name from materials where id = $1")) {
      return state.materials.filter((m) => m.id === params[0] || m.material_code === params[0]);
    }
    if (q.startsWith("select m.id, m.name, m.spec, s.name as subcategory_name from materials m")) {
      return state.materials.map((m) => ({ ...m, subcategory_name: "Cement, lime and binders" })).filter((m) => m.id === params[0]);
    }
    if (q.startsWith("select vpl.*,") && q.includes("from vendor_product_listings vpl")) {
      let list = [...state.vendor_product_listings];
      if (q.includes("where vpl.vendor_id = $1")) {
        list = list.filter((x) => x.vendor_id === params[0]);
        if (q.includes("vpl.listing_status = 'approved'")) list = list.filter((x) => x.is_active && x.listing_status === "approved");
      } else if (q.includes("where vpl.material_id = $1")) {
        list = list.filter((x) => x.material_id === params[0] && x.is_active && x.listing_status === "approved");
      } else if (q.includes("where vpl.id = $1")) {
        list = list.filter((x) => x.id === params[0]);
      } else if (q.includes("where vpl.listing_status = $1")) {
        list = list.filter((x) => x.listing_status === params[0]);
      }
      return list.map((pl) => {
        const m = state.materials.find((x) => x.id === pl.material_id);
        const v = state.vendors.find((x) => x.id === pl.vendor_id);
        return { ...pl, material_name: m?.name || null, material_code: m?.material_code || null, vendor_name: v?.name, vendor_town: v?.town, vendor_is_verified: v?.is_verified };
      });
    }
    if (q.startsWith("select * from vendor_product_listings where id = $1") || q.startsWith("select id, vendor_id from vendor_product_listings where id = $1")) {
      return state.vendor_product_listings.filter((x) => x.id === params[0]);
    }
    if (q.startsWith("insert into vendor_product_listings")) {
      const rec = {
        id: params[0], vendor_id: params[1], material_id: params[2], product_name: params[3],
        brand: params[4], specification: params[5], unit: params[6], unit_price_paise: params[7],
        gst_rate_bps: params[8], gst_included: params[9], availability_status: params[10],
        min_order_qty: params[11], delivery_locations: params[12], listing_status: "pending_review",
        is_active: true, reviewed_by: null, reviewed_at: null, review_notes: null,
        created_at: nextIso(), updated_at: nextIso(),
      };
      state.vendor_product_listings.push(rec);
      return [rec];
    }
    if (q.startsWith("update vendor_product_listings set material_id = $1")) {
      const rec = state.vendor_product_listings.find((x) => x.id === params[13]);
      if (!rec) return [];
      Object.assign(rec, {
        material_id: params[0], product_name: params[1], brand: params[2], specification: params[3],
        unit: params[4], unit_price_paise: params[5], gst_rate_bps: params[6], gst_included: params[7],
        availability_status: params[8], min_order_qty: params[9], delivery_locations: params[10],
        is_active: params[11], listing_status: params[12], updated_at: nextIso(),
      });
      return [rec];
    }
    if (q.startsWith("update vendor_product_listings set is_active = $1")) {
      const rec = state.vendor_product_listings.find((x) => x.id === params[1]);
      if (rec) rec.is_active = params[0];
      return [];
    }
    if (q.startsWith("update vendor_product_listings set listing_status = $1")) {
      const rec = state.vendor_product_listings.find((x) => x.id === params[3]);
      if (!rec) return [];
      rec.listing_status = params[0];
      rec.reviewed_by = params[1];
      rec.reviewed_at = nextIso();
      rec.review_notes = params[2];
      return [rec];
    }
    if (q.startsWith("insert into vendor_materials")) {
      state.vendor_materials.push({ id: params[0], vendor_id: params[1], material_id: params[2], mapping_status: "verified", is_active: true });
      return [];
    }
    if (q.startsWith("select id, status, document_type, reviewed_by, reviewed_at, reviewer_notes, rejection_reason, created_at from vendor_verifications where vendor_id = $1")) {
      return state.vendor_verifications.filter((vv) => vv.vendor_id === params[0]).slice(-1);
    }
    // The empty-by-default contact ledgers are invalidated under the same
    // vendor row transaction when a claim or quotation changes a phone.
    if (q.startsWith("update whatsapp_otps set delivery_status='invalidated'")) {
      for (const otp of state.whatsapp_otps || []) {
        if (otp.purpose === params[0] && (otp.delivery_status === "verified" || !otp.consumed_at)) {
          otp.delivery_status = "invalidated";
          otp.consumed_at ||= nextIso();
        }
      }
      return [];
    }
    if (q.startsWith("update vendor_phone_confirmations set status = 'reported_incorrect'")) {
      for (const proof of state.vendor_phone_confirmations || []) {
        if (proof.vendor_id === params[0] && proof.status === "confirmed" && !proof.invalidated_at) {
          proof.status = "reported_incorrect";
          proof.invalidated_at = nextIso();
        }
      }
      return [];
    }
    if (q.startsWith("update builder_vendor_favourites set phone_confirmed_status = 'invalid'")) {
      for (const favourite of state.builder_vendor_favourites || []) {
        if (favourite.vendor_id === params[0] && favourite.phone_confirmed_status === "confirmed") favourite.phone_confirmed_status = "invalid";
      }
      return [];
    }
    if (q.startsWith("update whatsapp_consents set status='revoked'") && q.includes("where vendor_id=$1")) {
      for (const consent of state.whatsapp_consents) {
        if (consent.vendor_id === params[0] && consent.status === "granted") { consent.status = "revoked"; consent.revoked_at = nextIso(); }
      }
      return [];
    }
    if (q.startsWith("update vendors set org_id = $1, contact_person = $2")) {
      const target = state.vendors.find(
        (v) =>
          v.id === params[5] &&
          (!v.org_id || v.org_id === params[6]) &&
          !v.is_verified &&
          !["pending", "verified"].includes(v.verification_status)
      );
      if (!target) return [];
      target.org_id = params[0];
      target.contact_person = params[1];
      target.phone = params[2];
      target.whatsapp_opt_in = params[3];
      target.verification_status = "pending";
      target.claimed_by_user_id = params[4];
      target.claimed_at = nextIso();
      return [target];
    }
    if (q.startsWith("insert into vendor_verifications")) {
      const rec = {
        id: params[0],
        vendor_id: params[1],
        status: "pending",
        document_type: params[2],
        document_url: params[3],
        requested_by: params[4],
        reviewer_notes: params[5],
        reviewed_by: null,
        reviewed_at: null,
        rejection_reason: null,
        created_at: nextIso(),
      };
      state.vendor_verifications.push(rec);
      return [rec];
    }
    if (q.startsWith("select vv.*, v.name as vendor_name")) {
      const list = params.length > 0 ? state.vendor_verifications.filter((x) => x.status === params[0]) : state.vendor_verifications;
      return list.map((vv) => {
        const v = state.vendors.find((x) => x.id === vv.vendor_id);
        const u = state.users.find((x) => x.id === vv.reviewed_by);
        return { ...vv, vendor_name: v?.name, vendor_town: v?.town, vendor_phone: v?.phone, vendor_is_verified: v?.is_verified, reviewer_name: u?.full_name };
      });
    }
    if (q.startsWith("select * from vendor_verifications where id = $1")) {
      return state.vendor_verifications.filter((x) => x.id === params[0]);
    }
    if (q.startsWith("with reviewed_verification as ( update vendor_verifications")) {
      const rec = state.vendor_verifications.find((x) => x.id === params[4] && x.status === "pending");
      if (!rec) return [];
      const vendor = state.vendors.find((v) => v.id === rec.vendor_id);
      if (!vendor) return [];
      rec.status = params[0];
      rec.reviewed_by = params[1];
      rec.reviewed_at = nextIso();
      rec.reviewer_notes = params[2];
      rec.rejection_reason = params[3];
      vendor.is_verified = params[5];
      vendor.verification_status = params[6];
      vendor.trust_level = params[5] ? (vendor.trust_level === "unverified" || !vendor.trust_level ? "basic" : vendor.trust_level) : "unverified";
      return [rec];
    }
    if (q.startsWith("update vendors set verification_status = 'pending'")) {
      const vendor = state.vendors.find((v) => v.id === params[0]);
      if (vendor) vendor.verification_status = "pending";
      return [];
    }
    if (q.startsWith("select id, status, document_type, reviewer_notes, created_at from vendor_verifications where id = $1")) {
      return state.vendor_verifications.filter((v) => v.id === params[0]);
    }
    if (q.startsWith("select count(*)::int total from vendors") || /^select \* from vendors (where .* )?order by name, id limit/.test(q)) {
      let rows = [...state.vendors];
      let index = 0;
      if (q.includes("name ilike")) {
        const term = String(params[index++]).replace(/^%|%$/g, "").toLowerCase();
        rows = rows.filter((v) => [v.name, v.town, v.phone].some((field) => String(field || "").toLowerCase().includes(term)));
      }
      if (q.includes("verification_status = $")) rows = rows.filter((v) => v.verification_status === params[index++]);
      if (q.startsWith("select count")) return [{ total: rows.length }];
      rows.sort((a,b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
      return rows.slice(params[index + 1], params[index + 1] + params[index]);
    }
    if (q.startsWith("select id, trust_level from vendors where id = $1")) {
      return state.vendors
        .filter((v) => v.id === params[0])
        .map((v) => ({ id: v.id, trust_level: v.trust_level || "unverified" }));
    }
    if (q.startsWith("update vendors set trust_level = $1, is_verified = $2, verification_status = $3")) {
      const v = state.vendors.find((x) => x.id === params[3]);
      if (!v) return [];
      v.trust_level = params[0];
      v.is_verified = params[1];
      v.verification_status = params[2];
      return [{ id: v.id, trust_level: v.trust_level, is_verified: v.is_verified, verification_status: v.verification_status }];
    }
    if (q.startsWith("update vendors set is_verified = $1, verification_status = $2")) {
      const v = state.vendors.find((x) => x.id === params[2]);
      if (v) {
        v.is_verified = params[0];
        v.verification_status = params[1];
        if (q.includes("trust_level = case")) v.trust_level = params[0] ? (v.trust_level === "unverified" || !v.trust_level ? "basic" : v.trust_level) : "unverified";
      }
      return q.includes("returning id, is_verified") && v ? [v] : [];
    }
    if (q.startsWith("select rli.material_id, rli.service_id from rfq_line_items")) {
      return state.rfq_line_items
        .filter((x) => x.rfq_id === params[0])
        .map((x) => state.requirement_line_items.find((rli) => rli.id === x.requirement_line_item_id))
        .filter(Boolean);
    }
    if (q.startsWith("select id from vendor_materials where vendor_id = $1")) {
      const matSet = new Set(params.slice(1));
      return (state.vendor_materials || []).filter(
        (m) => m.vendor_id === params[0] && matSet.has(m.material_id) && m.is_active && m.mapping_status === "verified"
      );
    }
    if (q.startsWith("select id, delivery_locations from vendor_product_listings where vendor_id = $1")) {
      const matSet = new Set(params.slice(1));
      return state.vendor_product_listings.filter(
        (pl) => pl.vendor_id === params[0] && matSet.has(pl.material_id) && pl.is_active && pl.listing_status === "approved"
      );
    }
    if (q.startsWith("select id, service_area from vendor_services where vendor_id = $1")) {
      const svcSet = new Set(params.slice(1));
      return (state.vendor_services || []).filter(
        (s) => s.vendor_id === params[0] && svcSet.has(s.service_id) && s.is_active && s.mapping_status === "verified"
      );
    }
    if (q.startsWith("select distinct vendor_id from vendor_materials")) {
      const s = new Set(params);
      return (state.vendor_materials || []).filter((m) => s.has(m.material_id) && m.is_active && m.mapping_status === "verified");
    }
    if (q.startsWith("select distinct vendor_id from vendor_product_listings")) {
      const s = new Set(params);
      return state.vendor_product_listings.filter((pl) => s.has(pl.material_id) && pl.is_active && pl.listing_status === "approved");
    }
    if (q.startsWith("select distinct vendor_id from vendor_services")) {
      const s = new Set(params);
      return (state.vendor_services || []).filter((vs) => s.has(vs.service_id) && vs.is_active && vs.mapping_status === "verified");
    }
    if (q.startsWith("select rli.id, rli.material_name, rli.quantity, rli.unit from rfq_line_items") ||
        q.startsWith("select rli.subcategory_name, rli.material_name from rfq_line_items") ||
        q.startsWith("select rli.material_id, rli.service_id, rli.subcategory_name, rli.material_name from rfq_line_items")) {
      return state.rfq_line_items
        .filter((x) => x.rfq_id === params[0])
        .map((x) => state.requirement_line_items.find((rli) => rli.id === x.requirement_line_item_id))
        .filter(Boolean);
    }
    if (q.startsWith("select * from integrations where org_id = $1 order by created_at asc limit 1")) {
      return state.integrations.filter((i) => i.org_id === params[0]).slice(0, 1);
    }
    if (q.startsWith("select * from integrations where org_id = $1 and is_enabled = true")) {
      return state.integrations.filter((i) => i.org_id === params[0] && i.is_enabled !== false);
    }
    if (q.startsWith("select * from integrations where id = $1")) {
      return state.integrations.filter((i) => i.id === params[0]);
    }
    if (q.startsWith("select * from quotes where id = $1")) {
      return state.quotes.filter((x) => x.id === params[0]);
    }
    if (q.startsWith("update quotes set submission_outcome = 'unchanged'")) {
      const x = state.quotes.find((q2) => q2.id === params[0]);
      if (x) x.submission_outcome = "unchanged";
      return x ? [{ id: x.id }] : [];
    }
    if (q.startsWith("select q.*, r.rfq_number, r.title as rfq_title")) {
      return state.quotes
        .filter((x) => x.vendor_id === params[0])
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .map((x) => {
          const r = state.rfqs.find((y) => y.id === x.rfq_id);
          const req = r ? state.requirements.find((y) => y.id === r.requirement_id) : null;
          const p = req ? state.projects.find((y) => y.id === req.project_id) : null;
          return {
            ...x,
            rfq_number: r?.rfq_number || null,
            rfq_title: r?.title || null,
            requirement_code: req?.requirement_code || null,
            project_name: p?.name || null,
          };
        });
    }
    if (q.startsWith("select request_payload from amal_sync_logs")) {
      return [];
    }
    if (q.startsWith("select * from quotes where rfq_id = $1 and vendor_id = $2")) {
      const prior = state.quotes
        .filter(
          (x) =>
            x.rfq_id === params[0] &&
            x.vendor_id === params[1] &&
            !["rejected", "cancelled", "withdrawn"].includes(String(x.status || "").toLowerCase())
        )
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
      return prior.slice(0, 1);
    }
    if (q.startsWith("select rli.material_name") && q.includes("from rfq_line_items")) {
      return [];
    }
    if (q === "select id as po_id, po_number, status, quote_id from purchase_orders where org_id = $1 and rfq_id = $2 order by created_at") {
      return state.purchase_orders.filter(x => x.org_id === params[0] && x.rfq_id === params[1]).map(x => ({ ...x, po_id: x.id }));
    }
    if (q.startsWith("select rfi.id as rfq_line_item_id, rli.* from rfq_line_items")) {
      return state.rfq_line_items
        .filter((x) => x.rfq_id === params[0])
        .map((x) => {
          const rli = state.requirement_line_items.find((r) => r.id === x.requirement_line_item_id);
          return rli ? { rfq_line_item_id: x.id, ...rli } : null;
        })
        .filter(Boolean);
    }
    if (q.startsWith("select id, status from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2")) {
      return state.rfq_vendor_invitations.filter((x) => x.rfq_id === params[0] && x.vendor_id === params[1]);
    }
    if (q.startsWith("select count(*)::int as c from quotes where rfq_id = $1 and vendor_id = $2")) {
      return [{ c: state.quotes.filter((x) => x.rfq_id === params[0] && x.vendor_id === params[1]).length }];
    }
    if (q.startsWith("select r.*, req.requirement_code, p.name as project_name, inv.id as invitation_id, inv.status as my_invitation_status")) {
      const vid = params[0];
      const now = Date.now();
      return state.rfqs
        .filter((r) => ["issued", "active", "submitted", "open"].includes(String(r.status).toLowerCase()))
        .map((r) => {
          const inv = state.rfq_vendor_invitations.find(
            (x) =>
              x.rfq_id === r.id &&
              x.vendor_id === vid &&
              !["declined", "revoked"].includes(String(x.status || "").toLowerCase()) &&
              !x.revoked_at &&
              (!x.token_expires_at || new Date(x.token_expires_at).getTime() > now)
          );
          if (!inv) return null;
          const req = state.requirements.find((x) => x.id === r.requirement_id);
          const pr = state.projects.find((x) => x.id === req?.project_id);
          return {
            ...r,
            requirement_code: req?.requirement_code || null,
            project_name: pr?.name || null,
            invitation_id: inv.id,
            my_invitation_status: inv.status,
            my_invite_nonce: inv.token_nonce || null,
            my_invite_revoked_at: inv.revoked_at || null,
            my_invite_expires_at: inv.token_expires_at || null,
            access_type: "invited",
            line_items_count: state.rfq_line_items.filter((x) => x.rfq_id === r.id).length,
            invites_count: 1,
            quotes_count: state.quotes.filter((x) => x.rfq_id === r.id && x.vendor_id === vid).length,
          };
        })
        .filter(Boolean);
    }
    if (q.startsWith("select r.*, req.requirement_code, p.name as project_name, 'all_eligible' as access_type")) {
      const vid = params[0];
      return state.rfqs
        .filter(
          (r) =>
            ["issued", "active", "submitted", "open"].includes(String(r.status).toLowerCase()) &&
            (r.eligibility_mode || "invite_only") === "all_eligible"
        )
        .map((r) => {
          const req = state.requirements.find((x) => x.id === r.requirement_id);
          const pr = state.projects.find((x) => x.id === req?.project_id);
          return {
            ...r,
            requirement_code: req?.requirement_code || null,
            project_name: pr?.name || null,
            access_type: "all_eligible",
            line_items_count: state.rfq_line_items.filter((x) => x.rfq_id === r.id).length,
            invites_count: state.rfq_vendor_invitations.filter((x) => x.rfq_id === r.id).length,
            quotes_count: state.quotes.filter((x) => x.rfq_id === r.id && x.vendor_id === vid).length,
          };
        });
    }
    if (q.startsWith("select count(*)::int as c from quotes where rfq_id = $1")) {
      return [{ c: state.quotes.filter((x) => x.rfq_id === params[0]).length }];
    }
    if (q === "select count(*)::int as c from quotes") return [{ c: state.quotes.length }];
    if (q === "select count(*)::int as c from purchase_orders") return [{ c: state.purchase_orders.length }];
    if (q.startsWith("select id, payment_terms, delivery_paise from quotes where vendor_id = $1")) {
      return state.quotes.filter((x) => x.vendor_id === params[0]).slice(-1);
    }
    if (q.startsWith("select qli.material_name, qli.unit_price_paise, qli.tax_rate_bps, q.quote_number from quote_line_items")) {
      const qids = new Set(state.quotes.filter((x) => x.vendor_id === params[0]).map((x) => x.id));
      return state.quote_line_items
        .filter((li) => qids.has(li.quote_id) && li.unit_price_paise > 0)
        .map((li) => ({ ...li, quote_number: state.quotes.find((x) => x.id === li.quote_id).quote_number }));
    }
    if (q.startsWith("insert into rfq_vendor_invitations") && q.includes("on conflict (rfq_id, vendor_id) do nothing")) {
      const rowWidth = q.includes("token_nonce") ? 4 : 3;
      for (let offset = 0; offset < params.length; offset += rowWidth) {
        const row = params.slice(offset, offset + rowWidth);
        const exists = state.rfq_vendor_invitations.find((x) => x.rfq_id === row[1] && x.vendor_id === row[2]);
        if (!exists) {
          const ts = nextIso();
          const rec = {
            id: row[0], rfq_id: row[1], vendor_id: row[2], status: "invited",
            token_nonce: q.includes("token_nonce") ? row[3] : crypto.randomBytes(24).toString("hex"),
            revoked_at: null,
            token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            created_at: ts, updated_at: ts,
          };
          if (state.lifecycleColumnsPresent) {
            rec.first_opened_at = null;
            rec.first_responded_at = null;
          }
          state.rfq_vendor_invitations.push(rec);
        }
      }
      return [];
    }
    if (q.startsWith("insert into rfq_vendor_invitations") && q.includes("values ($1, $2, $3, 'viewed'")) {
      if (!state.lifecycleColumnsPresent && q.includes("first_opened_at")) {
        throw new Error('column "first_opened_at" of relation "rfq_vendor_invitations" does not exist');
      }
      const exists = state.rfq_vendor_invitations.find((x) => x.rfq_id === params[1] && x.vendor_id === params[2]);
      const ts = nextIso();
      if (!exists) {
        const rec = { id: params[0], rfq_id: params[1], vendor_id: params[2], status: "viewed", created_at: ts, updated_at: ts };
        if (state.lifecycleColumnsPresent) {
          rec.first_opened_at = ts;
          rec.first_responded_at = null;
        }
        state.rfq_vendor_invitations.push(rec);
      } else {
        if (exists.status === "invited") exists.status = "viewed";
        if (state.lifecycleColumnsPresent) exists.first_opened_at = exists.first_opened_at || ts;
        exists.updated_at = ts;
      }
      return [];
    }
    if (q.startsWith("insert into rfq_vendor_invitations") && q.includes("values ($1, $2, $3, 'quoted'")) {
      if (!state.lifecycleColumnsPresent && q.includes("first_responded_at")) {
        throw new Error('column "first_responded_at" of relation "rfq_vendor_invitations" does not exist');
      }
      const exists = state.rfq_vendor_invitations.find((x) => x.rfq_id === params[1] && x.vendor_id === params[2]);
      const ts = nextIso();
      if (!exists) {
        const rec = { id: params[0], rfq_id: params[1], vendor_id: params[2], status: "quoted", created_at: ts, updated_at: ts };
        if (state.lifecycleColumnsPresent) {
          rec.first_opened_at = ts;
          rec.first_responded_at = ts;
        }
        state.rfq_vendor_invitations.push(rec);
      } else {
        exists.status = "quoted";
        if (state.lifecycleColumnsPresent) {
          exists.first_opened_at = exists.first_opened_at || ts;
          exists.first_responded_at = exists.first_responded_at || ts;
        }
        exists.updated_at = ts;
      }
      return [];
    }
    if (q.startsWith("select i.id as invitation_id, i.status, i.created_at, i.updated_at")) {
      if (!state.lifecycleColumnsPresent && q.includes("first_opened_at")) {
        throw new Error('column i.first_opened_at does not exist');
      }
      return state.rfq_vendor_invitations
        .filter((i) => i.rfq_id === params[0] && (!params[1] || i.vendor_id === params[1]))
        .map((i) => {
          const v = state.vendors.find((x) => x.id === i.vendor_id);
          const row = {
            invitation_id: i.id,
            status: i.status,
            created_at: i.created_at,
            updated_at: i.updated_at,
            token_nonce: i.token_nonce || null,
            revoked_at: i.revoked_at || null,
            token_expires_at: i.token_expires_at || null,
            vendor_id: v.id,
            vendor_name: v.name,
            town: v.town,
            phone: v.phone,
            is_verified: v.is_verified,
          };
          if (state.lifecycleColumnsPresent) {
            row.first_opened_at = i.first_opened_at;
            row.first_responded_at = i.first_responded_at;
          }
          return row;
        });
    }
    if (q === "select id, rfq_id from quotes where id = $1") {
      return state.quotes.filter((x) => x.id === params[0]).map((x) => ({ id: x.id, rfq_id: x.rfq_id }));
    }
    if (q.startsWith("with target_rfq as ( select id, org_id, rfq_number, status from rfqs")) {
      const target = state.rfqs.find((r) => r.id === params[0] || r.rfq_number === params[0]);
      if (!target) return [];
      const canClose =
        (params[1] === true || target.org_id === params[2]) &&
        !["awarded", "cancelled"].includes(String(target.status).toLowerCase());
      let closedId = null;
      let released = 0;
      if (canClose) {
        target.status = "closed";
        target.updated_at = nextIso();
        closedId = target.id;
        const before = state.active_rfq_line_item_claims.length;
        state.active_rfq_line_item_claims = state.active_rfq_line_item_claims.filter((c) => c.rfq_id !== target.id);
        released = before - state.active_rfq_line_item_claims.length;
      }
      return [{
        found_id: target.id,
        found_org_id: target.org_id,
        found_rfq_number: target.rfq_number,
        found_status: canClose ? "open" : target.status,
        closed_id: closedId,
        released_claims_count: released,
      }];
    }
    if (q.startsWith("select") && q.includes("as code from")) {
      const tblMatch = q.match(/from\s+([a-z_]+)/);
      const colMatch = q.match(/select\s+([a-z_]+)\s+as\s+code/);
      const rows = (state[tblMatch[1]] || []).filter((r) => String(r[colMatch[1]] || "").startsWith(params[0].replace(/%$/, "")));
      return rows.map((r) => ({ code: r[colMatch[1]] }));
    }
    if (q.startsWith("insert into document_counters")) {
      const key = params[0];
      let floorVal = Number(params[1]);
      if (!Number.isFinite(floorVal)) {
        floorVal = 0;
        const m = q.match(/from\s+([a-z_]+)\s+where\s+([a-z_]+)\s+like\s+\$2/);
        if (m) {
          const prefix = String(params[1] || "").replace(/%$/, "");
          for (const r of state[m[1]] || []) {
            const val = String(r[m[2]] || "");
            if (val.startsWith(prefix)) {
              const suf = val.slice(prefix.length);
              if (/^\d+$/.test(suf)) floorVal = Math.max(floorVal, parseInt(suf, 10));
            }
          }
        }
      }
      let row = state.document_counters.find((c) => c.counter_key === key);
      if (!row) {
        row = { counter_key: key, last_value: floorVal + 1 };
        state.document_counters.push(row);
      } else {
        row.last_value = Math.max(row.last_value, floorVal) + 1;
      }
      return [{ last_value: row.last_value }];
    }
    if (q.startsWith("with locked_rfq as ( select r.id, r.requirement_id, r.status, r.submission_deadline, r.collection_deadline, r.created_at, r.submission_closes_at from rfqs")) {
      const useCounters = q.includes("insert into document_counters");
      if (useCounters && !state.documentCountersPresent) {
        throw new Error('relation "document_counters" does not exist');
      }
      const hasLifecycleSql = q.includes("first_opened_at");
      if (hasLifecycleSql && !state.lifecycleColumnsPresent) {
        throw new Error('column "first_opened_at" of relation "rfq_vendor_invitations" does not exist');
      }
      const rfqRow = state.rfqs.find((x) => x.id === params[0]);
      if (!rfqRow) return [];
      const reqRow = state.requirements.find((x) => x.id === rfqRow.requirement_id) || null;
      const allowUninvited = params[17] === true;
      const expectedInvId = String(params[18] || "");
      const expectedNonce = String(params[19] || "");
      const invCandidates = state.rfq_vendor_invitations.filter(
        (x) =>
          x.rfq_id === rfqRow.id &&
          x.vendor_id === params[1] &&
          (!expectedInvId || (x.id === expectedInvId && (!expectedNonce || x.token_nonce === expectedNonce)))
      );
      const invRow = invCandidates[0] || null;
      const todayUtc = new Date().toISOString().slice(0, 10);
      const rfqOpen = ["open", "issued", "active", "submitted"].includes(String(rfqRow.status).toLowerCase());
      const deadlineOk = rfqRow.submission_closes_at ? Date.parse(rfqRow.submission_closes_at) > Date.now() : (!rfqRow.submission_deadline || String(rfqRow.submission_deadline).slice(0, 10) >= todayUtc);
      const reqOk = !reqRow || ["submitted", "rfq_created", "quoted"].includes(String(reqRow.status).toLowerCase());
      const invActiveOk =
        invRow &&
        !["declined", "revoked"].includes(String(invRow.status || "invited").toLowerCase()) &&
        !invRow.revoked_at &&
        (!invRow.token_expires_at || new Date(invRow.token_expires_at).getTime() > Date.now());
      const invOk = invRow ? invActiveOk : allowUninvited;
      if (!rfqOpen || !deadlineOk || !reqOk || !invOk) {
        return [{
          rfq_status: rfqRow.status,
          rfq_deadline: rfqRow.submission_deadline,
          rfq_closes_at: rfqRow.submission_closes_at, rfq_created_at: rfqRow.created_at,
          req_status: reqRow?.status || null,
          inv_status: invRow?.status || null,
          inv_revoked_at: invRow?.revoked_at || null,
          inv_token_expires_at: invRow?.token_expires_at || null,
          quote_id: null,
          quote_number: null,
          payment_terms: null,
          inserted_lines_count: 0,
        }];
      }
      let qNumber = params[3];
      if (useCounters) {
        const key = params[13];
        let floorVal = 0;
        for (const existing of state.quotes) {
          const val = String(existing.quote_number || "");
          if (val.startsWith(key)) {
            const suf = val.slice(key.length);
            if (/^\d+$/.test(suf)) floorVal = Math.max(floorVal, parseInt(suf, 10));
          }
        }
        let ctr = state.document_counters.find((c) => c.counter_key === key);
        if (!ctr) {
          ctr = { counter_key: key, last_value: floorVal + 1 };
          state.document_counters.push(ctr);
        } else {
          ctr.last_value = Math.max(ctr.last_value, floorVal) + 1;
        }
        qNumber = `${key}${String(ctr.last_value).padStart(4, "0")}`;
      }
      if (state.quotes.some((x) => x.quote_number === qNumber)) {
        const err = new Error('duplicate key value violates unique constraint "ix_quotes_quote_number"');
        err.code = "23505";
        err.constraint = "ix_quotes_quote_number";
        throw err;
      }
      const fingerprint = params[16];
      if (
        fingerprint &&
        state.quotes.some(
          (x) =>
            x.rfq_id === rfqRow.id &&
            x.vendor_id === params[1] &&
            x.submission_fingerprint === fingerprint &&
            !["rejected", "cancelled", "withdrawn"].includes(String(x.status || "").toLowerCase())
        )
      ) {
        const err = new Error('duplicate key value violates unique constraint "uq_quotes_rfq_vendor_fingerprint"');
        err.code = "23505";
        err.constraint = "uq_quotes_rfq_vendor_fingerprint";
        throw err;
      }
      const lineItems = JSON.parse(params[11] || "[]");
      const snapshot = {
        quotes: [...state.quotes],
        quote_line_items: [...state.quote_line_items],
        invitations: state.rfq_vendor_invitations.map((x) => ({ ...x })),
        requirements: state.requirements.map((x) => ({ ...x })),
      };
      const qRow = {
        id: params[2], rfq_id: rfqRow.id, vendor_id: params[1], quote_number: qNumber,
        status: "submitted", subtotal_paise: params[4], tax_paise: params[5],
        delivery_paise: params[6], total_paise: params[7], valid_until: params[8] || null,
        payment_terms: params[9], delivery_timeline: params[15] || null, notes: params[10],
        submission_fingerprint: fingerprint || null,
        submission_outcome: params[21] || null,
        other_charges_paise: params[22] || 0,
        revision_number: params[25] || 1,
        previous_quote_id: params[26] || null,
        created_at: nextIso(), updated_at: nextIso(),
      };
      let updatedInv = invRow;
      try {
        state.quotes.push(qRow);
        for (const li of lineItems) {
          state.quote_line_items.push({ quote_id: qRow.id, ...li });
        }
        const ts = nextIso();
        if (invRow) {
          invRow.status = "quoted";
          if (state.lifecycleColumnsPresent) {
            invRow.first_opened_at = invRow.first_opened_at || ts;
            invRow.first_responded_at = invRow.first_responded_at || ts;
          }
          invRow.updated_at = ts;
          updatedInv = invRow;
        } else {
          const rec = {
            id: params[12], rfq_id: rfqRow.id, vendor_id: params[1], status: "quoted",
            token_nonce: params[20],
            revoked_at: null,
            token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
            created_at: ts, updated_at: ts,
          };
          if (state.lifecycleColumnsPresent) {
            rec.first_opened_at = ts;
            rec.first_responded_at = ts;
          }
          state.rfq_vendor_invitations.push(rec);
          updatedInv = rec;
        }
        if (reqRow && ["submitted", "rfq_created"].includes(String(reqRow.status).toLowerCase())) {
          reqRow.status = "quoted";
        }
      } catch (e) {
        state.quotes = snapshot.quotes;
        state.quote_line_items = snapshot.quote_line_items;
        state.rfq_vendor_invitations = snapshot.invitations;
        state.requirements = snapshot.requirements;
        throw e;
      }
      return [{
        rfq_status: rfqRow.status,
        rfq_deadline: rfqRow.submission_deadline,
          rfq_closes_at: rfqRow.submission_closes_at, rfq_created_at: rfqRow.created_at,
        req_status: reqRow?.status || null,
        inv_status: updatedInv?.status || null,
        inv_revoked_at: updatedInv?.revoked_at || null,
        inv_token_expires_at: updatedInv?.token_expires_at || null,
        quote_id: qRow.id,
        quote_number: qRow.quote_number,
        payment_terms: qRow.payment_terms,
        inserted_lines_count: lineItems.length,
        submission_outcome: qRow.submission_outcome,
      }];
    }
    if (q.startsWith("with locked_rfq as ( select id, org_id, requirement_id, status from rfqs")) {
      const useCounters = q.includes("insert into document_counters");
      if (useCounters && !state.documentCountersPresent) {
        throw new Error('relation "document_counters" does not exist');
      }
      const rfqRow = state.rfqs.find((x) => x.id === params[0]);
      if (!rfqRow) return [];
      const reqRow = state.requirements.find((x) => x.id === rfqRow.requirement_id) || null;
      const qRow = state.quotes.find((x) => x.id === params[1] && x.rfq_id === rfqRow.id) || null;
      const quotePoCount = state.purchase_orders.filter((p) => p.quote_id === params[1]).length;
      const rfqPoCount = state.purchase_orders.filter((p) => p.rfq_id === params[0] && String(p.status).toLowerCase() !== "cancelled").length;
      const isAdmin = params[params.length - 2] === true;
      const userOrg = params[params.length - 1];
      const eligible =
        reqRow &&
        qRow &&
        (isAdmin || rfqRow.org_id === userOrg) &&
        ["open", "issued", "active", "submitted"].includes(String(rfqRow.status).toLowerCase()) &&
        !["awarded", "rejected", "cancelled", "withdrawn"].includes(String(qRow.status).toLowerCase()) &&
        !["awarded", "closed", "cancelled", "draft"].includes(String(reqRow.status).toLowerCase()) &&
        quotePoCount === 0 &&
        rfqPoCount === 0 &&
        (!q.includes("cb_quote_preapproval_ready") || quoteApprovalReady(rfqRow.org_id,qRow.id,quoteApprovalTier(rfqRow.org_id,qRow.total_paise))) &&
        (!q.includes("cb_quote_legacy_award_allowed") || quoteApprovalTier(rfqRow.org_id,qRow.total_paise) === 0 || !state.quote_approval_requests.some(a => a.quote_id === qRow.id));
      if (!eligible) {
        return [{
          rfq_id: rfqRow.id, rfq_org_id: rfqRow.org_id, rfq_status: rfqRow.status,
          req_id: reqRow?.id || null, req_status: reqRow?.status || null,
          quote_id: qRow?.id || null, quote_status: qRow?.status || null,
          quote_po_count: quotePoCount, rfq_po_count: rfqPoCount,
          po_id: null, po_number: null, vendor_id: null, pdf_url: null, total_paise: null,
        }];
      }
      let poNumber = params[4];
      if (useCounters) {
        const key = params[7];
        let floorVal = 0;
        for (const existing of state.purchase_orders) {
          const val = String(existing.po_number || "");
          if (val.startsWith(key)) {
            const suf = val.slice(key.length);
            if (/^\d+$/.test(suf)) floorVal = Math.max(floorVal, parseInt(suf, 10));
          }
        }
        let ctr = state.document_counters.find((c) => c.counter_key === key);
        if (!ctr) {
          ctr = { counter_key: key, last_value: floorVal + 1 };
          state.document_counters.push(ctr);
        } else {
          ctr.last_value = Math.max(ctr.last_value, floorVal) + 1;
        }
        poNumber = `${key}${String(ctr.last_value).padStart(4, "0")}`;
      }
      if (state.purchase_orders.some((x) => x.quote_id === qRow.id)) {
        const err = new Error('duplicate key value violates unique constraint "uq_purchase_orders_quote_id"');
        err.code = "23505";
        err.constraint = "uq_purchase_orders_quote_id";
        throw err;
      }
      if (state.purchase_orders.some((x) => x.po_number === poNumber)) {
        const err = new Error('duplicate key value violates unique constraint "ix_purchase_orders_po_number"');
        err.code = "23505";
        err.constraint = "ix_purchase_orders_po_number";
        throw err;
      }
      const initialApproval = q.match(/now\(\), now\(\), '(not_required|pending|approved)', ([012]), 1/);
      assert.ok(initialApproval, "PO creation CTE must set initial approval metadata");
      const [, initialApprovalStatus, initialRequired] = initialApproval;
      const poRow = {
        id: params[3], org_id: rfqRow.org_id, project_id: reqRow.project_id,
        rfq_id: rfqRow.id, quote_id: qRow.id, vendor_id: qRow.vendor_id,
        po_number: poNumber, status: initialApprovalStatus === "pending" ? "pending_approval" : "issued",
        approval_status: initialApprovalStatus, required_approvals: Number(initialRequired), revision: 1,
        subtotal_paise: qRow.subtotal_paise, tax_paise: qRow.tax_paise,
        delivery_paise: qRow.delivery_paise, total_paise: qRow.total_paise,
        delivery_date: reqRow.delivery_date, delivery_address: reqRow.delivery_address,
        payment_terms: qRow.payment_terms, notes: params[5] || qRow.notes || null,
        pdf_url: params[6], created_by: params[2], created_at: nextIso(), updated_at: nextIso(),
      };
      rfqRow.status = "awarded";
      qRow.status = "awarded";
      reqRow.status = "awarded";
      state.purchase_orders.push(poRow);
      if (q.includes("ins_po_approvals as") && q.includes("join quote_approval_decisions d")) {
        state.quote_approval_decisions.filter(d => d.quote_id === qRow.id).forEach((d,index) => {
          state.purchase_order_approvals.push({id:`poa_${index}`,purchase_order_id:poRow.id,approver_user_id:d.approver_user_id,decision:"approved",approval_level:index+1,created_at:d.created_at,reason:d.reason});
        });
      } else if (q.includes("ins_po_approvals as")) {
        state.purchase_order_approvals.push({id:`poa_${crypto.randomUUID()}`,purchase_order_id:poRow.id,approver_user_id:params[2],decision:"approved",approval_level:1,created_at:nextIso(),reason:params[5] || "Award approval"});
      }
      const qLines = state.quote_line_items.filter((li) => li.quote_id === qRow.id);
      for (const li of qLines) {
        state.purchase_order_items.push({
          id: `poi_${crypto.randomUUID().replace(/-/g, "").slice(0, 26)}`,
          purchase_order_id: poRow.id,
          quote_line_item_id: li.id,
          material_name: li.material_name,
          quantity: li.quantity,
          unit: li.unit,
          unit_price_paise: li.unit_price_paise,
          tax_rate_bps: li.tax_rate_bps,
          tax_basis_paise: li.tax_basis_paise,
          tax_source: li.tax_source,
          tax_notes: li.tax_notes,
          tax_paise: li.tax_paise,
          total_paise: li.total_paise,
        });
      }
      return [{
        rfq_id: rfqRow.id, rfq_org_id: rfqRow.org_id, rfq_status: rfqRow.status,
        req_id: reqRow.id, req_status: reqRow.status,
        quote_id: qRow.id, quote_status: qRow.status,
        quote_po_count: quotePoCount, rfq_po_count: rfqPoCount,
        po_id: poRow.id, po_number: poRow.po_number, vendor_id: poRow.vendor_id,
        pdf_url: poRow.pdf_url, total_paise: poRow.total_paise,
      }];
    }
    if (q.startsWith("insert into quotes")) {
      const rfqRow = state.rfqs.find((x) => x.id === params[1]);
      const reqRow = rfqRow ? state.requirements.find((x) => x.id === rfqRow.requirement_id) : null;
      const todayUtc = new Date().toISOString().slice(0, 10);
      const rfqOpen = rfqRow && ["open", "issued", "active", "submitted"].includes(String(rfqRow.status).toLowerCase());
      const deadlineOk = !rfqRow?.submission_deadline || String(rfqRow.submission_deadline).slice(0, 10) >= todayUtc;
      const reqOk = !reqRow || ["submitted", "rfq_created", "quoted"].includes(String(reqRow.status).toLowerCase());
      if (!rfqOpen || !deadlineOk || !reqOk) {
        return [];
      }
      const row = {
        id: params[0], rfq_id: params[1], vendor_id: params[2], quote_number: params[3],
        status: "submitted", subtotal_paise: params[4], tax_paise: params[5],
        delivery_paise: params[6], total_paise: params[7], valid_until: params[8],
        payment_terms: params[9], notes: params[10], created_at: nextIso(), updated_at: nextIso(),
      };
      state.quotes.push(row);
      return [row];
    }
    if (q.startsWith("insert into quote_line_items")) {
      const row = {
        id: params[0], quote_id: params[1], requirement_line_item_id: params[2],
        material_name: params[3], quantity: params[4], unit: params[5],
        unit_price_paise: params[6], tax_rate_bps: params[7], tax_basis_paise: params[8],
        tax_source: params[9], tax_notes: params[10], tax_paise: params[11], total_paise: params[12],
      };
      state.quote_line_items.push(row);
      return [];
    }
    if (q.startsWith("update requirements set status = 'quoted'")) {
      const r = state.requirements.find((x) => x.id === params[0]);
      if (r && ["submitted", "rfq_created"].includes(String(r.status).toLowerCase())) {
        r.status = "quoted";
      }
      return [];
    }
    if (q.startsWith("update requirements set status = ")) {
      const r = state.requirements.find((x) => x.id === params[0]);
      if (r) r.status = q.includes("'quoted'") ? "quoted" : "awarded";
      return [];
    }
    if (q.startsWith("select q.*, v.name as vendor_name")) {
      return state.quotes
        .filter((x) => x.rfq_id === params[0] &&
          (!q.includes("q.created_at <= ($3::timestamptz at time zone 'utc')") ||
            Date.parse(x.created_at) <= Date.parse(params[2])))
        .map((x) => {
          const v = state.vendors.find((vx) => vx.id === x.vendor_id);
          return { ...x, vendor_name: v?.name, vendor_town: v?.town, is_verified: v?.is_verified };
        });
    }
    if (q === "select * from quote_line_items where quote_id = $1") return state.quote_line_items.filter((x) => x.quote_id === params[0]);
    if (q === "select * from quotes where id = $1") return state.quotes.filter((x) => x.id === params[0]);
    if (q.startsWith("insert into purchase_orders")) {
      const row = {
        id: params[0], org_id: params[1], project_id: params[2], rfq_id: params[3],
        quote_id: params[4], vendor_id: params[5], po_number: params[6], status: "issued",
        subtotal_paise: params[7], tax_paise: params[8], delivery_paise: params[9],
        total_paise: params[10], delivery_date: params[11], delivery_address: params[12],
        payment_terms: params[13], notes: params[14], pdf_url: params[15],
        created_by: params[16], created_at: nextIso(), updated_at: nextIso(),
      };
      state.purchase_orders.push(row);
      return [row];
    }
    if (q.startsWith("insert into purchase_order_items")) {
      state.purchase_order_items.push({
        id: params[0], purchase_order_id: params[1], quote_line_item_id: params[2],
        material_name: params[3], quantity: params[4], unit: params[5],
        unit_price_paise: params[6], tax_rate_bps: params[7], tax_basis_paise: params[8],
        tax_source: params[9], tax_notes: params[10], tax_paise: params[11], total_paise: params[12],
      });
      return [];
    }
    if (q.startsWith("update quotes set status = 'awarded'")) {
      const row = state.quotes.find((x) => x.id === params[0]);
      if (row) row.status = "awarded";
      return [];
    }
    if (q.startsWith("update rfqs set status = 'awarded'")) {
      const row = state.rfqs.find((x) => x.id === params[0]);
      if (row) row.status = "awarded";
      return [];
    }
    if (q.startsWith("select po.*") && q.includes("from purchase_orders po")) {
      let list = state.purchase_orders;
      if (q.includes("where po.id = $1 or po.po_number = $1")) {
        list = list.filter((p) => p.id === params[0] || p.po_number === params[0]);
      } else if (q.includes("where po.vendor_id = $1")) {
        list = list.filter((p) => p.vendor_id === params[0]);
      } else if (q.includes("where po.org_id = $1")) {
        list = list.filter((p) => p.org_id === params[0]);
      }
      return list.map((p) => {
        const v = state.vendors.find((x) => x.id === p.vendor_id);
        const pr = state.projects.find((x) => x.id === p.project_id);
        const rfq = state.rfqs.find((x) => x.id === p.rfq_id);
        const req = state.requirements.find((x) => x.id === rfq?.requirement_id);
        const o = state.organizations.find((x) => x.id === p.org_id);
        return {
          ...p,
          vendor_name: v?.name,
          vendor_phone: v?.phone,
          vendor_town: v?.town,
          vendor_address: v?.address,
          vendor_contact_person: v?.contact_person,
          project_name: pr?.name,
          project_code: pr?.project_code,
          rfq_number: rfq?.rfq_number,
          requirement_code: req?.requirement_code,
          buyer_org_name: o?.name,
        };
      });
    }
    if (q === "select * from purchase_orders where id = $1 or po_number = $1") {
      return state.purchase_orders.filter((p) => p.id === params[0] || p.po_number === params[0]);
    }
    if (q.startsWith("select * from purchase_orders where id = $1 or po_number = $1 for update")) {
      return state.purchase_orders.filter((p) => p.id === params[0] || p.po_number === params[0]);
    }
    if (q === "select id as po_id, po_number, status, quote_id, total_paise from purchase_orders where org_id = $1 and rfq_id = $2 order by created_at, id") {
      return state.purchase_orders
        .filter((p) => p.org_id === params[0] && p.rfq_id === params[1])
        .map((p) => ({ po_id: p.id, po_number: p.po_number, status: p.status, quote_id: p.quote_id, total_paise: p.total_paise }));
    }
    if (q === "select * from purchase_orders where id = $1") {
      return state.purchase_orders.filter((p) => p.id === params[0]);
    }
    if (q.startsWith("select * from purchase_order_items where purchase_order_id = $1")) {
      return state.purchase_order_items.filter((i) => i.purchase_order_id === params[0]);
    }
    if (q.startsWith("select * from purchase_order_approvals where purchase_order_id = $1")) {
      return state.purchase_order_approvals
        .filter((a) => a.purchase_order_id === params[0])
        .sort((a, b) => a.approval_level - b.approval_level);
    }
    if (q.startsWith("select id from purchase_order_approvals where purchase_order_id = $1")) {
      return state.purchase_order_approvals.filter(
        (a) => a.purchase_order_id === params[0] && a.approver_user_id === params[1]
      );
    }
    if (q.startsWith("select count(*)::int as c from purchase_order_approvals where purchase_order_id = $1")) {
      return [{ c: state.purchase_order_approvals.filter((a) => a.purchase_order_id === params[0] && a.decision === "approved").length }];
    }
    if (q.startsWith("insert into purchase_order_approvals")) {
      const rec = {
        id: params[0], purchase_order_id: params[1], approver_user_id: params[2],
        approval_level: params[3], decision: "approved", reason: params[4] || null,
        created_at: nextIso(), updated_at: nextIso(),
      };
      state.purchase_order_approvals.push(rec);
      return [rec];
    }
    if (q.startsWith("update purchase_orders set status = $1, approval_status = $2, required_approvals = $3")) {
      const po = state.purchase_orders.find((p) => p.id === params[3]);
      if (!po) return [];
      po.status = params[0];
      po.approval_status = params[1];
      po.required_approvals = params[2];
      po.revision = po.revision || 1;
      return [po];
    }
    if (q.startsWith("update purchase_orders set status = 'issued', approval_status = 'approved'")) {
      const po = state.purchase_orders.find((p) => p.id === params[0]);
      if (!po) return [];
      po.status = "issued";
      po.approval_status = "approved";
      return [po];
    }
    if (q.startsWith("insert into purchase_order_revisions")) {
      const rec = {
        id: params[0], purchase_order_id: params[1], revision_number: params[2],
        status: params[3], reason: params[4], snapshot_json: params[5],
        created_by: params[6], approved_by: params[7], approved_at: params[8],
        created_at: nextIso(), updated_at: nextIso(),
      };
      state.purchase_order_revisions.push(rec);
      return [rec];
    }
    if (q.startsWith("select id, revision_number, status, reason")) {
      return state.purchase_order_revisions.filter((r) => r.purchase_order_id === params[0]);
    }
    if (q.startsWith("select * from purchase_order_revisions where purchase_order_id = $1")) {
      return state.purchase_order_revisions.filter((r) => r.purchase_order_id === params[0]);
    }
    if (q.startsWith("update purchase_order_revisions")) {
      return [];
    }
    if (q.startsWith("update purchase_order_items set quantity = $1")) {
      const item = state.purchase_order_items.find((i) => i.id === params[5] && i.purchase_order_id === params[6]);
      if (!item) return [];
      item.quantity = params[0];
      item.unit_price_paise = params[1];
      item.tax_basis_paise = params[2];
      item.tax_paise = params[3];
      item.total_paise = params[4];
      return [item];
    }
    if (q.startsWith("update purchase_orders set delivery_address") || q.startsWith("update purchase_orders set notes") || q.startsWith("update purchase_orders set payment_terms") || q.startsWith("update purchase_orders set subtotal_paise") || q.startsWith("update purchase_orders set revision")) {
      const poId = params[params.length - 1];
      const po = state.purchase_orders.find((p) => p.id === poId);
      if (!po) return [];
      const assignments = q.replace(/^update purchase_orders set /, "").replace(/ where id = \$\d+$/, "").split(",");
      assignments.forEach((assign, idx) => {
        const col = assign.split("=")[0].trim();
        po[col] = params[idx];
      });
      return [po];
    }
    if (q === "select id, name, phone, address, town from vendors where id = $1") {
      return state.vendors.filter((v) => v.id === params[0]);
    }
    if (q === "select id, name, project_code from projects where id = $1") {
      return state.projects.filter((p) => p.id === params[0]);
    }
    if (q === "select id, rfq_number from rfqs where id = $1") {
      return state.rfqs.filter((r) => r.id === params[0]);
    }
    if (q.startsWith("select * from purchase_order_items where purchase_order_id = $1")) {
      return state.purchase_order_items.filter((x) => x.purchase_order_id === params[0]);
    }
    if (q.startsWith("select * from goods_receipt_notes where purchase_order_id = $1")) {
      return state.goods_receipt_notes.filter((g) => g.purchase_order_id === params[0] &&
        (!q.includes("idempotency_key =") || g.idempotency_key === params[1]));
    }
    if (q === "select id from goods_receipt_notes where purchase_order_id = $1 limit 1") {
      return state.goods_receipt_notes.filter((g) => g.purchase_order_id === params[0]).slice(0, 1);
    }
    if (q === "select id from goods_receipt_notes where purchase_order_id = $1 and grn_number = $2") {
      return state.goods_receipt_notes.filter((g) => g.purchase_order_id === params[0] && g.grn_number === params[1]);
    }
    if (q.startsWith("select * from goods_receipt_items where grn_id = $1")) {
      return state.goods_receipt_items.filter((gi) => gi.grn_id === params[0]);
    }
    if (q.startsWith("select gi.*") && q.includes("join goods_receipt_notes")) {
      const grnMap = new Map(state.goods_receipt_notes.filter((g) => g.purchase_order_id === params[0]).map((g) => [g.id, g]));
      return state.goods_receipt_items
        .filter((gi) => grnMap.has(gi.grn_id))
        .filter((gi) => {
          if (!q.includes("exception_status")) return true;
          const st = String(grnMap.get(gi.grn_id)?.exception_status || "none").toLowerCase();
          return !["pending", "rejected"].includes(st);
        });
    }
    if (q.startsWith("select gi.purchase_order_item_id, gi.accepted_qty from goods_receipt_items")) {
      const gIds = new Set(state.goods_receipt_notes.filter((g) => g.purchase_order_id === params[0]).map((g) => g.id));
      return state.goods_receipt_items.filter((gi) => gIds.has(gi.grn_id));
    }
    if (q.startsWith("insert into goods_receipt_notes")) {
      const rec = {
        id: params[0], purchase_order_id: params[1], org_id: params[2], grn_number: params[3],
        delivery_challan_no: params[4], received_date: params[5] || "2026-12-21",
        received_by: params[6], received_at: nextIso(), notes: params[7], idempotency_key: params[8] || null,
        exception_status: params[9] || "none", exception_reason: params[10] || null,
        created_at: nextIso(), updated_at: nextIso(),
      };
      state.goods_receipt_notes.push(rec);
      return [rec];
    }
    if (q.startsWith("insert into goods_receipt_items")) {
      const rec = {
        id: params[0], grn_id: params[1], purchase_order_item_id: params[2], received_qty: params[3],
        accepted_qty: params[4], rejected_qty: params[5], damaged_qty: params[6],
        shortage_qty: params[7] ?? 0, excess_qty: params[8] ?? 0, remarks: params[9] ?? null,
      };
      state.goods_receipt_items.push(rec);
      return [rec];
    }
    if (q.startsWith("select * from purchase_order_deliveries where purchase_order_id = $1")) {
      return state.purchase_order_deliveries.filter((d) => d.purchase_order_id === params[0]).slice(0, 1);
    }
    if (q.startsWith("insert into purchase_order_deliveries")) {
      const rec = {
        id: params[0], purchase_order_id: params[1], org_id: params[2], vendor_id: params[3],
        status: params[4], expected_delivery_date: params[5] || null, tracking_ref: null, carrier: null,
        vehicle_notes: null, dispatched_at: params[4] === "dispatched" ? nextIso() : null,
        delivered_at: params[4] === "delivered" ? nextIso() : null, status_updated_at: nextIso(),
        last_delivered_quantities_json: "[]", created_at: nextIso(), updated_at: nextIso(),
      };
      state.purchase_order_deliveries.push(rec);
      return [rec];
    }
    if (q.startsWith("update purchase_order_deliveries")) {
      const rec = state.purchase_order_deliveries.find((d) => d.id === params[7]);
      if (!rec) return [];
      rec.status = params[0];
      rec.tracking_ref = params[1];
      rec.carrier = params[2];
      rec.vehicle_notes = params[3];
      if (params[4]) rec.expected_delivery_date = params[4];
      if (params[0] === "dispatched" && !rec.dispatched_at) rec.dispatched_at = nextIso();
      if (params[0] === "delivered") rec.delivered_at = nextIso();
      if (params[5]) rec.last_delivered_quantities_json = params[5];
      rec.updated_by = params[6];
      rec.status_updated_at = nextIso();
      rec.updated_at = nextIso();
      return [rec];
    }
    if (q.startsWith("update purchase_orders set delivery_status = $1, delivery_status_updated_at = now()")) {
      const po = state.purchase_orders.find((p) => p.id === params[2]);
      if (!po) return [];
      po.delivery_status = params[0];
      po.delivery_status_updated_at = nextIso();
      if (params[1]) po.expected_delivery_date = params[1];
      return [po];
    }
    if (q.startsWith("insert into purchase_order_delivery_events")) {
      const rec = {
        id: params[0], purchase_order_id: params[1], delivery_id: params[2], org_id: params[3],
        vendor_id: params[4], status: params[5], tracking_ref: params[6], carrier: params[7],
        note: params[8], delivered_quantities_json: params[9], actor_user_id: params[10],
        actor_role: params[11], created_at: nextIso(),
      };
      state.purchase_order_delivery_events.push(rec);
      return [rec];
    }
    if (q.startsWith("select * from purchase_order_delivery_events")) {
      return state.purchase_order_delivery_events.filter((e) => e.purchase_order_id === params[0]);
    }
    if (q.startsWith("insert into purchase_order_events")) {
      const rec = {
        id: params[0], purchase_order_id: params[1], org_id: params[2], vendor_id: params[3],
        event_type: params[4], from_status: params[5], to_status: params[6], reason: params[7],
        payload_json: params[8], actor_user_id: params[9], actor_role: params[10], created_at: nextIso(),
      };
      state.purchase_order_events.push(rec);
      return [rec];
    }
    if (q.startsWith("select * from purchase_order_events where purchase_order_id = $1")) {
      return state.purchase_order_events.filter((e) => e.purchase_order_id === params[0]);
    }
    if (q.startsWith("update purchase_orders set status = 'acknowledged'")) {
      const po = state.purchase_orders.find((p) => p.id === params[4]);
      if (!po) return [];
      po.status = "acknowledged";
      po.acknowledged_at = po.acknowledged_at || nextIso();
      po.acknowledged_by = po.acknowledged_by || params[0];
      if (params[1]) po.expected_delivery_date = params[1];
      if (params[2] !== null) po.delivery_schedule_notes = params[2];
      if (params[3] !== null) po.notes = params[3];
      return [po];
    }
    if (q.startsWith("update purchase_orders set status = $1::text, acknowledged_at")) {
      const po = state.purchase_orders.find((p) => p.id === params[5]);
      if (!po) return [];
      po.status = params[0];
      if (params[0] === "acknowledged") po.acknowledged_at = po.acknowledged_at || nextIso();
      if (params[0] === "cancelled") {
        po.cancelled_at = po.cancelled_at || nextIso();
        if (params[2]) po.cancellation_reason = params[2];
      }
      return [po];
    }
    if (q.startsWith("update purchase_orders set status = $1, updated_at = now() where id = $2")) {
      const po = state.purchase_orders.find((p) => p.id === params[1]);
      if (po) po.status = params[0];
      return po ? [po] : [];
    }
    if (q.startsWith("select * from po_invoices where purchase_order_id = $1 order by")) {
      return state.po_invoices.filter((i) => i.purchase_order_id === params[0]);
    }
    if (q === "select id from po_invoices where purchase_order_id = $1 and invoice_number = $2") {
      return state.po_invoices.filter((i) => i.purchase_order_id === params[0] && i.invoice_number === params[1]);
    }
    if (q === "select * from po_invoices where id = $1 and purchase_order_id = $2") {
      return state.po_invoices.filter((i) => i.id === params[0] && i.purchase_order_id === params[1]);
    }
    if (q === "select amount_paise from po_invoices where id = $1") {
      return state.po_invoices.filter((i) => i.id === params[0]);
    }
    if (q.startsWith("insert into po_invoices")) {
      const rec = { id: params[0], purchase_order_id: params[1], vendor_id: params[2], invoice_number: params[3], invoice_date: params[4] || null, amount_paise: params[5], status: "submitted", submitted_by: params[6], notes: params[7], created_at: nextIso() };
      state.po_invoices.push(rec);
      return [rec];
    }
    if (q.startsWith("update po_invoices set status = $1, reviewed_by")) {
      const inv = state.po_invoices.find((i) => i.id === params[3]);
      if (!inv) return [];
      inv.status = params[0];
      inv.reviewed_by = params[1];
      inv.reviewed_at = nextIso();
      return [inv];
    }
    if (q.startsWith("update po_invoices set status = 'paid'")) {
      const inv = state.po_invoices.find((i) => i.id === params[0]);
      if (inv) inv.status = "paid";
      return [];
    }
    if (q.startsWith("select * from po_payments where purchase_order_id = $1 order by")) {
      return state.po_payments.filter((p) => p.purchase_order_id === params[0]);
    }
    if (q.startsWith("select coalesce(sum(amount_paise), 0)::bigint as s from po_payments where purchase_order_id = $1")) {
      return [{ s: state.po_payments.filter((p) => p.purchase_order_id === params[0]).reduce((a, b) => a + Number(b.amount_paise || 0), 0) }];
    }
    if (q.startsWith("select coalesce(sum(amount_paise), 0)::bigint as s from po_payments where invoice_id = $1")) {
      return [{ s: state.po_payments.filter((p) => p.invoice_id === params[0]).reduce((a, b) => a + Number(b.amount_paise || 0), 0) }];
    }
    if (q === "select id from po_payments where purchase_order_id = $1 and payment_reference = $2" ||
        q === "select * from po_payments where purchase_order_id = $1 and payment_reference = $2") {
      return state.po_payments.filter((p) => p.purchase_order_id === params[0] && p.payment_reference === params[1]);
    }
    if (q.startsWith("insert into po_payments")) {
      const rec = { id: params[0], purchase_order_id: params[1], invoice_id: params[2], payment_reference: params[3], payment_mode: params[4], amount_paise: params[5], paid_at: nextIso(), recorded_by: params[6], notes: params[7] };
      state.po_payments.push(rec);
      return [rec];
    }
    /* ---------- Builder integration exchange (keys, webhooks, delayed jobs) ---------- */
    const nowIso = () => new Date().toISOString();

    if (q.startsWith("insert into integrations")) {
      const rec = {
        id: params[0], org_id: params[1], provider: "generic", display_name: params[2],
        is_enabled: true, comparison_window_minutes: params[3],
        created_at: nowIso(), updated_at: nowIso(),
      };
      state.integrations.push(rec);
      return [rec];
    }    if (q.startsWith("select * from integration_credentials where api_key_hash = $1")) {
      return state.integration_credentials.filter((c) => c.api_key_hash === params[0]);
    }
    if (q.startsWith("select * from integration_credentials where integration_id = $1 or (integration_id is null and org_id = $2)")) {
      return state.integration_credentials.filter((c) => c.integration_id === params[0] || (!c.integration_id && c.org_id === params[1]));
    }
    if (q.startsWith("select * from integration_credentials where id = $1 and org_id = $2")) {
      return state.integration_credentials.filter((c) => c.id === params[0] && c.org_id === params[1]);
    }
    if (q.startsWith("select * from integration_credentials where id = $1")) {
      return state.integration_credentials.filter((c) => c.id === params[0]);
    }
    if (q.startsWith("select * from integration_credentials where org_id = $1 order by")) {
      return state.integration_credentials.filter((c) => c.org_id === params[0]);
    }
    if (q.startsWith("insert into integration_credentials") || q.startsWith("with revoked as ( update integration_credentials")) {
      if (q.startsWith("with revoked")) {
        const old = state.integration_credentials.find(c => c.id === params[10] && c.org_id === params[1]
          && c.integration_id === params[2] && c.is_active && !c.revoked_at);
        if (!old) return [];
        old.is_active = false;
        old.revoked_at = nowIso();
      }
      const rec = {
        id: params[0], org_id: params[1], integration_id: params[2], integration_name: params[3],
        client_id: params[4], secret_key: "[bearer_hashed_only]", key_prefix: params[5],
        api_key_hash: params[6], api_key_encrypted: params[7] || null, key_label: params[8] || null,
        created_by: params[9], is_active: true,
        created_at: nowIso(), updated_at: nowIso(), last_used_at: null, revoked_at: null,
      };
      state.integration_credentials.push(rec);
      return [rec];
    }
    if (q.includes("update integration_credentials") && q.includes("last_used_at")) {
      const c = state.integration_credentials.find((x) => x.id === params[0]);
      if (c) c.last_used_at = nowIso();
      return c ? [c] : [];
    }
    if (q.startsWith("update integration_credentials") && q.includes("revoked_at = $2")) {
      const c = state.integration_credentials.find((x) => x.id === params[0]);
      if (!c) return [];
      if (q.includes("is_active = true") && !c.is_active) return [];
      c.is_active = false;
      c.revoked_at = params[1];
      c.api_key_encrypted = null;
      c.updated_at = nowIso();
      return [c];
    }
    if (q.startsWith("update integration_credentials") && q.includes("revoked_at = now()")) {
      const c = state.integration_credentials.find((x) => x.id === params[0] && x.org_id === params[1]);
      if (!c) return [];
      if (q.includes("is_active = true") && !c.is_active) return [];
      c.is_active = false;
      c.revoked_at = nowIso();
      c.updated_at = nowIso();
      return [c];
    }
    if (q.startsWith("select * from webhook_endpoints where integration_id = $1 and is_enabled = true")) {
      return state.webhook_endpoints.filter((ep) => ep.integration_id === params[0] && ep.is_enabled !== false);
    }
    if (q.startsWith("select * from webhook_endpoints where integration_id = $1 limit 1")) {
      return state.webhook_endpoints.filter((ep) => ep.integration_id === params[0]).slice(0, 1);
    }
    if (q.startsWith("select * from webhook_endpoints where integration_id = $1 order by")) {
      return state.webhook_endpoints.filter((ep) => ep.integration_id === params[0]);
    }
    if (q.startsWith("select * from webhook_endpoints where id = $1 and integration_id = $2")) {
      return state.webhook_endpoints.filter((ep) => ep.id === params[0] && ep.integration_id === params[1]);
    }
    if (q.startsWith("select * from webhook_endpoints where id = $1")) {
      return state.webhook_endpoints.filter((ep) => ep.id === params[0]);
    }
    if (q.startsWith("insert into webhook_endpoints")) {
      const rec = {
        id: params[0], integration_id: params[1], org_id: params[2], url: params[3],
        signing_secret_encrypted: params[4], secret_prefix: params[5], subscribed_events: params[6],
        is_enabled: params[7], created_at: nowIso(), updated_at: nowIso(), last_verified_at: null,
      };
      state.webhook_endpoints.push(rec);
      return [rec];
    }
    if (q.startsWith("update webhook_endpoints") && q.includes("set is_enabled = $2, updated_at = now() where id = $1 and integration_id = $3")) {
      const ep = state.webhook_endpoints.find((x) => x.id === params[0] && x.integration_id === params[2]);
      if (!ep) return [];
      ep.is_enabled = params[1];
      ep.updated_at = nowIso();
      return [{ id: ep.id }];
    }
    if (q.startsWith("update webhook_endpoints")) {
      const whereId = params[params.length - 1];
      const ep = state.webhook_endpoints.find((x) => x.id === whereId);
      if (!ep) return [];
      ep.url = params[0];
      ep.subscribed_events = params[1];
      ep.is_enabled = params[2];
      if (q.includes("signing_secret_encrypted")) {
        ep.signing_secret_encrypted = params[3];
        ep.secret_prefix = params[4];
      }
      ep.updated_at = nowIso();
      return [ep];
    }
    if (q.startsWith("select * from webhook_deliveries where webhook_endpoint_id = $1 and event_id = $2")) {
      return state.webhook_deliveries.filter((d) => d.webhook_endpoint_id === params[0] && d.event_id === params[1]).slice(0, 1);
    }
    if (q.startsWith("select * from webhook_deliveries where id = $1 and org_id = $2")) {
      return state.webhook_deliveries.filter((d) => d.id === params[0] && d.org_id === params[1]);
    }
    if (q.startsWith("select * from webhook_deliveries where id = $1")) {
      return state.webhook_deliveries.filter((d) => d.id === params[0]);
    }
    if (q.startsWith("select * from webhook_deliveries where org_id = $1 order by")) {
      return state.webhook_deliveries.filter((d) => d.org_id === params[0]).slice(0, 50);
    }
    if (q.startsWith("select * from webhook_deliveries") && q.includes("status = 'retrying'") && q.includes("order by next_retry_at asc limit")) {
      return state.webhook_deliveries
        .filter((d) => (
          (d.status === "retrying" && d.next_retry_at && String(d.next_retry_at) <= nowIso()) ||
          (["pending","sending"].includes(d.status) && d.updated_at && (Date.now() - new Date(d.updated_at).getTime()) > 10 * 60 * 1000)
        ))
        .sort((a, b) => String(a.next_retry_at || a.updated_at || "").localeCompare(String(b.next_retry_at || b.updated_at || "")))
        .slice(0, Number(params[0]) || 50);
    }
    if (q.startsWith("insert into webhook_deliveries")) {
      const rec = {
        id: params[0], webhook_endpoint_id: params[1], integration_id: params[2], org_id: params[3],
        event_id: params[4], event_type: params[5], entity_type: params[6], entity_id: params[7],
        payload_json: params[8], attempt_count: 0, status: "pending", last_http_status: null,
        last_error: null, next_retry_at: null, delivered_at: null, created_at: nowIso(), updated_at: nowIso(),
      };
      state.webhook_deliveries.push(rec);
      return [rec];
    }
    if (q.startsWith("update webhook_deliveries set status = 'sending'") && q.includes("returning *")) {
      const d = state.webhook_deliveries.find((x) => x.id === params[0] && Number(x.attempt_count || 0) === Number(params[1]));
      if (!d) return [];
      const staleSending = ['pending','sending'].includes(d.status) && d.updated_at && (Date.now() - new Date(d.updated_at).getTime()) > 10 * 60 * 1000;
      const retryable = ['failed','retrying','failed_permanent'].includes(d.status) || staleSending;
      if (!retryable) return [];
      // Digest-event deliveries must still belong to a non-terminal current-generation checkpoint.
      const isDigestEvent = String(d.event_id || '').startsWith('evt_job_whj_digest_');
      if (isDigestEvent) {
        const jobId = String(d.event_id || '').split(':')[0].slice('evt_job_'.length);
        const cp = (state.rfq_digest_checkpoints || []).find((c) => c.job_id === jobId);
        const rfq = (state.rfqs || []).find((r) => r.id === (cp && cp.rfq_id));
        const rfqGen = Number((rfq && rfq.collection_generation) || 1);
        if (!cp || !['scheduled','pending','processing','retrying','failed'].includes(cp.status) || Number(cp.generation || 0) !== rfqGen) return [];
      }
      d.status = 'sending';
      d.updated_at = nowIso();
      return [d];
    }
    if (q.startsWith("update webhook_deliveries")) {
      let d;
      if (q.includes("status = 'delivered'")) {
        d = state.webhook_deliveries.find((x) => x.id === params[2]);
        if (d) {
          d.attempt_count = params[0];
          d.last_http_status = params[1];
          d.status = "delivered";
          d.last_error = null;
          d.next_retry_at = null;
          d.delivered_at = nowIso();
        }
      } else if (q.includes("status = 'retrying'")) {
        d = state.webhook_deliveries.find((x) => x.id === params[4]);
        if (d) {
          d.attempt_count = params[0];
          d.last_http_status = params[1];
          d.last_error = params[2];
          d.next_retry_at = params[3];
          d.status = "retrying";
        }
      } else if (q.includes("last_http_status = $2")) {
        d = state.webhook_deliveries.find((x) => x.id === params[3]);
        if (d) {
          d.attempt_count = params[0];
          d.last_http_status = params[1];
          d.last_error = params[2];
          d.next_retry_at = null;
          d.status = "failed_permanent";
        }
      } else if (q.includes("set attempt_count = $1, status = 'failed_permanent'")) {
        d = state.webhook_deliveries.find((x) => x.id === params[2]);
        if (d) {
          d.attempt_count = params[0];
          d.last_error = params[1];
          d.status = "failed_permanent";
        }
      } else {
        d = state.webhook_deliveries.find((x) => x.id === params[0]);
        if (d) {
          d.status = "failed_permanent";
          d.last_error = "Webhook endpoint disabled or removed";
        }
      }
      if (d) d.updated_at = nowIso();
      return d ? [d] : [];
    }
    if (q.startsWith("select status, generation, extract(epoch from scheduled_for) * 1000 as cutoff_ms from rfq_digest_checkpoints where job_id = $1")) {
      return (state.rfq_digest_checkpoints || []).filter(c => c.job_id === params[0]).map(c => ({ ...c, cutoff_ms: String(Date.parse(c.scheduled_for)) }));
    }
    if (q.startsWith("select collection_generation from rfqs where id = $1")) {
      return state.rfqs.filter(r => r.id === params[0]).map(r => ({ collection_generation: r.collection_generation || 1 }));
    }
    if (q.startsWith("select cb_digest_window($1) as digest")) {
      const cp = (state.rfq_digest_checkpoints || []).find(c => c.job_id === params[0]);
      return cp ? [{ digest: cp.test_digest }] : [];
    }
    if (q.startsWith("select c.*, r.collection_generation as rfq_generation")) {
      return (state.rfq_digest_checkpoints || []).filter(c => c.job_id === params[0])
        .map(c => ({ ...c, rfq_generation: state.rfqs.find(r => r.id === c.rfq_id)?.collection_generation || 1 }));
    }
    if (q.startsWith("update rfq_digest_checkpoints set status = 'delivered'")) {
      const cp = (state.rfq_digest_checkpoints || []).find(c => c.id === params[0]);
      if (!cp || cp.status === "delivered" || cp.generation !== params[3]) return [];
      Object.assign(cp, { status: "delivered", delivered_at: nowIso(), last_quote_created_at: params[4], last_quote_id: params[5],
        cumulative_count: params[6], new_count: params[7], revised_count: params[8] });
      return [cp];
    }
    if (q.startsWith("select * from webhook_scheduled_jobs where integration_id = $1 and rfq_id = $2")) {
      return state.webhook_scheduled_jobs.filter(
        (j) =>
          j.integration_id === params[0] &&
          j.rfq_id === params[1] &&
          ["pending", "dispatched"].includes(j.status)
      ).slice(0, 1);
    }
    if (q.startsWith("select * from webhook_scheduled_jobs where status = 'pending'")) {
      let rows = state.webhook_scheduled_jobs.filter((j) => j.status === "pending");
      if (q.includes("org_id = $1")) rows = rows.filter((j) => j.org_id === params[0]);
      if (q.includes("scheduled_for <= now()")) rows = rows.filter((j) => String(j.scheduled_for) <= nowIso());
      const limit = Number(params[params.length - 1]) || 100;
      return rows.sort((a, b) => String(a.scheduled_for).localeCompare(String(b.scheduled_for))).slice(0, limit);
    }
    if (q.startsWith("insert into webhook_scheduled_jobs")) {
      const minutes = Number(params[4]) || 0;
      const rec = {
        id: params[0], org_id: params[1], integration_id: params[2], rfq_id: params[3],
        event_type: "rfq.comparison_ready",
        scheduled_for: params[5] ?? new Date(Date.now() + minutes * 60_000).toISOString(),
        status: "pending", dispatched_at: null, delivery_ids_json: null,
        created_at: nowIso(), updated_at: nowIso(),
      };
      state.webhook_scheduled_jobs.push(rec);
      return [rec];
    }
    if (q.startsWith("update webhook_scheduled_jobs")) {
      if (q.includes("delivery_ids_json")) {
        const j = state.webhook_scheduled_jobs.find((x) => x.id === params[1]);
        if (j) {
          j.delivery_ids_json = params[0];
          j.updated_at = nowIso();
        }
        return j ? [j] : [];
      }
      const j = state.webhook_scheduled_jobs.find((x) => x.id === params[0]);
      if (!j) return [];
      if (q.includes("status = 'pending'") && j.status !== "pending") return [];
      if (q.includes("set status = 'dispatched'")) {
        j.status = "dispatched";
        j.dispatched_at = nowIso();
      }
      if (q.includes("set scheduled_for = now()")) j.scheduled_for = nowIso();
      j.updated_at = nowIso();
      return [j];
    }
    if (q.startsWith("select * from inbound_idempotency_records where integration_id = $1 and idempotency_key = $2")) {
      return state.inbound_idempotency_records.filter(
        (r) => r.integration_id === params[0] && r.idempotency_key === params[1]
      );
    }
    if (q.startsWith("insert into inbound_idempotency_records")) {
      let rec;
      if (q.includes("external_ref")) {
        rec = {
          id: params[0], integration_id: params[1], org_id: params[2], idempotency_key: params[3],
          external_ref: params[4], request_hash: params[5], requirement_id: params[6],
          rfq_id: params[7], response_status: 200, response_body: params[8],
          created_at: nowIso(), updated_at: nowIso(),
        };
      } else {
        rec = {
          id: params[0], integration_id: params[1], org_id: params[2], idempotency_key: params[3],
          request_hash: params[4], requirement_id: params[5], rfq_id: params[6],
          response_status: 200, response_body: params[7],
          created_at: nowIso(), updated_at: nowIso(),
        };
      }
      state.inbound_idempotency_records.push(rec);
      return [];
    }
    if (q.startsWith("insert into requirements")) {
      const rec = {
        id: params[0], requirement_code: params[1], org_id: params[2], project_id: params[3],
        title: params[4], source: params[5], integration_id: params[6], external_id: params[7],
        status: "rfq_created", delivery_address: params[8], delivery_date: params[9],
        created_by: params[10], created_at: nowIso(), updated_at: nowIso(),
      };
      state.requirements.push(rec);
      return [rec];
    }
    if (q.startsWith("select * from requirements where org_id = $1 and external_id = $2")) {
      return state.requirements.filter((r) => r.org_id === params[0] && r.external_id === params[1]);
    }
    if (q.startsWith("select * from requirements where org_id = $1 and (id = $2 or requirement_code = $2 or external_id = $2)")) {
      return state.requirements.filter(
        (r) => r.org_id === params[0] && (r.id === params[1] || r.requirement_code === params[1] || r.external_id === params[1])
      );
    }
    if (q.startsWith("select * from requirements where org_id = $1 and (integration_id is not null or external_id is not null)")) {
      return state.requirements.filter((r) => r.org_id === params[0] && (r.integration_id || r.external_id));
    }
    if (q.startsWith("select * from projects where org_id = $1 and (project_code = $2 or id = $2)")) {
      return state.projects.filter((p) => p.org_id === params[0] && (p.project_code === params[1] || p.id === params[1]));
    }
    if (q.startsWith("select * from projects where org_id = $1 and project_code = 'prj-direct'")) {
      return state.projects.filter((p) => p.org_id === params[0] && p.project_code === "PRJ-DIRECT");
    }
    if (q.startsWith("insert into projects")) {
      const direct = q.includes("'direct requisitions (no project)'");
      const rec = direct
        ? { id: params[0], org_id: params[1], name: "Direct Requisitions (No Project)", project_code: "PRJ-DIRECT", site_address: params[2], town: "Nagercoil", status: "active" }
        : { id: params[0], org_id: params[1], name: params[2], project_code: params[3], site_address: params[4], town: "Nagercoil", status: "active" };
      state.projects.push(rec);
      return [rec];
    }
    if (q.startsWith("select m.*, s.name as subcat_name from materials m")) {
      if (q.includes("material_aliases")) return [];
      if (q.includes("lower(m.name) = lower($1)")) {
        return state.materials.filter((m) => String(m.name).toLowerCase() === String(params[0]).toLowerCase());
      }
      return state.materials
        .filter((m) => m.id === params[0] || m.material_code === params[0])
        .map((m) => ({
          ...m,
          subcat_name: state.material_subcategories.find((s) => s.id === m.subcategory_id)?.name || null,
        }));
    }
    if (q.startsWith("select s.*, sc.name as cat_name from services s")) return [];
    if (q.startsWith("insert into requirement_line_items")) {
      const rec = {
        id: params[0], requirement_id: params[1], material_id: params[2], service_id: params[3],
        material_name: params[4], subcategory_name: params[5], quantity: params[6], unit: params[7],
        spec_notes: params[8],
      };
      state.requirement_line_items.push(rec);
      return [rec];
    }
    if (q.startsWith("insert into rfqs")) {
      let rec;
      if (q.includes("parent_rfq_id")) {
        const withWindow = params.length === 11;
        rec = {
          id: params[0], org_id: params[1], requirement_id: params[2], rfq_number: params[3],
          revision: params[4], parent_rfq_id: params[5], title: params[6], status: "open",
          submission_deadline: params[7], delivery_address: params[8], instructions: params[9],
        };
        if (withWindow) rec.comparison_window_minutes = params[10];
      } else {
        const withWindow = params.length === 9;
        rec = {
          id: params[0], org_id: params[1], requirement_id: params[2], rfq_number: params[3],
          revision: 1, title: params[4], status: "open", submission_deadline: params[5],
          delivery_address: params[6], instructions: params[7],
        };
        if (withWindow) rec.comparison_window_minutes = params[8];
      }
      rec.created_at = nowIso();
      rec.updated_at = nowIso();
      state.rfqs.push(rec);
      return [rec];
    }
    if (q.startsWith("update rfqs set status = 'closed'")) {
      const r = state.rfqs.find((x) => x.id === params[0]);
      if (r) r.status = "closed";
      return r ? [r] : [];
    }
    if (q.startsWith("select * from rfqs where requirement_id = $1 order by revision desc")) {
      const rows = state.rfqs
        .filter((r) => r.requirement_id === params[0])
        .sort((a, b) => Number(b.revision || 1) - Number(a.revision || 1));
      return q.includes("limit 1") ? rows.slice(0, 1) : rows;
    }
    if (q.startsWith("select * from rfqs where org_id = $1 and (id = $2 or rfq_number = $2)")) {
      return state.rfqs.filter((r) => r.org_id === params[0] && (r.id === params[1] || r.rfq_number === params[1]));
    }
    if (q.startsWith("select * from quotes where (id = $1 or quote_number = $1) and rfq_id = $2")) {
      return state.quotes.filter((x) => (x.id === params[0] || x.quote_number === params[0]) && x.rfq_id === params[1]);
    }
    if (q.includes("from quotes q") && q.includes("where q.rfq_id = $1")) {
      return state.quotes
        .filter((x) => x.rfq_id === params[0] &&
          (!q.includes("q.created_at <= ($3::timestamptz at time zone 'utc')") ||
            Date.parse(x.created_at) <= Date.parse(params[2])))
        .map((x) => {
          const v = state.vendors.find((vv) => vv.id === x.vendor_id);
          const ext = state.external_vendor_references.find(
            (e) => e.org_id === params[1] && e.shadow_vendor_id === x.vendor_id
          );
          return { ...x, vendor_name: v?.name || "Supplier", vendor_town: v?.town || null, vendor_contact_person: v?.contact_person || null, vendor_phone: v?.phone || null, is_verified: v?.is_verified ?? false, external_vendor_ref: ext?.external_vendor_ref || null };
        });
    }
    if (q.startsWith("select id, po_number, status from purchase_orders where org_id = $1")) {
      return state.purchase_orders.filter(
        (po) => po.org_id === params[0] && (po.quote_id === params[1] || (po.rfq_id === params[2] && String(po.status).toLowerCase() !== "cancelled"))
      ).slice(0, 1);
    }
    if (q.startsWith("insert into rfq_line_items")) {
      state.rfq_line_items.push({ id: params[0], rfq_id: params[1], requirement_line_item_id: params[2] });
      return [];
    }
    if (q.startsWith("select requirement_line_item_id from rfq_line_items where rfq_id = $1")) {
      return state.rfq_line_items.filter((x) => x.rfq_id === params[0]).map((x) => ({ requirement_line_item_id: x.requirement_line_item_id }));
    }
    if (q.startsWith("select vendor_id, status from rfq_vendor_invitations where rfq_id = $1")) {
      return state.rfq_vendor_invitations.filter((x) => x.rfq_id === params[0]).map((x) => ({ vendor_id: x.vendor_id, status: x.status }));
    }
    if (q.startsWith("insert into rfq_vendor_invitations")) {
      const exists = state.rfq_vendor_invitations.some((x) => x.rfq_id === params[1] && x.vendor_id === params[2]);
      if (!exists) {
        state.rfq_vendor_invitations.push({ id: params[0], rfq_id: params[1], vendor_id: params[2], status: "invited", first_opened_at: null, first_responded_at: null, created_at: nowIso(), updated_at: nowIso() });
      }
      return [];
    }
    if (q.startsWith("select i.vendor_id, v.name as vendor_name")) {
      return state.rfq_vendor_invitations
        .filter((x) => x.rfq_id === params[0])
        .map((x) => {
          const v = state.vendors.find((vv) => vv.id === x.vendor_id);
          const ext = state.external_vendor_references.find((e) => e.org_id === params[1] && e.shadow_vendor_id === x.vendor_id);
          return { ...x, vendor_id: x.vendor_id, vendor_name: v?.name || "Supplier", external_vendor_ref: ext?.external_vendor_ref || null };
        });
    }
    if (q.startsWith("insert into active_rfq_line_item_claims")) {
      if (!state.active_rfq_line_item_claims.some((c) => c.requirement_line_item_id === params[0] && c.rfq_id === params[1])) {
        state.active_rfq_line_item_claims.push({ requirement_line_item_id: params[0], rfq_id: params[1] });
      }
      return [];
    }
    if (q.startsWith("delete from active_rfq_line_item_claims where rfq_id = $1")) {
      state.active_rfq_line_item_claims = state.active_rfq_line_item_claims.filter((c) => c.rfq_id !== params[0]);
      return [];
    }
    if (q.startsWith("insert into vendors")) {
      const rec = {
        id: params[0], org_id: null, name: params[1], phone: params[2], contact_person: params[1],
        town: "Nagercoil", is_verified: false, is_active: true, is_public_directory: false,
        verification_status: "unverified", created_at: nowIso(), updated_at: nowIso(),
      };
      state.vendors.push(rec);
      return [{ id: rec.id }];
    }
    if (q.startsWith("select * from external_vendor_references where org_id = $1 and external_vendor_ref = $2")) {
      return state.external_vendor_references.filter((e) => e.org_id === params[0] && e.external_vendor_ref === params[1]);
    }
    if (q.startsWith("insert into external_vendor_references")) {
      state.external_vendor_references.push({
        id: params[0], org_id: params[1], integration_id: params[2], external_vendor_ref: params[3],
        vendor_name: params[4], contact_hint: params[5], shadow_vendor_id: params[6],
      });
      return [];
    }
    if (q.startsWith("select external_vendor_ref from external_vendor_references where org_id = $1 and shadow_vendor_id = $2")) {
      return state.external_vendor_references
        .filter((e) => e.org_id === params[0] && e.shadow_vendor_id === params[1])
        .map((e) => ({ external_vendor_ref: e.external_vendor_ref }));
    }
    if (q.startsWith("select external_vendor_ref from external_vendor_references where shadow_vendor_id = $1 limit 1")) {
      return state.external_vendor_references
        .filter((e) => e.shadow_vendor_id === params[0])
        .slice(0, 1)
        .map((e) => ({ external_vendor_ref: e.external_vendor_ref }));
    }
    if (q.startsWith("select * from users where org_id = $1 order by created_at asc limit 1")) {
      return state.users.filter((u) => u.org_id === params[0]).slice(0, 1);
    }
    if (q.startsWith("select id from users where id = $1 and org_id = $2 and is_active = true")) {
      return state.users.filter((u) => u.id === params[0] && u.org_id === params[1] && u.is_active).map((u) => ({ id: u.id }));
    }
    if (q.startsWith("select id from users where org_id = $1 and is_active = true order by created_at asc limit 1")) {
      return state.users.filter((u) => u.org_id === params[0] && u.is_active).slice(0, 1).map((u) => ({ id: u.id }));
    }
    if (q.startsWith("update vendors set name = $1, contact_person = $2")) {
      const hasPhone = q.includes("phone = $3");
      const vendorId = q.includes("where id = $5") ? params[4] : hasPhone ? params[3] : params[2];
      const v = state.vendors.find((x) => x.id === vendorId);
      if (v) {
        v.name = params[0];
        v.contact_person = params[1];
        if (hasPhone) {
          if (v.phone !== params[2] && q.includes("whatsapp_opt_in = case")) v.whatsapp_opt_in = false;
          v.phone = params[2];
          const gstin = q.includes("where id = $5") ? params[3] : params[4];
          if (gstin) v.gstin = gstin;
        }
        v.updated_at = nowIso();
      }
      return v ? [v] : [];
    }
    if (q.startsWith("select i.id, i.org_id, i.provider, i.display_name, i.is_enabled, i.created_at, i.updated_at, o.name as builder_name from integrations i")) {
      return state.integrations.map((i) => ({
        ...i,
        builder_name: state.organizations.find((o) => o.id === i.org_id)?.name || null,
      }));
    }
    if (q.startsWith("update integrations set is_enabled = $2, updated_at = now() where id = $1")) {
      const intg = state.integrations.find((i) => i.id === params[0]);
      if (!intg) return [];
      intg.is_enabled = params[1];
      intg.updated_at = nowIso();
      return [{ ...intg }];
    }
    if (q.startsWith("select id, org_id, integration_id, is_active, revoked_at, last_used_at, key_label, key_prefix, created_at from integration_credentials order by created_at desc")) {
      return [...state.integration_credentials]
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .map((c) => ({
          id: c.id, org_id: c.org_id, integration_id: c.integration_id, is_active: c.is_active,
          revoked_at: c.revoked_at || null, last_used_at: c.last_used_at || null,
          key_label: c.key_label || null, key_prefix: c.key_prefix || null, created_at: c.created_at,
        }));
    }
    if (q.startsWith("select id, org_id, integration_id, is_active, revoked_at, last_used_at, created_at from integration_credentials order by created_at desc")) {
      return [...state.integration_credentials].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    }
    if (q.startsWith("select id, org_id, integration_id, url, is_enabled, subscribed_events, secret_prefix, last_verified_at, created_at, updated_at from webhook_endpoints order by created_at desc")) {
      return [...state.webhook_endpoints]
        .sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")))
        .map((ep) => ({
          id: ep.id, org_id: ep.org_id, integration_id: ep.integration_id, url: ep.url || null,
          is_enabled: ep.is_enabled, subscribed_events: ep.subscribed_events || null,
          secret_prefix: ep.secret_prefix || null, last_verified_at: ep.last_verified_at || null,
          created_at: ep.created_at, updated_at: ep.updated_at,
        }));
    }
    if (q.startsWith("select id, org_id, integration_id, is_enabled, created_at, updated_at from webhook_endpoints order by created_at desc")) {
      return [...state.webhook_endpoints].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    }
    if (q.startsWith("select id, org_id, integration_id, webhook_endpoint_id, event_id, event_type, entity_type, entity_id, status, attempt_count, last_http_status, last_error, next_retry_at, delivered_at, created_at from webhook_deliveries order by created_at desc limit 1000")) {
      return [...state.webhook_deliveries].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    }
    if (q.startsWith("select id, org_id, integration_id, status, delivered_at, created_at from webhook_deliveries order by created_at desc limit 500")) {
      return [...state.webhook_deliveries].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    }
    if (q.startsWith("select id, org_id, integration_id, rfq_id, event_type, scheduled_for, status, dispatched_at, attempts, last_error, created_at from webhook_scheduled_jobs order by scheduled_for desc limit 1000")) {
      return [...state.webhook_scheduled_jobs].sort((a, b) => String(b.scheduled_for || "").localeCompare(String(a.scheduled_for || "")));
    }
    if (q.startsWith("select id, channel, template_name, status, recipient, created_at from notification_logs order by created_at desc limit 500")) {
      return [...state.notification_logs].sort((a, b) => String(b.created_at || "").localeCompare(String(a.created_at || "")));
    }
    if (q.startsWith("select name, contact_person from vendors where id = $1") || q.startsWith("select name from vendors where id = $1") || q.startsWith("select id from vendors where id = $1 and is_active = true and is_public_directory = true")) {
      return state.vendors.filter((v) => v.id === params[0]).map((v) => ({ id: v.id, name: v.name, contact_person: v.contact_person || null }));
    }
    throw new Error(`Unhandled mock SQL query: ${rawQuery}`);
  }

  return { state, sql };
}

let activeMockDb = createMockDb();
const realNeon = require(path.join(TMP_COMPILED_DIR, "lib", "neon.js"));
const patchedNeon = {
  ...realNeon,
  dbConfigured: () => true,
  // Route behavior unit tests mock the DB. The PostgreSQL test suite exercises
  // the real same-connection transaction helper, including rollback/concurrency.
  withSqlTransaction: async (work) => work(),
  afterSqlCommit: async (callback) => { await callback(); },
  sql: async (query, params) => activeMockDb.sql(query, params),
  sqlOne: async (query, params) => {
    const rows = await activeMockDb.sql(query, params);
    return rows.length > 0 ? rows[0] : null;
  },
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/neon") return patchedNeon;
  if (request.startsWith("@/lib/")) {
    const moduleName = request.slice("@/lib/".length);
    assert.match(moduleName, /^[A-Za-z0-9_-]+$/, "Unexpected test alias");
    const target = path.join(TMP_COMPILED_DIR, "lib", moduleName + ".js");
    assert.ok(fs.existsSync(target), `Missing compiled test module: ${request}`);
    return require(target);
  }
  if (request === "next/server") {
    return {
      NextRequest: globalThis.Request,
      NextResponse: class MockNextResponse extends globalThis.Response {
        static json(data, init = {}) {
          return new Response(JSON.stringify(data), {
            status: init.status || 200,
            headers: { "content-type": "application/json", ...(init.headers || {}) },
          });
        }
      },
    };
  }
  return origLoad.apply(this, arguments);
};

const serverAuth = require(path.join(TMP_COMPILED_DIR, "lib", "server-auth.js"));
const integrationsLib = require(path.join(TMP_COMPILED_DIR, "lib", "integrations.js"));
const shortLinkLib = require(path.join(TMP_COMPILED_DIR, "lib", "rfq-short-link.js"));
const siteUrlLib = require(path.join(TMP_COMPILED_DIR, "lib", "site-url.js"));
const routeMod = require(path.join(TMP_COMPILED_DIR, "app", "api", "v1", "[...path]", "route.js"));

async function callRoute(method, urlPath, { body = null, token = null, apiKey = null, headers: extraHeaders = {} } = {}) {
  const cleanPath = urlPath.replace(/^\/api\/v1\//, "").split("?")[0].split("/").filter(Boolean);
  const headers = { "content-type": "application/json", ...extraHeaders };
  if (token) headers["authorization"] = `Bearer ${token}`;
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  const req = new Request(`http://localhost:3000${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await routeMod[method](req, { params: Promise.resolve({ path: cleanPath }) });
  const text = await res.text();
  let jsonBody = null;
  try {
    jsonBody = JSON.parse(text);
  } catch {
    jsonBody = text;
  }
  return { status: res.status, body: jsonBody, raw: text, headers: res.headers };
}

function sampleQuoteBody(rfqId, extra = {}) {
  return {
    rfq_id: rfqId,
    delivery_paise: 100000,
    items: [
      {
        material_name: "OPC 53 Cement",
        requirement_line_item_id: "rli_1",
        quantity: 100,
        unit: "Bags",
        unit_price_paise: 38000,
        tax_rate_bps: 1800,
      },
    ],
    ...extra,
  };
}

function withEnv(overrides, fn) {
  const keys = Object.keys(overrides);
  const saved = {};
  for (const k of keys) {
    saved[k] = process.env[k];
    if (overrides[k] === undefined) delete process.env[k];
    else process.env[k] = overrides[k];
  }
  try {
    return fn();
  } finally {
    for (const k of keys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
}

const URL_ENV_KEYS = [
  "PUBLIC_APP_URL",
  "NEXT_PUBLIC_APP_URL",
  "VERCEL",
  "VERCEL_ENV",
  "VERCEL_URL",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "PORT",
];
const clearUrlEnv = () => Object.fromEntries(URL_ENV_KEYS.map((k) => [k, undefined]));

function sha256Hex(value) {
  return crypto.createHash("sha256").update(value, "utf8").digest("hex");
}

function freshBuilderToken(overrides = {}) {
  activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
  return serverAuth.signToken({
    sub: "usr_buyer",
    role: "buyer",
    org_id: "org_builder",
    email: "buyer@kbuilders.in",
    ...overrides,
  });
}

async function issueBuilderKey(token, label = "test") {
  const res = await callRoute("POST", "/api/v1/integrations/api-keys", { token, body: { label } });
  assert.equal(res.status, 200, JSON.stringify(res.body));
  return res.body;
}

function inboundRequirementBody(overrides = {}) {
  return {
    builder_reference: "ER-IND-1042",
    title: "Cement and steel indent",
    project: { code: "PRJ-001", name: "Vadasery Complex" },
    delivery_location: "Vadasery, Nagercoil",
    required_by: "2027-12-20",
    submission_deadline: "2027-12-18",
    items: [
      { material: "OPC 53 Cement", quantity: 100, unit: "Bags", specifications: "Fresh stock" },
    ],
    external_vendors: [
      { vendor_ref: "V-77", name: "Local Supplier", contact_hint: "9842100099" },
    ],
    ...overrides,
  };
}

function seedQuoteForRfq1({ id = "qte_low", quoteNumber = "QTE-NGL-2026-0001", subtotal, tax, delivery, total }) {
  activeMockDb.state.quotes.push({
    id,
    rfq_id: "rfq_1",
    vendor_id: "vnd_a",
    quote_number: quoteNumber,
    status: "submitted",
    subtotal_paise: subtotal,
    tax_paise: tax,
    delivery_paise: delivery,
    total_paise: total,
    payment_terms: "50% advance",
    notes: null,
    created_at: "2026-12-02T10:10:00Z",
    updated_at: "2026-12-02T10:10:00Z",
  });
  activeMockDb.state.quote_line_items.push({
    id: `qli_${id}`,
    quote_id: id,
    requirement_line_item_id: "rli_1",
    material_name: "OPC 53 Cement",
    quantity: 100,
    unit: "Bags",
    unit_price_paise: subtotal / 100,
    tax_rate_bps: 1800,
    tax_basis_paise: subtotal,
    tax_source: "vendor_declared",
    tax_notes: null,
    tax_paise: tax,
    total_paise: subtotal + tax,
  });
}

describe("Builder integration exchange (domain config, keys, inbound RFQs, webhooks, selection)", () => {
  after(() => {
    integrationsLib.setWebhookPostTransport();
    delete process.env.CRON_SECRET;
  });

  it("resolves the canonical origin without trusting forwarded hosts or guessing domains", () => {
    withEnv({ ...clearUrlEnv(), NODE_ENV: "test" }, () => {
      assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), "http://localhost:3000/api/v1");
      assert.equal(siteUrlLib.getApiBaseUrlDisplay().status, "local");
    });

    withEnv({ ...clearUrlEnv(), NODE_ENV: "test", PUBLIC_APP_URL: "builder.example.com" }, () => {
      assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), "https://builder.example.com/api/v1");
      assert.equal(siteUrlLib.getPublicBaseUrl(), "https://builder.example.com");
    });

    withEnv({ ...clearUrlEnv(), NODE_ENV: "test", PUBLIC_APP_URL: "javascript:alert(1)" }, () => {
      assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), "http://localhost:3000/api/v1");
    });

    withEnv(
      { ...clearUrlEnv(), NODE_ENV: "production", PUBLIC_APP_URL: "http://localhost:3000" },
      () => {
        assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), null);
        assert.equal(siteUrlLib.getApiBaseUrlDisplay().status, "unconfigured");
      }
    );

    withEnv(
      {
        ...clearUrlEnv(),
        NODE_ENV: "test",
        VERCEL: "1",
        VERCEL_ENV: "production",
        VERCEL_PROJECT_PRODUCTION_URL: "nanjil-prod.vercel.app",
      },
      () => {
        assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), "https://nanjil-prod.vercel.app/api/v1");
        assert.equal(siteUrlLib.getApiBaseUrlDisplay().status, "configured");
      }
    );

    withEnv(
      {
        ...clearUrlEnv(),
        NODE_ENV: "test",
        VERCEL: "1",
        VERCEL_ENV: "preview",
        VERCEL_URL: "nanjil-git-feature.vercel.app",
      },
      () => {
        assert.equal(siteUrlLib.getApiBaseUrlDisplay().status, "preview");
        assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), "https://nanjil-git-feature.vercel.app/api/v1");
      }
    );

    withEnv(
      { ...clearUrlEnv(), NODE_ENV: "test", VERCEL: "1", VERCEL_ENV: "production" },
      () => {
        assert.equal(siteUrlLib.getCanonicalApiBaseUrl(), null);
      }
    );
  });

  it("defaults the quotation window to 60 minutes and honours per-RFQ overrides", () => {
    assert.equal(integrationsLib.resolveComparisonWindowMinutes({ comparison_window_minutes: 30 }), 30);
    assert.equal(integrationsLib.resolveComparisonWindowMinutes({}), 60);
    assert.equal(integrationsLib.resolveComparisonWindowMinutes({ comparison_window_minutes: 30 }, { comparison_window_minutes: 0 }), 0);
    assert.equal(integrationsLib.resolveComparisonWindowMinutes({ comparison_window_minutes: 30 }, { comparison_window_minutes: 45 }), 45);
    assert.equal(integrationsLib.resolveComparisonWindowMinutes({ comparison_window_minutes: 5000 }), 1440);
    assert.equal(integrationsLib.resolveComparisonWindowMinutes({ comparison_window_minutes: 30 }, { comparison_window_minutes: 5000 }), 1440);
  });

  it("issues hash-only per-organisation API keys with regenerate/revoke and portal config", async () => {
    const token = freshBuilderToken();
    const created = await issueBuilderKey(token, "workshop builder");

    assert.ok(created.api_key.startsWith("nb_test_"), "non-production prefix expected");
    assert.equal(created.api_key.startsWith("nb_live_"), false);
    assert.ok(created.key_prefix && created.api_key.startsWith(created.key_prefix));

    const cred = activeMockDb.state.integration_credentials.find((c) => c.id === created.id);
    assert.equal(cred.api_key_hash, sha256Hex(created.api_key));
    assert.equal(cred.secret_key, "[bearer_hashed_only]");
    assert.equal(JSON.stringify(activeMockDb.state).includes(created.api_key), false, "raw key must never be stored");
    assert.equal(activeMockDb.state.integrations.length, 1);
    assert.equal(activeMockDb.state.integrations[0].comparison_window_minutes, 60);

    const config = await callRoute("GET", "/api/v1/integrations/config", { token });
    assert.equal(config.status, 200);
    assert.equal(config.body.integration.comparison_window_minutes, 60);
    assert.equal(config.body.integration.default_comparison_window_minutes, 60);
    assert.equal(config.body.api.inbound_endpoints.length, 7);
    assert.ok(config.body.api.inbound_endpoints.some(e=>e.method==="GET" && e.path==="/integrations/auth-check"));
    assert.ok(String(config.body.api.api_base_url).endsWith("/api/v1"));
    assert.equal(config.body.api_keys.length, 1);
    assert.equal(config.body.api_keys[0].key_prefix, created.key_prefix);
    assert.equal(
      config.body.api_keys[0].api_key,
      null,
      "full API key is never re-exposed after creation; regenerate if lost"
    );
    assert.equal(
      JSON.stringify(config.body).includes(created.api_key),
      false,
      "config response must never contain the raw API key"
    );

    const invalid = await callRoute("GET", "/api/v1/integrations/requirements/ER-X", {
      apiKey: "nb_test_this_key_is_not_registered_anywhere",
    });
    assert.equal(invalid.status, 401);

    const rotated = await callRoute("POST", `/api/v1/integrations/api-keys/${created.id}/regenerate`, { token });
    assert.equal(rotated.status, 200);
    assert.notEqual(rotated.body.api_key, created.api_key);
    assert.equal(rotated.body.replaced_key_id, created.id);
    assert.equal(rotated.body.replaced_key_revoked, true);
    assert.equal(rotated.body.label, created.label);
    const replay = await callRoute("POST", `/api/v1/integrations/api-keys/${created.id}/regenerate`, { token });
    assert.equal(replay.status, 409);
    assert.equal(activeMockDb.state.integration_credentials.filter(c => c.is_active).length, 1);

    const oldKey = await callRoute("GET", "/api/v1/integrations/requirements/ER-X", { apiKey: created.api_key });
    assert.equal(oldKey.status, 401);
    const newKey = await callRoute("GET", "/api/v1/integrations/requirements/ER-X", { apiKey: rotated.body.api_key });
    assert.equal(newKey.status, 404, "new key authenticates, unknown reference is a scoped 404");

    const revoked = await callRoute("POST", `/api/v1/integrations/api-keys/${rotated.body.id}/revoke`, { token });
    assert.equal(revoked.status, 200);
    assert.equal(revoked.body.status, "revoked");
    assert.equal(
      (await callRoute("GET", "/api/v1/integrations/requirements/ER-X", { apiKey: rotated.body.api_key })).status,
      401
    );
    const revokedConfig = await callRoute("GET", "/api/v1/integrations/config", { token });
    const revokedEntry = revokedConfig.body.api_keys.find((k) => k.id === rotated.body.id);
    assert.equal(revokedEntry.api_key, null, "revoked keys never expose key material");
  });

  it("sends incremental digest updates and a complete final comparison even when the final delta is empty", async () => {
    const token = freshBuilderToken();
    await issueBuilderKey(token);
    const cfg = await callRoute("PUT", "/api/v1/integrations/webhook", {
      token, body: { url: "https://example.com/hooks/final-snapshot", subscribed_events: ["rfq.comparison_ready"] },
    });
    assert.equal(cfg.status, 200);
    const state = activeMockDb.state;
    const rfq = state.rfqs.find(r => r.id === "rfq_1");
    rfq.collection_generation = 1;
    state.requirement_line_items.find(r => r.id === "rli_1").external_item_id = "AMAL-CEMENT";
    // Start off the wall-clock boundary; A, B, A revised. A late revision must
    // not displace A's eligible latest revision in the final snapshot.
    const issued = Date.parse("2026-12-02T09:02:00Z");
    const at = minutes => new Date(issued + minutes * 60_000).toISOString();
    const add = (id, vendor, revision, mins, total) => {
      seedQuoteForRfq1({ id, quoteNumber: "QTE-" + id, subtotal: total, tax: 0, delivery: 0, total });
      const quote = state.quotes.find(q => q.id === id);
      Object.assign(quote, { vendor_id: vendor, revision_number: revision, created_at: at(mins) });
    };
    add("a1", "vnd_a", 1, 5, 400000);
    add("b1", "vnd_b", 1, 20, 300000);
    add("a2", "vnd_a", 2, 35, 350000);
    add("a3_late", "vnd_a", 3, 62, 100000);
    state.rfq_digest_checkpoints = [];
    const stages = [
      ["15", 15, ["a1"], 1, 0, 1, "a1", 5],
      ["30", 30, ["b1"], 1, 0, 2, "b1", 20],
      ["45", 45, ["a2"], 0, 1, 3, "a2", 35],
      ["final", 60, [], 0, 0, 3, "a2", 35],
    ];
    for (const [stage, mins, ids, n, revised, count, cursor, cursorMin] of stages) {
      const id = "whj_digest_rfq_1_g1_" + stage;
      state.rfq_digest_checkpoints.push({
        id: "cp_" + stage, job_id: id, rfq_id: rfq.id, org_id: rfq.org_id,
        generation: 1, stage, status: "scheduled", scheduled_for: at(mins),
        test_digest: { stage, generation: 1, quote_ids: ids, new_count: n,
          revised_count: revised, cumulative_count: count, cursor: { created_at: at(cursorMin), quote_id: cursor } },
      });
      state.webhook_scheduled_jobs.push({ id, org_id: rfq.org_id,
        integration_id: state.integrations[0].id, rfq_id: rfq.id,
        event_type: "rfq.comparison_ready", status: "pending",
        scheduled_for: stage === "final" ? at(mins + 5) : at(mins), delivery_ids_json: null });
    }
    // Manual force must not deliver a checkpoint before its fixed cutoff.
    const futureId = "whj_digest_rfq_1_g1_future";
    state.rfq_digest_checkpoints.push({ id: "cp_future", job_id: futureId, rfq_id: rfq.id,
      generation: 1, status: "scheduled", scheduled_for: "2099-01-01T00:00:00Z" });
    state.webhook_scheduled_jobs.push({ id: futureId, org_id: rfq.org_id, rfq_id: rfq.id,
      integration_id: state.integrations[0].id, status: "pending", event_type: "rfq.comparison_ready",
      scheduled_for: at(60) });
    const captured = [];
    integrationsLib.setWebhookPostTransport(async (_url, bytes, headers) => {
      const payload = JSON.parse(bytes.toString("utf8"));
      assert.equal(headers["X-Nanjil-Signature"], integrationsLib.signWebhookPayload(cfg.body.signing_secret,
        Number(headers["X-Nanjil-Timestamp"]), bytes));
      captured.push(payload);
      return { status: 200, body: "ok" };
    });
    try {
      const response = await callRoute("POST", "/api/v1/integrations/webhooks/dispatch-due", { token, body: { force: true } });
      assert.equal(response.status, 200, JSON.stringify(response.body));
      assert.equal(response.body.dispatched_count, 4);
      assert.deepEqual(captured.map(p => p.comparison_scope), ["delta", "delta", "delta", "final_snapshot"]);
      assert.deepEqual(captured.slice(0, 3).map(p => p.comparison.comparison_matrix.map(q => q.quote_id)), [["a1"], ["b1"], ["a2"]]);
      const final = captured[3];
      assert.equal(final.comparison_cutoff, at(60), "backoff must not extend submission cutoff");
      assert.deepEqual(final.digest.quote_ids, [], "the final cursor remains an empty delta");
      assert.equal(final.digest.cumulative_count, 3);
      assert.equal(final.comparison.quotes_count, 2);
      assert.deepEqual(final.comparison.comparison_matrix.map(q => q.quote_id), ["b1", "a2"]);
      assert.ok(final.comparison.comparison_matrix.every(q => q.is_latest_revision && !q.is_superseded));
      assert.ok(final.comparison.comparison_matrix.every(q => q.items[0].external_item_id === "AMAL-CEMENT"));
      assert.equal(final.comparison.recommendation.recommended_quote_id, "b1");
      assert.equal(state.webhook_scheduled_jobs.find(j => j.id === futureId).status, "pending");
      const replay = await callRoute("POST", "/api/v1/integrations/webhooks/dispatch-due", { token, body: { force: true } });
      assert.equal(replay.body.dispatched_count, 0);
      assert.equal(captured.length, 4);
    } finally {
      integrationsLib.setWebhookPostTransport(null);
    }
  });

  it("creates RFQs from builder requirements with idempotency, duplicate prevention and org isolation", async () => {
    const token = freshBuilderToken();
    const created = await issueBuilderKey(token);
    const body = inboundRequirementBody();

    const noIdem = await callRoute("POST", "/api/v1/integrations/requirements", { apiKey: created.api_key, body });
    assert.equal(noIdem.status, 422);
    const noRef = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body: { ...body, builder_reference: "" },
      headers: { "idempotency-key": "idem-noref" },
    });
    assert.equal(noRef.status, 422);
    const badQty = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body: { ...body, builder_reference: "ER-BAD-QTY", items: [{ material: "OPC 53 Cement", quantity: 0, unit: "Bags" }] },
      headers: { "idempotency-key": "idem-badqty" },
    });
    assert.equal(badQty.status, 422);
    const fractionalQty = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body: { ...body, builder_reference: "ER-FRAC-QTY", items: [{ material: "OPC 53 Cement", quantity: 12.5, unit: "Bags" }] },
      headers: { "idempotency-key": "idem-fracqty" },
    });
    assert.equal(fractionalQty.status, 422, "fractional quantity must be rejected rather than silently rounded");
    assert.match(String(fractionalQty.body.detail || ""), /whole number/i);

    const first = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body,
      headers: { "idempotency-key": "idem-1" },
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.match(first.body.nanjil_requirement_id, /^REQ-\d{8}-\d{3}$/);
    assert.match(first.body.nanjil_rfq_id, /^RFQ-NGL-\d{4}-\d{4}$/);
    assert.equal(first.body.status, "rfq_created");
    assert.equal(first.body.invited_vendors_count, 1);
    assert.equal(first.body.external_po_id, "ER-IND-1042");
    assert.deepEqual(first.body.unmapped_fields, []);
    const importedLine = activeMockDb.state.requirement_line_items.find((li) => li.requirement_id === first.body.requirement_id);
    assert.equal(Number(importedLine.quantity), 100, "incoming quantity must be stored without rounding");
    assert.equal(importedLine.unit, "Bags", "incoming unit must be preserved exactly");

    const reqRow = activeMockDb.state.requirements.find((r) => r.id === first.body.requirement_id);
    assert.equal(reqRow.external_id, "ER-IND-1042");
    assert.equal(reqRow.source, "generic");
    assert.equal(reqRow.status, "rfq_created");
    const rfqRow = activeMockDb.state.rfqs.find((r) => r.id === first.body.rfq_id);
    assert.equal(rfqRow.comparison_window_minutes, undefined, "no override means the 60-minute default applies");
    assert.equal(activeMockDb.state.webhook_scheduled_jobs.length, 1);
    const job = activeMockDb.state.webhook_scheduled_jobs[0];
    const deltaMin = (new Date(job.scheduled_for).getTime() - Date.now()) / 60_000;
    assert.ok(deltaMin > 59 && deltaMin <= 61, `expected a ~60 minute window, got ${deltaMin}`);
    assert.equal(activeMockDb.state.external_vendor_references.length, 1);

    const rfqCount = activeMockDb.state.rfqs.length;
    const replay = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body,
      headers: { "idempotency-key": "idem-1" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.equal(replay.body.rfq_id, first.body.rfq_id);
    assert.equal(activeMockDb.state.rfqs.length, rfqCount, "replay must not create another RFQ");

    const mismatch = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body: { ...body, title: "Changed title" },
      headers: { "idempotency-key": "idem-1" },
    });
    assert.equal(mismatch.status, 409);

    const dupRef = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body,
      headers: { "idempotency-key": "idem-2" },
    });
    assert.equal(dupRef.status, 409);
    assert.equal(dupRef.body.duplicate, true);
    assert.equal(activeMockDb.state.rfqs.length, rfqCount);

    const withOverride = await callRoute("POST", "/api/v1/integrations/requirements", {
      apiKey: created.api_key,
      body: {
        ...inboundRequirementBody({
          builder_reference: "ER-IND-1043",
          external_po_id: "PO-EXT-777",
          external_project_id: "ERP-PRJ-45",
          comparison_window_minutes: 45,
        }),
        unmapped_erp_flag: "kept-in-payload-report",
      },
      headers: { "idempotency-key": "idem-3" },
    });
    assert.equal(withOverride.status, 200);
    assert.equal(withOverride.body.external_po_id, "PO-EXT-777");
    assert.equal(withOverride.body.external_project_id, "ERP-PRJ-45");
    assert.deepEqual(withOverride.body.unmapped_fields, ["unmapped_erp_flag"]);
    const overrideRfq = activeMockDb.state.rfqs.find((r) => r.id === withOverride.body.rfq_id);
    assert.equal(overrideRfq.comparison_window_minutes, 45);
    const overrideJob = activeMockDb.state.webhook_scheduled_jobs.find((j) => j.rfq_id === overrideRfq.id);
    assert.ok(overrideJob);
    const overrideDelta = (new Date(overrideJob.scheduled_for).getTime() - Date.now()) / 60_000;
    assert.ok(overrideDelta > 44 && overrideDelta <= 46);

    // Another builder organisation's key must never see this requirement.
    const otherIntegrationId = "int_other_builder";
    const otherRaw = "nb_test_other_org_secret_key_0123456789";
    activeMockDb.state.integrations.push({
      id: otherIntegrationId, org_id: "org_va", provider: "generic", display_name: "Other",
      is_enabled: true, comparison_window_minutes: 30, created_at: "2026-12-01T00:00:00Z",
    });
    activeMockDb.state.integration_credentials.push({
      id: "icr_other", org_id: "org_va", integration_id: otherIntegrationId, integration_name: "generic",
      client_id: "key_other", secret_key: "[bearer_hashed_only]", key_prefix: "nb_test_other_",
      api_key_hash: sha256Hex(otherRaw), is_active: true, revoked_at: null,
    });
    const crossOrg = await callRoute("GET", `/api/v1/integrations/requirements/${first.body.nanjil_requirement_id}`, {
      apiKey: otherRaw,
    });
    assert.equal(crossOrg.status, 403);
    const ownRead = await callRoute("GET", `/api/v1/integrations/requirements/${first.body.nanjil_requirement_id}`, {
      apiKey: created.api_key,
    });
    assert.equal(ownRead.status, 200);
    assert.equal(ownRead.body.requirement_id, first.body.requirement_id);
  });

  it("maps same-name AMAL lines through create, RFQ revisions, quote revisions and signed webhooks", async () => {
    const token = freshBuilderToken();
    const { api_key: apiKey } = await issueBuilderKey(token);
    const authCheck = await callRoute("GET", "/api/v1/integrations/auth-check", {apiKey});
    assert.equal(authCheck.status,200);
    assert.equal(authCheck.body.organization_id,"org_builder");
    assert.equal(authCheck.body.status,"authenticated");
    assert.equal((await callRoute("GET","/api/v1/integrations/auth-check",{apiKey:"invalid_test_token_12345"})).status,401);
    const config = await callRoute("PUT", "/api/v1/integrations/webhook", {
      token, body: { url: "https://example.com/hooks/amal-items", subscribed_events: ["rfq.created", "quote.received"] },
    });
    assert.equal(config.status, 200);
    const events = [];
    integrationsLib.setWebhookPostTransport(async (url, raw, headers) => {
      events.push(JSON.parse(raw.toString("utf8")));
      return { status: 200, body: "ok" };
    });
    try {
      const body = { ...inboundRequirementBody(), builder_reference: "AMAL-MAPPED", items: [
        { external_item_id: "AMAL-01", material: "OPC 53 Cement", quantity: 2, unit: "Bags" },
        { external_item_id: "AMAL-02", material: "OPC 53 Cement", quantity: 3, unit: "Bags" },
      ] };
      const create = async (payload, key) => callRoute("POST", "/api/v1/integrations/requirements", { apiKey, body: payload, headers: { "idempotency-key": key } });
      const bad = await create({...body, items: [body.items[0], body.items[0]]}, "invalid-items");
      assert.equal(bad.status, 422);
      const missing = await create({...body, items: [body.items[0], {...body.items[1], external_item_id: null}]}, "missing-items");
      assert.equal(missing.status, 422);
      const first = await create(body, "mapped-items");
      assert.equal(first.status, 200, JSON.stringify(first.body));
      const share = new URL(first.body.rfq_share_url);
      assert.match(share.pathname, /^\/q\/[A-Za-z0-9_-]{21}[AQgw]$/);
      assert.equal(share.search, "");
      assert.equal(events.find(x=>x.event==="rfq.created").rfq_share_url, first.body.rfq_share_url);
      assert.equal(events.find(x=>x.event==="rfq.created").submission_closes_at, first.body.submission_closes_at);
      const shortCode = share.pathname.slice(3);
      const shareRfq = activeMockDb.state.rfqs.find(x=>x.id===first.body.rfq_id);
      assert.ok(shortLinkLib.matchesRfqShareCode(shortCode, shareRfq));
      assert.equal(shareRfq.share_code_hash, sha256Hex(shortCode));
      assert.notEqual(shareRfq.share_code_hash, shortCode);
      assert.equal((await shortLinkLib.lookupRfqShortShare(shortCode)).id, first.body.rfq_id);
      assert.equal((await create(body,"mapped-items")).body.rfq_share_url, first.body.rfq_share_url);
      assert.equal((await callRoute("GET",`/api/v1/integrations/rfqs/${first.body.rfq_id}`,{apiKey})).body.rfq_share_url, first.body.rfq_share_url);
      assert.equal(await shortLinkLib.lookupRfqShortShare("malformed"), null);
      assert.equal(await shortLinkLib.lookupRfqShortShare(crypto.randomBytes(16).toString("base64url")), null);
      const originalKey = process.env.RFQ_INVITE_SECRET;
      try {
        process.env.RFQ_INVITE_SECRET = "isolated-test-rotated-signing-key-32-chars";
        assert.equal(await shortLinkLib.lookupRfqShortShare(shortCode), null, "Key rotation invalidates stored digest");
      } finally { process.env.RFQ_INVITE_SECRET = originalKey; }
      const oldToken = serverAuth.signRfqShareToken(shareRfq.id, shareRfq.org_id);
      assert.ok(serverAuth.verifyRfqShareToken(oldToken, shareRfq.id, shareRfq.org_id), "Legacy signed links remain valid");

      const ids = rows => Object.fromEntries(rows.map(x => [x.external_item_id, x]));
      assert.deepEqual(Object.keys(ids(first.body.items)), ["AMAL-01","AMAL-02"]);
      const original = ids(first.body.items);
      assert.notEqual(original["AMAL-01"].requirement_line_item_id, original["AMAL-02"].requirement_line_item_id);
      assert.deepEqual((await create(body,"mapped-items")).body.items, first.body.items);
      assert.equal((await create({...body, items: [...body.items].reverse()}, "mapped-items")).status,409);
      const revise = (rfq, items) => callRoute("POST", `/api/v1/integrations/rfqs/${rfq}/revise`, {apiKey, body: {items}});
      const lost = await revise(first.body.rfq_id, [{...body.items[0], external_item_id: null}]);
      assert.equal(lost.status,422);
      const reused = await revise(first.body.rfq_id, []);
      assert.equal(reused.status,200,JSON.stringify(reused.body));
      const reusedIds = ids(reused.body.items);
      assert.equal(reusedIds["AMAL-01"].requirement_line_item_id,original["AMAL-01"].requirement_line_item_id);
      assert.notEqual(reusedIds["AMAL-01"].rfq_line_item_id,original["AMAL-01"].rfq_line_item_id);
      const revised = await revise(reused.body.rfq_id,[{...body.items[1], quantity: 4},body.items[0]]);
      assert.equal(revised.status,200,JSON.stringify(revised.body));
      const current = ids(revised.body.items);
      assert.equal(current["AMAL-02"].quantity,4);
      assert.notEqual(current["AMAL-02"].requirement_line_item_id,original["AMAL-02"].requirement_line_item_id);
      const history = await callRoute("GET", `/api/v1/integrations/rfqs/${first.body.rfq_id}`, {apiKey});
      assert.equal(ids(history.body.items)["AMAL-02"].quantity,3);
      const read = await callRoute("GET", `/api/v1/integrations/rfqs/${revised.body.rfq_id}`,{apiKey});
      assert.equal(read.status,200);
      assert.deepEqual(ids(read.body.items),current);
      const inviteToken = new URL("https://example.com"+read.body.quote_links[0].signed_path).searchParams.get("t");
      assert.ok(inviteToken);
      const makeQuote = rate => ({rfq_id: revised.body.rfq_id, invite_token: inviteToken, business_name: "Synthetic AMAL Supplier", contact_person: "Test Supplier", phone: "9876543210", gstin: "33AAAAA0000A1Z5", delivery_timeline: "3 days", payment_terms: "Net 20", items: revised.body.items.map(x => ({requirement_line_item_id:x.requirement_line_item_id, material_name:x.material, quantity:x.quantity, unit:x.unit, unit_price_paise:rate,tax_rate_bps:1800,external_item_id:"IGNORED-VENDOR-INPUT"}))});
      const q1 = await callRoute("POST","/api/v1/procurement/quotes",{body:makeQuote(10003)});
      assert.equal(q1.status,200,JSON.stringify(q1.body));
      const q2 = await callRoute("POST","/api/v1/procurement/quotes",{body:makeQuote(10000)});
      assert.equal(q2.status,200,JSON.stringify(q2.body));
      const cmp = await callRoute("GET",`/api/v1/integrations/rfqs/${revised.body.rfq_id}/quotes`,{apiKey});
      assert.equal(cmp.status,200,JSON.stringify(cmp.body));
      assert.equal(cmp.body.comparison_matrix.length,2);
      for(const q of cmp.body.comparison_matrix){
        assert.deepEqual(Object.keys(ids(q.items)).sort(),["AMAL-01","AMAL-02"]);
        for(const line of q.items) assert.equal(line.rfq_line_item_id,current[line.external_item_id].rfq_line_item_id);
      }
      const latest = cmp.body.comparison_matrix.find(q => q.is_latest_revision);
      assert.equal(latest.quote_id,q2.body.quote_id);
      assert.equal(latest.previous_quote_id,q1.body.quote_id);
      const quoteEvents = events.filter(x => x.event === "quote.received");
      assert.equal(quoteEvents.length,2);
      assert.equal(quoteEvents[1].quote.revision_number,2);
      for(const ev of quoteEvents) assert.deepEqual(Object.keys(ids(ev.quote.items)).sort(),["AMAL-01","AMAL-02"]);
      assert.deepEqual(Object.keys(ids(events.find(x => x.event === "rfq.created").items)),["AMAL-01","AMAL-02"]);
      const activity = await callRoute("GET", "/api/v1/integrations/activity/"+revised.body.rfq_id,{token});
      assert.equal(activity.status,200,JSON.stringify(activity.body));
      assert.equal(activity.body.quotes.length,2);
      assert.equal(activity.body.items.length,2);
      assert.ok(activity.body.deliveries.some(d=>d.event_type==="rfq.created" && d.included_share_link && d.status==="delivered"));
      assert.ok(activity.body.deliveries.some(d=>d.event_type==="quote.received" && d.status==="delivered"));
      assert.equal((await callRoute("GET","/api/v1/integrations/activity/"+revised.body.rfq_id,{apiKey})).status,401);
      assert.equal((await callRoute("GET","/api/v1/integrations/activity/no-such-rfq",{token})).status,404);
      assert.equal(await integrationsLib.integrationShareLink({id:"x",org_id:"org",status:"cancelled"}),null);

    } finally { integrationsLib.setWebhookPostTransport(null); }
  });

  it("accepts a custom AMAL secret without exposing it and signs with its exact bytes", async () => {
    const token = freshBuilderToken();
    await issueBuilderKey(token);
    const url = "https://example.com/hooks/procurement";
    const custom = crypto.randomBytes(32).toString("hex") + " AMAL ";
    const save = (body) => callRoute("PUT", "/api/v1/integrations/webhook", { token, body: { url, ...body } });
    const saved = await save({ signing_secret: custom });
    assert.equal(saved.status, 200);
    assert.equal(saved.body.custom_secret_saved, true);
    assert.equal(saved.body.signing_secret, undefined);
    assert.equal(saved.body.secret_prefix, "custom");
    const ep = activeMockDb.state.webhook_endpoints[0];
    const encrypted = ep.signing_secret_encrypted;
    assert.ok(encrypted.startsWith("enc_v1:"));
    assert.equal(encrypted.includes(custom), false);
    const cfg = await callRoute("GET", "/api/v1/integrations/config", { token });
    assert.equal(JSON.stringify(cfg.body).includes(custom), false);
    assert.equal((await save({})).status, 200);
    for (const body of [{ signing_secret: "short" }, { signing_secret: custom, rotate_secret: true }, { signing_secret: custom + "\n" }, { signing_secret: "x".repeat(513) }]) {
      assert.equal((await save(body)).status, 422);
      assert.equal(activeMockDb.state.webhook_endpoints[0].signing_secret_encrypted, encrypted);
    }
    const captured = [];
    integrationsLib.setWebhookPostTransport(async (url, raw, headers) => {
      captured.push({ raw, headers });
      return { status: 200, body: "ok" };
    });
    try {
      const test = async (key) => {
        const response = await callRoute("POST", "/api/v1/integrations/webhook/test", { token });
        assert.equal(response.status, 200);
        assert.equal(response.body.status, "delivered");
        const { raw, headers } = captured.at(-1);
        const expected = "sha256=" + crypto.createHmac("sha256", Buffer.from(key, "utf8"))
          .update(headers["X-ConnectAndBuilds-Timestamp"] + ".").update(raw).digest("hex");
        assert.equal(headers["X-ConnectAndBuilds-Signature"], expected);
      };
      await test(custom);
      const replacement = crypto.randomBytes(32).toString("hex");
      assert.equal((await save({ signing_secret: replacement })).body.custom_secret_saved, true);
      await test(replacement);
      const rotated = await save({ rotate_secret: true });
      assert.ok(rotated.body.signing_secret.startsWith("whsec_"));
      await test(rotated.body.signing_secret);
    } finally {
      integrationsLib.setWebhookPostTransport(null);
    }
  });

  it("configures signed webhooks, verifies signatures, retries failures and gates cron with CRON_SECRET", async () => {
    const token = freshBuilderToken();
    await issueBuilderKey(token);

    const saved = await callRoute("PUT", "/api/v1/integrations/webhook", {
      token,
      body: { url: "https://example.com/hooks/procurement" },
    });
    assert.equal(saved.status, 200);
    assert.ok(saved.body.signing_secret.startsWith("whsec_"));
    assert.equal(saved.body.is_enabled, true);
    assert.ok(saved.body.subscribed_events.includes("rfq.comparison_ready"));
    assert.ok(saved.body.subscribed_events.includes("purchase_order.created"));

    const epRow = activeMockDb.state.webhook_endpoints[0];
    assert.ok(epRow.signing_secret_encrypted.startsWith("enc_v1:"));
    assert.equal(epRow.signing_secret_encrypted.includes(saved.body.signing_secret), false);

    const cfg = await callRoute("GET", "/api/v1/integrations/config", { token });
    assert.equal(JSON.stringify(cfg.body).includes(saved.body.signing_secret), false);
    assert.equal(JSON.stringify(cfg.body).includes("signing_secret_encrypted"), false);

    const captured = [];
    integrationsLib.setWebhookPostTransport(async (url, bodyBytes, headers) => {
      captured.push({ url, raw: bodyBytes.toString("utf8"), headers });
      return { status: 200, body: "ok" };
    });

    const tested = await callRoute("POST", "/api/v1/integrations/webhook/test", { token });
    assert.equal(tested.status, 200);
    assert.equal(tested.body.status, "delivered");
    assert.equal(captured.length, 1);
    const firstCall = captured[0];
    const payload = JSON.parse(firstCall.raw);
    assert.equal(payload.event, "webhook.test");
    assert.equal(payload.event_id, firstCall.headers["X-Nanjil-Event-Id"]);
    const expectedSig = integrationsLib.signWebhookPayload(
      saved.body.signing_secret,
      Number(firstCall.headers["X-Nanjil-Timestamp"]),
      Buffer.from(firstCall.raw, "utf8")
    );
    assert.equal(firstCall.headers["X-Nanjil-Signature"], expectedSig);
    for (const suffix of ["Signature", "Timestamp", "Event", "Event-Id"]) {
      assert.equal(firstCall.headers[`X-ConnectAndBuilds-${suffix}`], firstCall.headers[`X-Nanjil-${suffix}`]);
    }

    // Receiver rejects: delivery parks in retrying with an idempotent event id.
    integrationsLib.setWebhookPostTransport(async () => ({ status: 500, body: "receiver down" }));
    const failed = await callRoute("POST", "/api/v1/integrations/webhook/test", { token });
    assert.equal(failed.status, 200);
    assert.equal(failed.body.status, "retrying");
    const retryRow = activeMockDb.state.webhook_deliveries.find((d) => d.id === failed.body.delivery_id);
    assert.equal(retryRow.attempt_count, 1);
    assert.ok(retryRow.next_retry_at);

    delete process.env.CRON_SECRET;
    assert.equal((await callRoute("GET", "/api/v1/integrations/webhooks/dispatch-due")).status, 503);

    process.env.CRON_SECRET = "isolated_cron_secret_for_tests";
    assert.equal(
      (await callRoute("GET", "/api/v1/integrations/webhooks/dispatch-due", { headers: { authorization: "Bearer wrong" } })).status,
      401
    );

    integrationsLib.setWebhookPostTransport(async () => ({ status: 200, body: "recovered" }));
    retryRow.next_retry_at = "2000-01-01T00:00:00.000Z";
    const sweep = await callRoute("GET", "/api/v1/integrations/webhooks/dispatch-due", {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
    });
    assert.equal(sweep.status, 200);
    assert.equal(sweep.body.status, "success");
    assert.ok(sweep.body.retried_deliveries >= 1);
    assert.equal(
      activeMockDb.state.webhook_deliveries.find((d) => d.id === failed.body.delivery_id).status,
      "delivered"
    );
  });

  it("selects a quotation through the API with idempotency, approval tiers and comparison dispatch", async () => {
    const token = freshBuilderToken();
    const created = await issueBuilderKey(token);
    const saved = await callRoute("PUT", "/api/v1/integrations/webhook", {
      token,
      body: { url: "https://example.com/hooks/po" },
    });
    assert.equal(saved.status, 200);
    assert.ok(saved.body.signing_secret.startsWith("whsec_"));

    const captured = [];
    integrationsLib.setWebhookPostTransport(async (url, bodyBytes, headers) => {
      captured.push({ url, raw: bodyBytes.toString("utf8"), headers });
      return { status: 200, body: "ok" };
    });

    seedQuoteForRfq1({ subtotal: 3_800_000, tax: 684_000, delivery: 100_000, total: 4_584_000 });

    const selected = await callRoute("POST", "/api/v1/integrations/rfqs/rfq_1/selection", {
      apiKey: created.api_key,
      body: { quotation_reference: "QTE-NGL-2026-0001", notes: "Best landed price" },
      headers: { "idempotency-key": "sel-1" },
    });
    assert.equal(selected.status, 200, JSON.stringify(selected.body));
    assert.equal(selected.body.status, "success");
    assert.equal(selected.body.po_status, "issued");
    assert.equal(selected.body.requires_manual_approval, false);
    assert.match(selected.body.po_number, /^PO-NGL-\d{4}-\d{4}$/);
    assert.equal(activeMockDb.state.purchase_orders.length, 1);

    const poEvent = captured
      .map((c) => JSON.parse(c.raw))
      .find((p) => p.event === "purchase_order.created");
    assert.ok(poEvent, "purchase_order.created webhook expected");
    assert.equal(poEvent.po_number, selected.body.po_number);
    assert.equal(poEvent.total_paise, 4_584_000);
    assert.equal(poEvent.builder_reference, null);
    const poCall = captured.find((c) => JSON.parse(c.raw).event === "purchase_order.created");
    assert.equal(
      poCall.headers["X-Nanjil-Signature"],
      integrationsLib.signWebhookPayload(
        saved.body.signing_secret,
        Number(poCall.headers["X-Nanjil-Timestamp"]),
        Buffer.from(poCall.raw, "utf8")
      )
    );

    const replay = await callRoute("POST", "/api/v1/integrations/rfqs/rfq_1/selection", {
      apiKey: created.api_key,
      body: { quotation_reference: "QTE-NGL-2026-0001", notes: "Best landed price" },
      headers: { "idempotency-key": "sel-1" },
    });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.duplicate, true);
    assert.equal(activeMockDb.state.purchase_orders.length, 1);

    const repeated = await callRoute("POST", "/api/v1/integrations/rfqs/rfq_1/selection", {
      apiKey: created.api_key,
      body: { quotation_reference: "QTE-NGL-2026-0001" },
      headers: { "idempotency-key": "sel-2" },
    });
    assert.equal(repeated.status, 409);
    assert.equal(repeated.body.status, "already_awarded");
    assert.equal(activeMockDb.state.purchase_orders.length, 1);

    // High-value quotation requires human approval; the API must not bypass it.
    const token2 = freshBuilderToken();
    const key2 = await issueBuilderKey(token2);
    seedQuoteForRfq1({ id: "qte_high", quoteNumber: "QTE-NGL-2026-0009", subtotal: 5_000_000, tax: 900_000, delivery: 100_000, total: 6_000_000 });
    const pending = await callRoute("POST", "/api/v1/integrations/rfqs/rfq_1/selection", {
      apiKey: key2.api_key,
      body: { quotation_reference: "QTE-NGL-2026-0009" },
      headers: { "idempotency-key": "sel-high" },
    });
    assert.equal(pending.status, 200, JSON.stringify(pending.body));
    assert.equal(pending.body.po_status, "pending_approval");
    assert.equal(pending.body.requires_manual_approval, true);
    assert.equal(pending.body.approval_status, "pending");
    assert.equal(pending.body.required_approvals, 1);
    assert.equal(activeMockDb.state.purchase_order_approvals.length, 0);
    assert.equal(activeMockDb.state.purchase_orders[0].status, "pending_approval");

    // Unknown quotation references are rejected without creating a PO.
    const token3 = freshBuilderToken();
    const key3 = await issueBuilderKey(token3);
    const unknown = await callRoute("POST", "/api/v1/integrations/rfqs/rfq_1/selection", {
      apiKey: key3.api_key,
      body: { quotation_reference: "QTE-DOES-NOT-EXIST" },
      headers: { "idempotency-key": "sel-unknown" },
    });
    assert.equal(unknown.status, 404);
    assert.equal(activeMockDb.state.purchase_orders.length, 0);

    // Durable delayed comparison window: dispatch is claim-first and idempotent.
    const token4 = freshBuilderToken();
    await issueBuilderKey(token4);
    const saved2 = await callRoute("PUT", "/api/v1/integrations/webhook", {
      token: token4,
      body: { url: "https://example.com/hooks/comparison" },
    });
    assert.equal(saved2.status, 200);
    const comparisonCaptured = [];
    integrationsLib.setWebhookPostTransport(async (url, bodyBytes, headers) => {
      comparisonCaptured.push({ url, raw: bodyBytes.toString("utf8"), headers });
      return { status: 200, body: "ok" };
    });
    const job = {
      id: "whj_test_1",
      org_id: "org_builder",
      integration_id: activeMockDb.state.integrations[0].id,
      rfq_id: "rfq_1",
      event_type: "rfq.comparison_ready",
      scheduled_for: "2000-01-01T00:00:00.000Z",
      status: "pending",
      dispatched_at: null,
      delivery_ids_json: null,
      created_at: "2026-12-01T00:00:00Z",
      updated_at: "2026-12-01T00:00:00Z",
    };
    activeMockDb.state.webhook_scheduled_jobs.push(job);

    const dispatched = await callRoute("POST", "/api/v1/integrations/webhooks/dispatch-due", {
      token: token4,
      body: { force: true },
    });
    assert.equal(dispatched.status, 200);
    assert.equal(dispatched.body.dispatched_count, 1);
    const comparisonEvent = comparisonCaptured
      .map((c) => JSON.parse(c.raw))
      .find((p) => p.event === "rfq.comparison_ready");
    assert.ok(comparisonEvent);
    assert.equal(comparisonEvent.event_id, "evt_job_whj_test_1");
    assert.equal(comparisonEvent.comparison_window_minutes, 60);
    assert.equal(comparisonEvent.scheduled_job_id, "whj_test_1");
    assert.equal(comparisonEvent.nanjil_rfq_id, "RFQ-NGL-2026-0001");
    assert.equal(activeMockDb.state.webhook_scheduled_jobs[0].status, "dispatched");

    const secondDispatch = await callRoute("POST", "/api/v1/integrations/webhooks/dispatch-due", {
      token: token4,
      body: { force: true },
    });
    assert.equal(secondDispatch.body.dispatched_count, 0, "claimed jobs must not be dispatched twice");
  });
});

after(() => {
  fs.rmSync(TMP_COMPILED_DIR, { recursive: true, force: true });
});

describe("Next.js signing secrets & security regression suite", () => {
  it("fails closed when signing secrets are missing, short, or placeholders, and domain-separates invite keys", async () => {
    const saved = {
      JWT_SECRET_KEY: process.env.JWT_SECRET_KEY,
      SECRET_KEY: process.env.SECRET_KEY,
      RFQ_INVITE_SECRET: process.env.RFQ_INVITE_SECRET,
    };
    try {
      process.env.JWT_SECRET_KEY = "";
      process.env.SECRET_KEY = "";
      process.env.RFQ_INVITE_SECRET = "";
      assert.throws(() => serverAuth.signToken({ sub: "usr_buyer" }), serverAuth.SigningConfigError);
      assert.throws(() => serverAuth.signVendorInviteToken("rfq_1", "vnd_a"), serverAuth.SigningConfigError);

      // Route handler fails closed with 500 without leaking config values
      const res500 = await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: "a.b.c" }),
      });
      assert.equal(res500.status, 500);

      process.env.SECRET_KEY = "nanjilbuilds_super_secure_secret_key_kanyakumari_2026";
      assert.throws(() => serverAuth.signToken({ sub: "usr_buyer" }), serverAuth.SigningConfigError);

      process.env.SECRET_KEY = "too_short";
      assert.throws(() => serverAuth.signToken({ sub: "usr_buyer" }), serverAuth.SigningConfigError);

      // Domain-separated fallback key vs dedicated RFQ_INVITE_SECRET
      process.env.JWT_SECRET_KEY = TEST_JWT_SECRET;
      process.env.SECRET_KEY = TEST_JWT_SECRET;
      process.env.RFQ_INVITE_SECRET = "";
      const derivedTok = serverAuth.signVendorInviteToken("rfq_1", "vnd_a");
      assert.deepEqual(serverAuth.verifyVendorInviteToken(derivedTok, "rfq_1"), {
        rfq_id: "rfq_1",
        vendor_id: "vnd_a",
      });

      process.env.RFQ_INVITE_SECRET = TEST_INVITE_SECRET;
      assert.equal(serverAuth.verifyVendorInviteToken(derivedTok, "rfq_1"), null);
    } finally {
      process.env.JWT_SECRET_KEY = saved.JWT_SECRET_KEY;
      process.env.SECRET_KEY = saved.SECRET_KEY;
      process.env.RFQ_INVITE_SECRET = saved.RFQ_INVITE_SECRET;
    }
  });

  it("blocks anonymous submissions, custom vendor creation, directory leaks, and cross-vendor impersonation", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const vendorBTok = serverAuth.signToken({ sub: "usr_vb" });

    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a", "vnd_b"], auto_match: false },
    });
    assert.equal(invRes.status, 200);
    const invA = invRes.body.invited_vendors.find((x) => x.vendor_id === "vnd_a");
    const tokenA = decodeURIComponent(invA.signed_path.split("t=")[1]);

    // Unsigned public preview hides directory and disables submission
    const preview = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1");
    assert.equal(preview.status, 200);
    assert.equal(preview.body.can_submit, false);
    assert.equal(preview.body.submission_mode, "read_only");
    assert.equal(preview.body.invited_vendor, null);
    assert.deepEqual(preview.body.vendors, []);

    // Anonymous POST with vendor_id or custom vendor rejected with 401 and creates no vendors
    const beforeVendors = activeMockDb.state.vendors.length;
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { vendor_id: "vnd_a" }),
      })).status,
      401
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { vendor_id: "custom", vendor_name: "Fake Shop" }),
      })).status,
      401
    );
    assert.equal(activeMockDb.state.vendors.length, beforeVendors);

    // Tampered, wrong-secret, cross-RFQ, and expired tokens rejected with 403
    const tamperedTok = tokenA.slice(0, -1) + (tokenA.endsWith("x") ? "y" : "x");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tamperedTok }),
      })).status,
      403
    );

    const wrongParts = tokenA.split(".");
    const wrongSig = crypto
      .createHmac("sha256", Buffer.from("completely_different_signing_secret_32_chars", "utf8"))
      .update(`${wrongParts[0]}.${wrongParts[1]}`)
      .digest("base64url");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: `${wrongParts[0]}.${wrongParts[1]}.${wrongSig}` }),
      })).status,
      403
    );

    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_2", { invite_token: tokenA }),
      })).status,
      403
    );

    const expPayload = JSON.parse(Buffer.from(wrongParts[1], "base64url").toString("utf8"));
    expPayload.exp = Math.floor(Date.now() / 1000) - 60;
    const expSeg = `${wrongParts[0]}.${Buffer.from(JSON.stringify(expPayload)).toString("base64url")}`;
    const expSig = crypto.createHmac("sha256", Buffer.from(TEST_INVITE_SECRET, "utf8")).update(expSeg).digest("base64url");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: `${expSeg}.${expSig}` }),
      })).status,
      403
    );

    // Vendor A token cannot submit as Vendor B or custom
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA, vendor_id: "vnd_b" }),
      })).status,
      403
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA, vendor_id: "custom" }),
      })).status,
      403
    );

    // Builder account cannot submit quotes without vendor signed link
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: buyerTok,
        body: sampleQuoteBody("rfq_1", { vendor_id: "vnd_a" }),
      })).status,
      403
    );

    // Logged-in buyer gets read_only unsigned, and signed_link preview with ?t=
    const buyerPreview = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1", { token: buyerTok });
    assert.equal(buyerPreview.body.can_submit, false);
    assert.equal(buyerPreview.body.submission_mode, "read_only");

    // Authenticated Vendor B cannot impersonate Vendor A or use Vendor A's signed token
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vendorBTok,
        body: sampleQuoteBody("rfq_1", { vendor_id: "vnd_a" }),
      })).status,
      403
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vendorBTok,
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
      })).status,
      403
    );
  });

  it("preserves lifecycle timestamps across repeat visits and revisions and completes end-to-end PO PDF flow", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const vendorBTok = serverAuth.signToken({ sub: "usr_vb" });

    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a", "vnd_b"], auto_match: false },
    });
    assert.equal(invRes.status, 200);
    const invA = invRes.body.invited_vendors.find((x) => x.vendor_id === "vnd_a");
    assert.equal(invA.first_opened_at, null);
    assert.equal(invA.first_responded_at, null);
    const tokenA = decodeURIComponent(invA.signed_path.split("t=")[1]);

    // Signed link preview is strictly read-only: GET must not mutate invitation state
    const open1 = await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`);
    assert.equal(open1.status, 200);
    assert.equal(open1.body.can_submit, true);
    assert.equal(open1.body.submission_mode, "signed_link");
    assert.equal(open1.body.invited_vendor.id, "vnd_a");

    const invRecordA = activeMockDb.state.rfq_vendor_invitations.find((x) => x.rfq_id === "rfq_1" && x.vendor_id === "vnd_a");
    assert.equal(invRecordA.status, "invited", "public preview GET must not mark invitation viewed");
    assert.equal(invRecordA.first_opened_at ?? null, null);
    assert.equal(invRecordA.first_responded_at ?? null, null);

    // Repeat link open remains read-only
    await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`);
    assert.equal(invRecordA.status, "invited");
    assert.equal(invRecordA.first_opened_at ?? null, null);

    // Quote submission via signed token (no vendor_id supplied) sets lifecycle timestamps
    const subA1 = await callRoute("POST", "/api/v1/procurement/quotes", {
      body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
    });
    assert.equal(subA1.status, 200);
    assert.equal(activeMockDb.state.quotes[0].vendor_id, "vnd_a");
    assert.equal(invRecordA.status, "quoted");
    assert.ok(invRecordA.first_opened_at);
    const firstResponded = invRecordA.first_responded_at;
    assert.ok(firstResponded);

    // Quote revision preserves original first_responded_at
    const subA2 = await callRoute("POST", "/api/v1/procurement/quotes", {
      body: sampleQuoteBody("rfq_1", { invite_token: tokenA, delivery_paise: 85000 }),
    });
    assert.equal(subA2.status, 200);
    assert.equal(invRecordA.first_responded_at, firstResponded);

    // Identical re-submission is detected as unchanged; no new quote row and outcome is persisted
    const dupA = await callRoute("POST", "/api/v1/procurement/quotes", {
      body: sampleQuoteBody("rfq_1", { invite_token: tokenA, delivery_paise: 85000 }),
    });
    assert.equal(dupA.status, 200, JSON.stringify(dupA.body));
    assert.equal(dupA.body.submission_outcome, "unchanged");
    assert.equal(dupA.body.unchanged, true);
    assert.equal(dupA.body.quote_id, subA2.body.quote_id);
    assert.equal(activeMockDb.state.quotes.length, 2);
    assert.equal(activeMockDb.state.quotes.find((q) => q.id === subA2.body.quote_id).submission_outcome, "unchanged");
    assert.equal(invRecordA.first_responded_at, firstResponded);

    // Authenticated Vendor B without invite token resolves vendor server-side
    const vbForm = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1", { token: vendorBTok });
    assert.equal(vbForm.status, 200);
    assert.equal(vbForm.body.can_submit, true);
    assert.equal(vbForm.body.submission_mode, "authenticated_vendor");
    assert.equal(vbForm.body.invited_vendor.id, "vnd_b");

    const subB = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vendorBTok,
      body: sampleQuoteBody("rfq_1", { delivery_paise: 150000 }),
    });
    assert.equal(subB.status, 200);
    assert.equal(activeMockDb.state.quotes[2].vendor_id, "vnd_b");

    // Compare -> Award -> PO PDF
    const cmpRes = await callRoute("GET", "/api/v1/procurement/quotes/compare/rfq_1", { token: buyerTok });
    assert.equal(cmpRes.status, 200);
    assert.equal(cmpRes.body.quotes_count, 3);
    assert.deepEqual(cmpRes.body.purchase_orders, []);

    const awardRes = await callRoute("POST", `/api/v1/procurement/quotes/${subA2.body.quote_id}/award`, {
      token: approverTok,
      body: { notes: "Approved lowest quote" },
    });
    assert.equal(awardRes.status, 200);
    assert.ok(awardRes.body.pdf_url.endsWith("/pdf"));

    // A subsequent independent comparison GET (as on a reload) returns the persisted PO.
    const refreshed = await callRoute("GET", "/api/v1/procurement/quotes/compare/rfq_1", { token: buyerTok });
    assert.equal(refreshed.status, 200, JSON.stringify(refreshed.body));
    assert.equal(refreshed.body.purchase_orders.length, 1);
    const linked = refreshed.body.purchase_orders[0];
    assert.equal(linked.po_id, awardRes.body.po_id);
    assert.equal(linked.po_number, awardRes.body.po_number);
    assert.equal(linked.quote_id, subA2.body.quote_id);
    assert.equal(linked.status, activeMockDb.state.purchase_orders[0].status);
    assert.equal(linked.total_paise, Number(activeMockDb.state.purchase_orders[0].total_paise));

    const pdfRes = await callRoute("GET", awardRes.body.pdf_url, { token: buyerTok });
    assert.equal(pdfRes.status, 200);
    assert.ok(pdfRes.raw.startsWith("%PDF-1.4"));
  });

  it("Stage 2: persists created/revised/unchanged outcomes, history and deduplicated quote events", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });

    const saved = await callRoute("PUT", "/api/v1/integrations/webhook", {
      token: buyerTok,
      body: { url: "https://example.com/hooks/stage2-quotes", subscribed_events: ["quote.received"] },
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.body));

    const captured = [];
    integrationsLib.setWebhookPostTransport(async (url, bodyBytes, headers) => {
      captured.push({ url, raw: bodyBytes.toString("utf8"), headers });
      return { status: 200, body: "ok" };
    });
    const quoteEvents = () =>
      captured.map((c) => JSON.parse(c.raw)).filter((p) => p.event === "quote.received");

    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a"], auto_match: false },
    });
    assert.equal(invRes.status, 200, JSON.stringify(invRes.body));
    const tokenA = decodeURIComponent(invRes.body.invited_vendors[0].signed_path.split("t=")[1]);
    const bodyA = sampleQuoteBody("rfq_1", { invite_token: tokenA });

    // created
    const first = await callRoute("POST", "/api/v1/procurement/quotes", { body: bodyA });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.submission_outcome, "created");
    assert.equal(first.body.revision_number, 1);
    assert.equal(first.body.previous_quote_id, null);
    const q1 = first.body.quote_id;
    assert.equal(activeMockDb.state.quotes.length, 1);
    assert.equal(activeMockDb.state.quotes[0].submission_outcome, "created");
    assert.equal(quoteEvents().length, 1);
    const ev1 = quoteEvents()[0];
    assert.equal(ev1.quote.submission_outcome, "created");
    assert.equal(ev1.event_id, `evt_quote_${q1}`);
    assert.deepEqual(ev1.comparison_summary, { quotes_count: 1 });
    assert.equal(JSON.stringify(ev1).includes("ranked_quotes"), false);
    assert.equal(JSON.stringify(ev1).includes("recommendation"), false);
    assert.equal(activeMockDb.state.webhook_deliveries.length, 1);

    // unchanged
    const dup = await callRoute("POST", "/api/v1/procurement/quotes", { body: bodyA });
    assert.equal(dup.status, 200, JSON.stringify(dup.body));
    assert.equal(dup.body.submission_outcome, "unchanged");
    assert.equal(dup.body.unchanged, true);
    assert.equal(dup.body.quote_id, q1);
    assert.equal(activeMockDb.state.quotes.length, 1);
    assert.equal(activeMockDb.state.quotes[0].submission_outcome, "unchanged");
    assert.equal(quoteEvents().length, 1);
    assert.equal(activeMockDb.state.webhook_deliveries.length, 1);
    assert.equal(
      activeMockDb.state.audit_logs.filter((a) => a.action === "QUOTE_SUBMISSION_UNCHANGED").length,
      1
    );
    assert.equal(activeMockDb.state.audit_logs.filter((a) => a.action === "QUOTE_SUBMITTED").length, 1);

    // revised
    const rev = await callRoute("POST", "/api/v1/procurement/quotes", {
      body: sampleQuoteBody("rfq_1", { invite_token: tokenA, delivery_paise: 87000 }),
    });
    assert.equal(rev.status, 200, JSON.stringify(rev.body));
    assert.equal(rev.body.submission_outcome, "revised");
    assert.equal(rev.body.revision_number, 2);
    assert.equal(rev.body.previous_quote_id, q1);
    const q2 = rev.body.quote_id;
    assert.notEqual(q2, q1);
    assert.equal(activeMockDb.state.quotes.length, 2);
    assert.equal(activeMockDb.state.quotes.find((q) => q.id === q2).submission_outcome, "revised");
    assert.equal(quoteEvents().length, 2);
    const ev2 = quoteEvents()[1];
    assert.equal(ev2.quote.submission_outcome, "revised");
    assert.equal(ev2.event_id, `evt_quote_${q2}`);
    assert.deepEqual(ev2.comparison_summary, { quotes_count: 2 });
    assert.equal(activeMockDb.state.webhook_deliveries.length, 2);
    assert.equal(
      activeMockDb.state.audit_logs.filter((a) => a.action === "QUOTE_SUBMITTED").length,
      2
    );

    // vendor quote history
    const hist = await callRoute("GET", "/api/v1/vendors/me/quotes", { token: vaTok });
    assert.equal(hist.status, 200, JSON.stringify(hist.body));
    const rows = hist.body.filter((r) => r.rfq_id === "rfq_1");
    assert.equal(rows.length, 2);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    assert.equal(byId[q1].revision_number, 1);
    assert.equal(byId[q1].is_latest, false);
    assert.equal(byId[q1].superseded_by_quote_id, q2);
    assert.equal(byId[q1].submission_outcome, "unchanged");
    assert.equal(byId[q2].revision_number, 2);
    assert.equal(byId[q2].previous_quote_id, q1);
    assert.equal(byId[q2].is_latest, true);
    assert.equal(byId[q2].submission_outcome, "revised");

    // public form remains scoped to the invited supplier and exposes no builder private contact
    const form = await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`);
    assert.equal(form.status, 200);
    assert.equal(form.body.invited_vendor.id, "vnd_a");
    assert.equal(form.body.invited_vendor.vendor_source, "nanjilbuilds");
    const formJson = JSON.stringify(form.body);
    for (const forbidden of ["buyer@kbuilders.in", "builder_phone", "builder_email"]) {
      assert.equal(formJson.includes(forbidden), false);
    }
  });

  it("degrades safely when Alembic 0006 lifecycle columns are not yet present in PostgreSQL", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: false });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });

    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a"], auto_match: false },
    });
    assert.equal(invRes.status, 200);
    const invA = invRes.body.invited_vendors[0];
    assert.equal(invA.first_opened_at, null);
    assert.equal(invA.first_responded_at, null);

    const tokenA = decodeURIComponent(invA.signed_path.split("t=")[1]);
    const openRes = await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`);
    assert.equal(openRes.status, 200);
    assert.equal(openRes.body.can_submit, true);

    const subRes = await callRoute("POST", "/api/v1/procurement/quotes", {
      body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
    });
    assert.equal(subRes.status, 200);
    assert.equal(activeMockDb.state.rfq_vendor_invitations[0].status, "quoted");
  });

  it("enforces RFQ detail confidentiality, invite-only access, no name-claim, and RFQ status/deadline guards", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const vendorATok = serverAuth.signToken({ sub: "usr_va" });
    const vendorBTok = serverAuth.signToken({ sub: "usr_vb" });
    const spoofTok = serverAuth.signToken({ sub: "usr_spoof" });
    const unverifiedTok = serverAuth.signToken({ sub: "usr_unverified" });

    // Invite Vendor A and Vendor B to rfq_1 (neither is invited to rfq_2)
    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a", "vnd_b"], auto_match: false },
    });
    assert.equal(invRes.status, 200);
    const tokenA = decodeURIComponent(
      invRes.body.invited_vendors.find((x) => x.vendor_id === "vnd_a").signed_path.split("t=")[1]
    );

    // 1-4: Builder sees all invitations; Vendor A sees ONLY Vendor A (never Vendor B's phone/token/details)
    const builderDetail = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1", { token: buyerTok });
    assert.equal(builderDetail.status, 200);
    assert.equal(builderDetail.body.invited_vendors.length, 2);

    const vaDetail = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1", { token: vendorATok });
    assert.equal(vaDetail.status, 200, JSON.stringify(vaDetail.body));
    assert.equal(vaDetail.body.invited_vendors.length, 1);
    assert.equal(vaDetail.body.invited_vendors[0].vendor_id, "vnd_a");
    assert.ok(vaDetail.body.invited_vendors[0].signed_path.includes("t="));
    const serialized = JSON.stringify(vaDetail.body);
    assert.equal(serialized.includes("vnd_b"), false);
    assert.equal(serialized.includes("9842100002"), false);

    // Vendor A listRfqs returns ONLY invited rfq_1, never uninvited rfq_2
    const vaList = await callRoute("GET", "/api/v1/procurement/rfqs", { token: vendorATok });
    assert.equal(vaList.status, 200);
    assert.deepEqual(vaList.body.map((x) => x.id), ["rfq_1"]);

    // 5-6: Uninvited authenticated Vendor A on rfq_2 -> 403 on detail, 403 on POST, read_only on public-form
    assert.equal((await callRoute("GET", "/api/v1/procurement/rfqs/rfq_2", { token: vendorATok })).status, 403);
    const vaRfq2Form = await callRoute("GET", "/api/v1/procurement/public-form/rfq_2", { token: vendorATok });
    assert.equal(vaRfq2Form.status, 200);
    assert.equal(vaRfq2Form.body.can_submit, false);
    assert.equal(vaRfq2Form.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vendorATok,
        body: sampleQuoteBody("rfq_2"),
      })).status,
      403
    );

    // Uninvited token even if validly signed for rfq_2 without an invitation row -> 403
    const orphanToken = serverAuth.signVendorInviteToken("rfq_2", "vnd_a");
    assert.equal(
      (await callRoute("GET", `/api/v1/procurement/public-form/rfq_2?t=${encodeURIComponent(orphanToken)}`)).body.can_submit,
      false
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_2", { invite_token: orphanToken }),
      })).status,
      403
    );

    // Unverified vendor even if invited to rfq_1 cannot submit without signed link -> 403
    activeMockDb.state.rfq_vendor_invitations.push({
      id: "rvi_unv",
      rfq_id: "rfq_1",
      vendor_id: "vnd_unverified",
      status: "invited",
      first_opened_at: null,
      first_responded_at: null,
      created_at: "2026-12-01T10:00:00Z",
      updated_at: "2026-12-01T10:00:00Z",
    });
    assert.equal(
      (await callRoute("GET", "/api/v1/procurement/public-form/rfq_1", { token: unverifiedTok })).body.can_submit,
      false
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: unverifiedTok,
        body: sampleQuoteBody("rfq_1"),
      })).status,
      403
    );

    // 7: Spoof org with matching name cannot claim unclaimed legacy directory vendor
    const spoofForm = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1", { token: spoofTok });
    assert.equal(spoofForm.body.can_submit, false);
    assert.equal(spoofForm.body.invited_vendor, null);
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: spoofTok,
        body: sampleQuoteBody("rfq_1"),
      })).status,
      403
    );
    assert.equal(activeMockDb.state.vendors.find((v) => v.id === "vnd_unclaimed").org_id, null);

    // 12: Valid open RFQ accepts Vendor B authenticated quote
    const okSub = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vendorBTok,
      body: sampleQuoteBody("rfq_1"),
    });
    assert.equal(okSub.status, 200);
    assert.equal(activeMockDb.state.quotes.length, 1);

    // 8-11 & 14: Closed, awarded, cancelled, and expired/deadline-passed RFQs reject submissions & preserve quotes
    const rfq1 = activeMockDb.state.rfqs.find((r) => r.id === "rfq_1");
    for (const badStatus of ["closed", "awarded", "cancelled", "expired"]) {
      rfq1.status = badStatus;
      const badForm = await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`);
      assert.equal(badForm.body.can_submit, false);
      assert.equal(badForm.body.submission_mode, "read_only");
      assert.equal(
        (await callRoute("POST", "/api/v1/procurement/quotes", {
          body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
        })).status,
        400
      );
      assert.equal(
        (await callRoute("POST", "/api/v1/procurement/quotes", {
          token: vendorATok,
          body: sampleQuoteBody("rfq_1"),
        })).status,
        400
      );
    }

    // Expired deadline check
    rfq1.status = "open";
    rfq1.submission_deadline = "2020-01-01";
    assert.equal(
      (await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`)).body.can_submit,
      false
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
      })).status,
      400
    );

    // 13-14: Awarded parent requirement rejects submission & cannot revert status to 'quoted'
    rfq1.submission_deadline = "2026-12-20";
    const req1 = activeMockDb.state.requirements.find((r) => r.id === "req_1");
    req1.status = "awarded";
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
      })).status,
      400
    );
    assert.equal(req1.status, "awarded");
    assert.equal(activeMockDb.state.quotes.length, 1);
  });

  it("Batch 1: enforces authenticated claim, cross-tenant claim isolation, /vendors/me ownership, and real admin verification review", async () => {
    const claimantTok = serverAuth.signToken({ sub: "usr_claimant", role: "vendor_admin", org_id: "org_claimant", email: "claimant@test.in" });
    const unverifiedTok = serverAuth.signToken({ sub: "usr_unverified", role: "vendor_admin", org_id: "org_unverified", email: "unv@test.in" });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer", role: "buyer", org_id: "org_builder", email: "buyer@kbuilders.in" });
    const adminTok = serverAuth.signToken({ sub: "usr_admin", role: "admin", org_id: "org_admin", email: "admin@nanjilbuilds.in" });

    // Unauthenticated claim fails 401
    assert.equal(
      (await callRoute("POST", "/api/v1/vendors/vnd_unclaimed/claim", {
        body: { contact_person: "Anon", phone: "9842100000" },
      })).status,
      401
    );

    // Builder claim fails 403
    assert.equal(
      (await callRoute("POST", "/api/v1/vendors/vnd_unclaimed/claim", {
        token: buyerTok,
        body: { contact_person: "Builder", phone: "9842100000" },
      })).status,
      403
    );

    // Claimant without a vendor gets explicit 404 on /vendors/me (no lazy stub creation!)
    assert.equal(
      (await callRoute("GET", "/api/v1/vendors/me", { token: claimantTok })).status,
      404
    );

    // Unverified vendor gets unmasked own phone on /vendors/me
    const myUnverified = await callRoute("GET", "/api/v1/vendors/me", { token: unverifiedTok });
    assert.equal(myUnverified.status, 200);
    assert.equal(myUnverified.body.phone, "9842100004");

    // Authenticated claimant claims unclaimed directory vendor atomically
    const okClaim = await callRoute("POST", "/api/v1/vendors/vnd_unclaimed/claim", {
      token: claimantTok,
      body: { contact_person: "R. Selvam", phone: "9842199911", whatsapp_opt_in: true },
    });
    assert.equal(okClaim.status, 200);
    assert.equal(okClaim.body.verification_status, "pending");
    assert.equal(okClaim.body.org_id, "org_claimant");

    // Duplicate claim & cross-tenant claim blocked
    assert.equal(
      (await callRoute("POST", "/api/v1/vendors/vnd_unclaimed/claim", {
        token: claimantTok,
        body: { contact_person: "Dup", phone: "9842199911" },
      })).status,
      409
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/vendors/vnd_unclaimed/claim", {
        token: unverifiedTok,
        body: { contact_person: "Hijack", phone: "9842199911" },
      })).status,
      403
    );

    // Non-admin cannot view or review admin verifications
    assert.equal((await callRoute("GET", "/api/v1/admin/verifications", { token: claimantTok })).status, 403);

    // Real admin verification list returns pending claim (no hardcoded [])
    const queue = await callRoute("GET", "/api/v1/admin/verifications?status=pending", { token: adminTok });
    assert.equal(queue.status, 200);
    assert.equal(queue.body.length, 1);
    const verifId = queue.body[0].id;

    // Request correction requires a reason, records it, and closes that request.
    assert.equal((await callRoute("POST", `/api/v1/admin/verifications/${verifId}/review`, {
      token: adminTok, body: { decision: "request_correction" }
    })).status, 400);
    const corrected = await callRoute("POST", `/api/v1/admin/verifications/${verifId}/review`, {
      token: adminTok, body: { decision: "request_correction", reason: "Provide corrected GST proof" }
    });
    assert.equal(corrected.status, 200);
    assert.equal(corrected.body.new_status, "correction_requested");
    assert.equal(corrected.body.reviewer_notes, "Provide corrected GST proof");
    assert.equal(activeMockDb.state.vendors.find((v) => v.id === "vnd_unclaimed").is_verified, false);
    assert.equal((await callRoute("POST", `/api/v1/admin/verifications/${verifId}/review`, {
      token: adminTok, body: { decision: "approve" }
    })).status, 409);
    const filtered = await callRoute("GET", "/api/v1/admin/verifications?status=correction_requested", { token: adminTok });
    assert.equal(filtered.body.length, 1);

    const resubmitted = await callRoute("POST", "/api/v1/vendors/vnd_unclaimed/verification", {
      token: claimantTok, body: { document_type: "gst_cert", document_url: "https://example.test/corrected.pdf" },
    });
    assert.equal(resubmitted.status, 200);
    const revisedVerificationId = resubmitted.body.verification_id;
    // Admin approve updates vendor and records reviewer + timestamp
    const approved = await callRoute("POST", `/api/v1/admin/verifications/${revisedVerificationId}/review`, {
      token: adminTok,
      body: { decision: "approve", notes: "Verified KYC documents" },
    });
    assert.equal(approved.status, 200);
    assert.equal(approved.body.new_status, "approved");
    assert.equal(approved.body.reviewed_by, "usr_admin");
    assert.ok(approved.body.reviewed_at);
    assert.equal(activeMockDb.state.vendors.find((v) => v.id === "vnd_unclaimed").is_verified, true);
    assert.equal((await callRoute("POST", `/api/v1/admin/verifications/${revisedVerificationId}/review`, {
      token: adminTok, body: { decision: "reject", reason: "Stale action" },
    })).status, 409);
    assert.equal((await callRoute("POST", "/api/v1/admin/vendors/vnd_unclaimed/verification", {
      token: adminTok, body: { is_verified: false },
    })).status, 400);
    assert.equal((await callRoute("POST", "/api/v1/admin/vendors/vnd_unclaimed/verification", {
      token: claimantTok, body: { is_verified: false, reason: "Unapproved action" },
    })).status, 403);
    for (let i = 0; i < 2; i++) {
      const revoked = await callRoute("POST", "/api/v1/admin/vendors/vnd_unclaimed/verification", {
        token: adminTok, body: { is_verified: false, reason: "Verification expired" },
      });
      assert.equal(revoked.status, 200);
      assert.equal(revoked.body.is_verified, false);
    }
    const audit = activeMockDb.state.audit_logs.filter((row) => row.action === "VENDOR_VERIFICATION_TOGGLED");
    assert.equal(audit.length, 1);
    assert.equal(audit[0].user_id, "usr_admin");
    const page = await callRoute("GET", "/api/v1/admin/vendors?limit=1&page=2", { token: adminTok });
    assert.equal(page.status, 200);
    assert.equal(page.body.vendors.length, 1);
    assert.equal(page.body.page, 2);
    assert.equal(page.body.total, activeMockDb.state.vendors.length);
    const empty = await callRoute("GET", "/api/v1/admin/vendors?q=no-supplier-with-this-name", { token: adminTok });
    assert.equal(empty.body.total, 0);
  });

  it("Batch 2: enforces vendor product listing ownership, review gating, deactivation, and builder separation", async () => {
    const vaTok = serverAuth.signToken({ sub: "usr_va", role: "vendor_admin", org_id: "org_va", email: "va@anjaneya.in" });
    const vbTok = serverAuth.signToken({ sub: "usr_vb", role: "vendor_admin", org_id: "org_vb", email: "vb@kumari.in" });
    const adminTok = serverAuth.signToken({ sub: "usr_admin", role: "admin", org_id: "org_admin", email: "admin@nanjilbuilds.in" });

    // Vendor A adds a product listing
    const createRes = await callRoute("POST", "/api/v1/vendors/me/listings", {
      token: vaTok,
      body: {
        material_id: "mat_1",
        product_name: "Ramco OPC 53 Grade",
        brand: "Ramco",
        specification: "IS 12269 Bag",
        unit: "Bags",
        unit_price_inr: 390,
        gst_rate_bps: 2800,
        availability_status: "in_stock",
        min_order_qty: 20,
        delivery_locations: ["Nagercoil", "Kanyakumari"],
      },
    });
    assert.equal(createRes.status, 200);
    assert.equal(createRes.body.listing_status, "pending_review");
    const lid = createRes.body.id;

    // Cross-vendor edit/deactivate blocked (403)
    assert.equal((await callRoute("PUT", `/api/v1/vendors/me/listings/${lid}`, { token: vbTok, body: { brand: "Fake" } })).status, 403);
    assert.equal((await callRoute("POST", `/api/v1/vendors/me/listings/${lid}/deactivate`, { token: vbTok })).status, 403);

    // Pending listing is hidden from builder-facing endpoint until approved
    const beforePub = await callRoute("GET", "/api/v1/catalogue/materials/mat_1/listings");
    assert.equal(beforePub.status, 200);
    assert.equal(beforePub.body.total, 0);

    // Admin approves -> visible in builder-facing approved listings
    const revRes = await callRoute("POST", `/api/v1/admin/listings/${lid}/review`, {
      token: adminTok,
      body: { decision: "approved", notes: "Verified Brand" },
    });
    assert.equal(revRes.status, 200);
    assert.equal(revRes.body.listing_status, "approved");

    const afterPub = await callRoute("GET", "/api/v1/catalogue/materials/mat_1/listings");
    assert.equal(afterPub.body.total, 1);
    assert.equal(afterPub.body.listings[0].brand, "Ramco");

    // Deactivate hides from public
    assert.equal((await callRoute("POST", `/api/v1/vendors/me/listings/${lid}/deactivate`, { token: vaTok })).status, 200);
    const afterDeact = await callRoute("GET", "/api/v1/catalogue/materials/mat_1/listings");
    assert.equal(afterDeact.body.total, 0);
  });

  it("Batch 5: enforces all_eligible distribution, location & verification guards, and keeps invite_only locked", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const vaTok = serverAuth.signToken({ sub: "usr_va", role: "vendor_admin", org_id: "org_va", email: "va@anjaneya.in" });
    const vbTok = serverAuth.signToken({ sub: "usr_vb", role: "vendor_admin", org_id: "org_vb", email: "vb@kumari.in" });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer", role: "buyer", org_id: "org_builder", email: "buyer@kbuilders.in" });
    const adminTok = serverAuth.signToken({ sub: "usr_admin", role: "admin", org_id: "org_admin", email: "admin@nanjilbuilds.in" });

    // Seed an approved listing for vendor A (Nagercoil) on mat_1, and ensure vendor B is in Thuckalay / unapproved on mat_1
    const plA = await callRoute("POST", "/api/v1/vendors/me/listings", {
      token: vaTok,
      body: {
        material_id: "mat_1",
        product_name: "Anjaneya OPC 53",
        brand: "Ramco",
        unit: "Bags",
        unit_price_inr: 395,
        delivery_locations: ["Nagercoil"],
      },
    });
    await callRoute("POST", `/api/v1/admin/listings/${plA.body.id}/review`, {
      token: adminTok,
      body: { decision: "approved" },
    });

    // Mark vendor B verified in Marthandam with NO mat_1 listing/mapping
    activeMockDb.state.vendors.find((v) => v.id === "vnd_b").town = "Marthandam";

    // Mark rfq_1 as all_eligible + Nagercoil (while rfq_2 remains invite_only)
    activeMockDb.state.rfqs[0].eligibility_mode = "all_eligible";
    activeMockDb.state.rfqs[0].eligibility_location = "Nagercoil";
    activeMockDb.state.rfqs[1].eligibility_mode = "invite_only";

    // Builder eligible-vendors endpoint returns only vnd_a
    const eligRes = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1/eligible-vendors", { token: buyerTok });
    assert.equal(eligRes.status, 200);
    assert.deepEqual(eligRes.body.eligible_vendors.map((x) => x.vendor_id), ["vnd_a"]);

    // Vendor A sees rfq_1 as all_eligible, Vendor B sees nothing
    const vaList = await callRoute("GET", "/api/v1/procurement/rfqs", { token: vaTok });
    assert.ok(vaList.body.some((x) => x.id === "rfq_1" && x.access_type === "all_eligible"));
    assert.ok(!vaList.body.some((x) => x.id === "rfq_2"));
    const vbList = await callRoute("GET", "/api/v1/procurement/rfqs", { token: vbTok });
    assert.equal(vbList.body.length, 0);

    // Vendor B blocked from rfq_1 detail & quote submit
    const vbDetailFail = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1", { token: vbTok });
    assert.equal(vbDetailFail.status, 403, JSON.stringify(vbDetailFail.body));
    assert.equal(
      (
        await callRoute("POST", "/api/v1/procurement/quotes", {
          token: vbTok,
          body: { rfq_id: "rfq_1", items: [{ material_name: "OPC 53 Cement", quantity: 100, unit: "Bags", unit_price_paise: 39500 }] },
        })
      ).status,
      403
    );

    // Vendor A blocked from invite_only rfq_2
    assert.equal((await callRoute("GET", "/api/v1/procurement/rfqs/rfq_2", { token: vaTok })).status, 403);

    // Vendor A opens public-form & quotes rfq_1 with qty lock intact
    const pf = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1", { token: vaTok });
    assert.equal(pf.status, 200);
    assert.equal(pf.body.can_submit, true);
    assert.equal(pf.body.submission_mode, "eligible_vendor");

    const qRes = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vaTok,
      body: { rfq_id: "rfq_1", items: [{ material_name: "OPC 53 Cement", quantity: 100, unit: "Bags", unit_price_paise: 39500 }] },
    });
    assert.equal(qRes.status, 200, JSON.stringify(qRes.body));
    // Single invitation record created (no duplicates)
    assert.equal(
      activeMockDb.state.rfq_vendor_invitations.filter((x) => x.rfq_id === "rfq_1" && x.vendor_id === "vnd_a").length,
      1
    );
  });

  it("read-only viewer can read own organisation but cannot change business records", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    activeMockDb.state.users.push({ id: "usr_viewer", org_id: "org_builder", email: "viewer@test.invalid", full_name: "Read-only staff", role: "viewer", is_active: true });
    const token = serverAuth.signToken({ sub: "usr_viewer", role: "viewer", org_id: "org_builder" });
    const rfq = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1", { token });
    assert.equal(rfq.status, 200, JSON.stringify(rfq.body));
    const before = JSON.stringify(activeMockDb.state);
    const writes = [
      ["POST", "/api/v1/projects"],
      ["PATCH", "/api/v1/projects/prj_1"],
      ["POST", "/api/v1/builders/me"],
      ["PATCH", "/api/v1/builders/me"],
      ["POST", "/api/v1/procurement/requirements"],
      ["POST", "/api/v1/procurement/rfqs"],
      ["POST", "/api/v1/procurement/rfqs/rfq_1/invite-links"],
      ["POST", "/api/v1/procurement/rfqs/rfq_1/share-link"],
      ["POST", "/api/v1/procurement/rfqs/rfq_1/cancel"],
      ["POST", "/api/v1/procurement/quotes/qte_1/award"],
      ["POST", "/api/v1/procurement/quotes/qte_1/reject"],
      ["POST", "/api/v1/builder/favourites"],
      ["DELETE", "/api/v1/builder/favourites/vnd_a"],
      ["POST", "/api/v1/integrations/api-keys"],
      ["PATCH", "/api/v1/integrations/config"],
      ["PUT", "/api/v1/integrations/webhook"],
      ["POST", "/api/v1/integrations/webhooks/dispatch-due"],
      ["POST", "/api/v1/procurement/purchase-orders/po_1/grns/grn_1/exception"],
      ["PATCH", "/api/v1/procurement/purchase-orders/po_1/status"],
    ];
    for (const [method, route] of writes) {
      const result = await callRoute(method, route, { token, body: {} });
      assert.equal(result.status, 403, method + " " + route);
      assert.match(result.body.detail, /read-only/);
    }
    assert.equal(JSON.stringify(activeMockDb.state), before, "Viewer did not mutate records or audit history");
  });

  it("Batch 6: enforces PO visibility, monotonic status transitions, partial GRN, over-receipt rejection, invoices & payments", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    activeMockDb.state.users.push({ id: "usr_viewer", org_id: "org_builder", role: "viewer", email: "viewer@test.invalid", full_name: "Read-only staff", is_active: true });
    const viewerTok = serverAuth.signToken({ sub: "usr_viewer", role: "viewer", org_id: "org_builder" });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer", role: "buyer", org_id: "org_builder" });
    const approverTok = serverAuth.signToken({ sub: "usr_approver", role: "approver", org_id: "org_builder" });
    const vaTok = serverAuth.signToken({ sub: "usr_va", role: "vendor_admin", org_id: "org_va" });
    const vbTok = serverAuth.signToken({ sub: "usr_vb", role: "vendor_admin", org_id: "org_vb" });

    // Create PO via invite -> quote -> award
    await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", { token: buyerTok, body: { vendor_ids: ["vnd_a"], auto_match: false } });
    const qRes = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1") });
    assert.equal(qRes.status, 200);
    const awRes = await callRoute("POST", `/api/v1/procurement/quotes/${qRes.body.quote_id}/award`, { token: approverTok, body: {} });
    assert.equal(awRes.status, 200);
    const poId = awRes.body.po_id;

    // Vendor A sees PO, Vendor B blocked 403
    assert.equal((await callRoute("GET", "/api/v1/procurement/purchase-orders", { token: vaTok })).body.length, 1);
    assert.equal((await callRoute("GET", `/api/v1/procurement/purchase-orders/${poId}`, { token: vbTok })).status, 403);
    const det = await callRoute("GET", `/api/v1/procurement/purchase-orders/${poId}`, { token: vaTok });
    const poiId = det.body.items[0].id;
    assert.equal((await callRoute("GET", `/api/v1/procurement/purchase-orders/${poId}`, { token: viewerTok })).status, 200);

    // Vendor acknowledges & sets schedule
    const ack = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/acknowledge`, {
      token: vaTok,
      body: { expected_delivery_date: "2027-12-22", delivery_schedule_notes: "Lot 1 tomorrow" },
    });
    assert.equal(ack.status, 200);
    assert.equal(ack.body.po_status, "acknowledged");

    const beforeViewerGrn = JSON.stringify(activeMockDb.state);
    const deniedGrn = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/grn`, {
      token: viewerTok,
      body: { items: [{ purchase_order_item_id: poiId, received_qty: 60, accepted_qty: 60 }] },
    });
    assert.equal(deniedGrn.status, 403);
    assert.match(deniedGrn.body.detail, /read-only/);
    assert.equal(JSON.stringify(activeMockDb.state), beforeViewerGrn);

    // Partial GRN (60) -> part_delivered, over-receipt (50 more) -> 400, remaining GRN (40) -> delivered
    const grn1 = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/grn`, {
      token: buyerTok,
      body: { items: [{ purchase_order_item_id: poiId, received_qty: 60, accepted_qty: 60 }] },
    });
    assert.equal(grn1.status, 200);
    assert.equal(grn1.body.po_status, "part_delivered");
    assert.equal(
      (await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/grn`, {
        token: buyerTok,
        body: { items: [{ purchase_order_item_id: poiId, received_qty: 50, accepted_qty: 50 }] },
      })).status,
      400
    );
    const grn2 = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/grn`, {
      token: buyerTok,
      body: { items: [{ purchase_order_item_id: poiId, received_qty: 40, accepted_qty: 40 }] },
    });
    assert.equal(grn2.status, 200);
    assert.equal(grn2.body.po_status, "delivered");

    // Delivered PO cannot transition backwards
    assert.equal(
      (await callRoute("PATCH", `/api/v1/procurement/purchase-orders/${poId}/status`, { token: buyerTok, body: { status: "acknowledged" } })).status,
      400
    );

    // Invoice -> Builder approves -> Payment marks paid
    const inv = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/invoices`, {
      token: vaTok,
      body: { invoice_number: "INV-JS-001", amount_paise: det.body.total_paise },
    });
    assert.equal(inv.status, 200);
    const beforeViewerFinancial = JSON.stringify(activeMockDb.state);
    const deniedReview = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/invoices/${inv.body.id}/review`, { token: viewerTok, body: { decision: "approved" } });
    assert.equal(deniedReview.status, 403);
    assert.match(deniedReview.body.detail, /read-only/);
    const deniedPayment = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/payments`, {
      token: viewerTok, body: { invoice_id: inv.body.id, payment_reference: "UTR-VIEWER", amount_paise: det.body.total_paise },
    });
    assert.equal(deniedPayment.status, 403);
    assert.match(deniedPayment.body.detail, /read-only/);
    assert.equal(JSON.stringify(activeMockDb.state), beforeViewerFinancial);
    assert.equal(
      (await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/invoices/${inv.body.id}/review`, { token: buyerTok, body: { decision: "approved" } })).status,
      200
    );
    const pay = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/payments`, {
      token: buyerTok,
      body: { invoice_id: inv.body.id, payment_reference: "UTR-JS-1", amount_paise: det.body.total_paise },
    });
    assert.equal(pay.status, 200);
    assert.equal(pay.body.balance_paise, 0);
  });

  it("Stage 2: GRN and payment retries compare persisted payloads and enforce invoice approval and balances", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer", role: "buyer", org_id: "org_builder" });
    const approverTok = serverAuth.signToken({ sub: "usr_approver", role: "approver", org_id: "org_builder" });
    const vaTok = serverAuth.signToken({ sub: "usr_va", role: "vendor_admin", org_id: "org_va" });
    await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", { token: buyerTok, body: { vendor_ids: ["vnd_a"], auto_match: false } });
    const q = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1") });
    const aw = await callRoute("POST", `/api/v1/procurement/quotes/${q.body.quote_id}/award`, { token: approverTok, body: {} });
    assert.equal(aw.status, 200);
    const path = `/api/v1/procurement/purchase-orders/${aw.body.po_id}`;
    const po = await callRoute("GET", path, { token: buyerTok });
    const poi = po.body.items[0].id;
    const grnBody = { idempotency_key: "stage2-grn", notes: "First load", items: [{ purchase_order_item_id: poi, received_qty: 30, accepted_qty: 30 }] };
    const first = await callRoute("POST", path + "/grn", { token: buyerTok, body: grnBody });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const replay = await callRoute("POST", path + "/grn", { token: buyerTok, body: grnBody });
    assert.equal(replay.status, 200);
    assert.equal(replay.body.idempotent_replay, true);
    assert.equal(replay.body.grn_id, first.body.grn_id);
    assert.equal((await callRoute("POST", path + "/grn", { token: buyerTok, body: { ...grnBody, notes: "changed" } })).status, 409);
    assert.equal(activeMockDb.state.goods_receipt_notes.length, 1);
    const inv = await callRoute("POST", path + "/invoices", { token: vaTok, body: { invoice_number: "INV-ATOMIC", amount_paise: 1000 } });
    assert.equal(inv.status, 200);
    const pay = { invoice_id: inv.body.id, payment_reference: "R-STAGE2", amount_paise: 600 };
    assert.equal((await callRoute("POST", path + "/payments", { token: buyerTok, body: pay })).status, 400);
    assert.equal((await callRoute("POST", path + "/invoices/" + inv.body.id + "/review", { token: buyerTok, body: { decision: "approved" } })).status, 200);
    const firstPay = await callRoute("POST", path + "/payments", { token: buyerTok, body: pay });
    assert.equal(firstPay.status, 200, JSON.stringify(firstPay.body));
    const replayPay = await callRoute("POST", path + "/payments", { token: buyerTok, body: pay });
    assert.equal(replayPay.status, 200);
    assert.equal(replayPay.body.id, firstPay.body.id);
    assert.equal(replayPay.body.idempotent_replay, true);
    assert.equal((await callRoute("POST", path + "/payments", { token: buyerTok, body: { ...pay, amount_paise: 601 } })).status, 409);
    assert.equal((await callRoute("POST", path + "/payments", { token: buyerTok, body: { ...pay, payment_reference: "OVER", amount_paise: 401 } })).status, 400);
    assert.equal((await callRoute("POST", path + "/invoices/" + inv.body.id + "/review", { token: buyerTok, body: { decision: "rejected" } })).status, 400);
    assert.equal((await callRoute("POST", path + "/payments", { token: buyerTok, body: { ...pay, payment_reference: "BAL", amount_paise: 400 } })).status, 200);
    assert.equal(activeMockDb.state.po_invoices.find((i) => i.id === inv.body.id).status, "paid");
    assert.equal((await callRoute("POST", path + "/payments", { token: buyerTok, body: { payment_reference: "ADVANCE", amount_paise: 100 } })).status, 200);
    assert.equal(activeMockDb.state.po_payments.length, 3);
  });

  it("Batch 13: enforces ₹50k/₹5L approval tiers and records controlled PO revisions", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    activeMockDb.state.users.push({
      id: "usr_approver2", org_id: "org_builder", email: "approver2@kbuilders.in",
      full_name: "Approver Two", role: "approver", is_active: true,
    });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const approver2Tok = serverAuth.signToken({ sub: "usr_approver2" });

    const seedQuote = (id, total) => {
      activeMockDb.state.quotes.push({
        id, rfq_id: "rfq_1", vendor_id: "vnd_a", quote_number: `QTE-${id}`,
        status: "submitted", subtotal_paise: total, tax_paise: 0, delivery_paise: 0,
        total_paise: total, payment_terms: "Net 30", notes: null,
        created_at: "2026-12-01T10:10:00Z", updated_at: "2026-12-01T10:10:00Z",
      });
      activeMockDb.state.quote_line_items.push({
        id: `qli_${id}`, quote_id: id, requirement_line_item_id: "rli_1",
        material_name: "OPC 53 Cement", quantity: 100, unit: "Bags",
        unit_price_paise: Math.trunc(total / 100), tax_rate_bps: 0,
        tax_basis_paise: total, tax_source: "vendor_declared", tax_notes: null,
        tax_paise: 0, total_paise: total,
      });
    };

    // ₹50,01,000 (above the ₹5L second tier) requires two distinct approvers.
    seedQuote("qte_tier_high", 50000101);
    const denied = await callRoute("POST", "/api/v1/procurement/quotes/qte_tier_high/award", {
      token: buyerTok, body: { notes: "tier" },
    });
    assert.equal(denied.status, 403);

    const first = await callRoute("POST", "/api/v1/procurement/quotes/qte_tier_high/award", {
      token: approverTok, body: { notes: "first approval" },
    });
    assert.equal(first.status, 200);
    assert.equal(first.body.po_status, "pending_approval");
    assert.equal(first.body.required_approvals, 2);
    const poId = first.body.po_id;

    const duplicate = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/approvals`, {
      token: approverTok, body: { reason: "duplicate" },
    });
    assert.equal(duplicate.status, 400);

    const second = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/approvals`, {
      token: approver2Tok, body: { reason: "second approval" },
    });
    assert.equal(second.status, 200);
    assert.equal(second.body.issued, true);
    assert.equal(second.body.po_status, "issued");

    const approvals = await callRoute("GET", `/api/v1/procurement/purchase-orders/${poId}/approvals`, {
      token: buyerTok,
    });
    assert.equal(approvals.status, 200);
    assert.equal(approvals.body.approvals.length, 2);

    const revised = await callRoute("POST", `/api/v1/procurement/purchase-orders/${poId}/revisions`, {
      token: approverTok,
      body: { reason: "Delivery address correction", delivery_address: "New Site, Nagercoil" },
    });
    assert.equal(revised.status, 200);
    assert.equal(revised.body.revision, 2);

    const revisions = await callRoute("GET", `/api/v1/procurement/purchase-orders/${poId}/revisions`, {
      token: buyerTok,
    });
    assert.equal(revisions.status, 200);
    assert.equal(revisions.body.revisions.length, 2);
  });

  it("Stage 5: buyer requests a revision, distinct approvers authorize it, then PO issues", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const state = activeMockDb.state;
    state.users.push({id:"usr_approver2",org_id:"org_builder",email:"second@test.in",full_name:"Second Approver",role:"approver",is_active:true});
    state.organizations.push({id:"org_other",name:"Other Builder",org_type:"builder",is_active:true});
    state.users.push({id:"usr_other_approver",org_id:"org_other",email:"other@test.in",full_name:"Other Approver",role:"approver",is_active:true});
    const token = name => serverAuth.signToken({sub:name});
    const buyer = token("usr_buyer"), approver1 = token("usr_approver"), approver2 = token("usr_approver2");
    const seed = (id,rev,rfq,amount,status="submitted") => {
      state.quotes.push({id,rfq_id:rfq,vendor_id:"vnd_a",quote_number:`QTE-${id}`,status,revision_number:rev,subtotal_paise:amount,tax_paise:0,delivery_paise:0,total_paise:amount,created_at:`2026-12-01T10:00:0${rev}Z`});
      state.quote_line_items.push({id:`qli_${id}`,quote_id:id,requirement_line_item_id:"rli_1",material_name:"OPC 53 Cement",quantity:100,unit:"Bags",unit_price_paise:Math.floor(amount/100),tax_rate_bps:0,tax_paise:0,total_paise:amount});
    };
    seed("qte_approval",1,"rfq_1",50000100);
    seed("qte_stale",1,"rfq_2",6000000);
    const action = (id,path,tok) => callRoute("POST",`/api/v1/procurement/quotes/${id}/${path}`,{token:tok,body:{}});
    assert.equal((await action("qte_approval","award",buyer)).status,403);
    assert.equal((await action("qte_approval","approval-request",buyer)).status,200);
    assert.equal((await action("qte_approval","approval-request",buyer)).body.outcome,"existing");
    assert.equal(state.quote_approval_requests.length,1);
    assert.equal(state.purchase_orders.length,0);
    assert.equal((await action("qte_approval","approval-decisions",buyer)).status,403);
    assert.equal((await action("qte_approval","approval-decisions",token("usr_other_approver"))).status,404);
    assert.equal((await callRoute("GET","/api/v1/procurement/approval-requests",{token:token("usr_other_approver")})).body.approvals.length,0);
    assert.equal((await action("qte_approval","approval-decisions",approver1)).body.approval.approvals_recorded,1);
    assert.equal((await action("qte_approval","approval-decisions",approver1)).body.outcome,"existing");
    assert.equal((await action("qte_approval","award",approver1)).status,409);
    assert.equal(state.purchase_orders.length,0);
    assert.equal((await action("qte_approval","approval-decisions",approver2)).body.approval.approval_status,"ready");
    const issued = await action("qte_approval","award",buyer);
    assert.equal(issued.status,200);
    assert.equal(issued.body.approval_status,"approved");
    assert.equal(state.purchase_orders.length,1);
    assert.deepEqual(state.purchase_order_approvals.map(a=>a.approver_user_id),["usr_approver","usr_approver2"]);
    assert.equal((await action("qte_stale","approval-request",buyer)).status,200);
    assert.equal((await action("qte_stale","approval-decisions",approver1)).status,200);
    seed("qte_newer",2,"rfq_2",6000100,"withdrawn");
    assert.equal((await action("qte_stale","award",buyer)).status,409);
    assert.equal(state.purchase_orders.length,1);
    const queue = await callRoute("GET","/api/v1/procurement/approval-requests",{token:buyer});
    assert.equal(queue.body.approvals.find(a=>a.quote_id==="qte_stale").approval_status,"stale");
  });

  it("Batch 13B: converts units deterministically and enforces graded vendor trust levels", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const adminTok = serverAuth.signToken({ sub: "usr_admin" });

    const units = await callRoute("GET", "/api/v1/catalogue/units");
    assert.equal(units.status, 200);
    assert.ok(units.body.units.some((u) => u.unit === "Kg"));

    const ok = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=1500&from_unit=kg&to_unit=tonnes"
    );
    assert.equal(ok.status, 200);
    assert.equal(ok.body.converted_quantity_value, 1.5);

    const bad = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=1&from_unit=kg&to_unit=litre"
    );
    assert.equal(bad.status, 400);

    const invalid = await callRoute("POST", "/api/v1/admin/vendors/vnd_a/trust-level", {
      token: adminTok,
      body: { trust_level: "diamond" },
    });
    assert.equal(invalid.status, 400);

    const trusted = await callRoute("POST", "/api/v1/admin/vendors/vnd_a/trust-level", {
      token: adminTok,
      body: { trust_level: "preferred" },
    });
    assert.equal(trusted.status, 200);
    assert.equal(trusted.body.trust_level, "preferred");
    assert.equal(trusted.body.is_verified, true);

    const unverified = await callRoute("POST", "/api/v1/admin/vendors/vnd_a/trust-level", {
      token: adminTok,
      body: { trust_level: "unverified" },
    });
    assert.equal(unverified.status, 200);
    assert.equal(unverified.body.is_verified, false);

    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const denied = await callRoute("POST", "/api/v1/admin/vendors/vnd_a/trust-level", {
      token: buyerTok,
      body: { trust_level: "trusted" },
    });
    assert.equal(denied.status, 403);
  });

  it("Batch 13C: material-aware unit conversion requires confirmation and refuses invented factors", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });

    // Cement 50 kg per bag: without confirmation the original is preserved.
    const pending = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=100&from_unit=Bags&to_unit=Tonnes&material=cement"
    );
    assert.equal(pending.status, 200);
    assert.equal(pending.body.confirmed, false);
    assert.equal(pending.body.requires_confirmation, true);
    assert.equal(pending.body.converted_quantity_value, 100); // untouched

    // With explicit confirmation the 0.05 t/bag factor is applied.
    const confirmed = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=200&from_unit=Bags&to_unit=Tonnes&material=cement&confirmed=true"
    );
    assert.equal(confirmed.status, 200);
    assert.equal(confirmed.body.confirmed, true);
    assert.equal(confirmed.body.converted_quantity_value, 10); // 200 x 0.05
    assert.equal(confirmed.body.from_unit, "Bags");
    assert.equal(confirmed.body.to_unit, "Tonnes");

    // Steel mass conversion (same-dimension) works without confirmation.
    const steel = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=2&from_unit=Tonnes&to_unit=Quintal&material=steel"
    );
    assert.equal(steel.status, 200);
    assert.equal(steel.body.converted_quantity_value, 20);

    // Bricks: explicit Thousand = 1000 pieces, confirmed.
    const bricks = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=2000&from_unit=Nos&to_unit=Thousand&material=bricks&confirmed=true"
    );
    assert.equal(bricks.status, 200);
    assert.equal(bricks.body.converted_quantity_value, 2);

    // Sand Load: no invented tractor-load size -> hard 400 even when confirmed.
    const sand = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=1&from_unit=Load&to_unit=Cft&material=sand&confirmed=true"
    );
    assert.equal(sand.status, 400);
    assert.match(sand.body.detail, /No reliable conversion rule/);

    // Unknown material conversion refused.
    const unknown = await callRoute(
      "GET",
      "/api/v1/catalogue/units/convert?quantity=10&from_unit=Bags&to_unit=Tonnes&material=bauxite"
    );
    assert.equal(unknown.status, 400);
  });

  it("Batch 14: warned Next-owned endpoints enforce auth and role boundaries with a sanitized admin overview", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const adminTok = serverAuth.signToken({ sub: "usr_admin", role: "admin", org_id: "org_admin", email: "admin@nanjilbuilds.in" });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer", role: "buyer", org_id: "org_builder", email: "buyer@kbuilders.in" });

    assert.equal((await callRoute("GET", "/api/v1/notifications/whatsapp/provider-status")).status, 401);
    const providerStatus = await callRoute("GET", "/api/v1/notifications/whatsapp/provider-status", { token: buyerTok });
    assert.equal(providerStatus.status, 200);
    assert.equal(providerStatus.body.provider, "mock");
    assert.equal(providerStatus.body.mock, true);
    assert.equal("access_token" in providerStatus.body, false);

    assert.equal((await callRoute("GET", "/api/v1/notifications/whatsapp/consent")).status, 401);
    const noPhoneConsent = await callRoute("GET", "/api/v1/notifications/whatsapp/consent", { token: buyerTok });
    assert.equal(noPhoneConsent.status, 400);
    const crossPhoneConsent = await callRoute("GET", "/api/v1/notifications/whatsapp/consent?phone=9842100001", { token: buyerTok });
    assert.equal(crossPhoneConsent.status, 403);

    assert.equal((await callRoute("GET", "/api/v1/vendors/me/quotes", { token: buyerTok })).status, 403);

    assert.equal((await callRoute("GET", "/api/v1/admin/integrations")).status, 401);
    assert.equal((await callRoute("GET", "/api/v1/admin/integrations", { token: buyerTok })).status, 403);

    activeMockDb.state.integrations.push({
      id: "intg_admin_view", org_id: "org_builder", provider: "generic", display_name: "Acme ERP",
      is_enabled: true, created_at: "2026-12-01T10:00:00.000Z", updated_at: "2026-12-01T10:05:00.000Z",
    });
    activeMockDb.state.integration_credentials.push({
      id: "cred_admin_view", org_id: "org_builder", integration_id: "intg_admin_view",
      is_active: true, revoked_at: null, last_used_at: "2026-12-02T09:00:00.000Z",
      created_at: "2026-12-01T10:00:00.000Z", api_key_hash: "hashsecretvalue",
    });
    activeMockDb.state.webhook_endpoints.push({
      id: "whk_admin_view", org_id: "org_builder", integration_id: "intg_admin_view",
      is_enabled: true, created_at: "2026-12-01T10:01:00.000Z", updated_at: "2026-12-01T10:01:00.000Z",
    });
    activeMockDb.state.webhook_deliveries.push({
      id: "whd_admin_view", org_id: "org_builder", integration_id: "intg_admin_view",
      status: "retrying", delivered_at: null, created_at: "2026-12-02T10:00:00.000Z",
    });

    const overview = await callRoute("GET", "/api/v1/admin/integrations", { token: adminTok });
    assert.equal(overview.status, 200);
    assert.equal(overview.body.integrations.length, 1);
    const item = overview.body.integrations[0];
    assert.equal(item.integration_id, "intg_admin_view");
    assert.equal(item.builder_name, "KBuilders Constructions");
    assert.equal(item.connection_status, "connected");
    assert.equal(item.is_active, true);
    assert.equal(item.created_at, "2026-12-01T10:00:00.000Z");
    assert.equal(item.last_successful_api_request, "2026-12-02T09:00:00.000Z");
    assert.equal(item.last_successful_webhook_delivery, null);
    assert.equal(item.failed_delivery_count, 1);
    const serialized = JSON.stringify(overview.body).toLowerCase();
    for (const forbidden of ["hashsecretvalue", "api_key_hash", "signing_secret", "akgcm_", "enc_v1:"]) {
      assert.equal(serialized.includes(forbidden), false, `admin overview leaked ${forbidden}`);
    }
  });

  it("Batch 15 (Stage 9): admin integration dashboard enforces authz, filters, secret redaction and containment actions", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const state = activeMockDb.state;
    state.organizations.push({ id: "org_builder2", name: "Other Builders Ltd", org_type: "builder", is_active: true });
    const adminTok = serverAuth.signToken({ sub: "usr_admin", role: "admin", org_id: "org_admin", email: "admin@nanjilbuilds.in" });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer", role: "buyer", org_id: "org_builder", email: "buyer@kbuilders.in" });

    state.integrations.push(
      {
        id: "intg_s9_a", org_id: "org_builder", provider: "generic", display_name: "Alpha ERP",
        is_enabled: true, created_at: "2026-12-01T10:00:00.000Z", updated_at: "2026-12-01T10:05:00.000Z",
      },
      {
        id: "intg_s9_b", org_id: "org_builder2", provider: "amal", display_name: "Beta Sync",
        is_enabled: true, created_at: "2026-12-01T11:00:00.000Z", updated_at: "2026-12-01T11:05:00.000Z",
      }
    );
    state.integration_credentials.push(
      {
        id: "cred_s9_a", org_id: "org_builder", integration_id: "intg_s9_a", is_active: true, revoked_at: null,
        last_used_at: "2026-12-02T09:00:00.000Z", key_label: "Primary key", key_prefix: "nb_test_abc123",
        created_at: "2026-12-01T10:00:00.000Z", api_key_hash: "topsecretcredentialhash", api_key_encrypted: "enc_v1:secretcopy",
      },
      {
        id: "cred_s9_b", org_id: "org_builder2", integration_id: "intg_s9_b", is_active: true, revoked_at: null,
        last_used_at: null, key_label: "Other key", key_prefix: "nb_test_other",
        created_at: "2026-12-01T11:00:00.000Z", api_key_hash: "otherhashsecret",
      }
    );
    state.webhook_endpoints.push(
      {
        id: "whk_s9_a", org_id: "org_builder", integration_id: "intg_s9_a",
        url: "https://example.com/hooks/alpha?token=supersecretquery", subscribed_events: '["rfq.created"]',
        is_enabled: true, secret_prefix: "whsec_ab", signing_secret_encrypted: "enc_v1:webhooksecret",
        last_verified_at: null, created_at: "2026-12-01T10:01:00.000Z", updated_at: "2026-12-01T10:01:00.000Z",
      },
      {
        id: "whk_s9_b", org_id: "org_builder2", integration_id: "intg_s9_b",
        url: "https://other.example/hooks/beta", subscribed_events: '["rfq.created"]',
        is_enabled: true, secret_prefix: "whsec_ot", signing_secret_encrypted: "enc_v1:otherwebhooksecret",
        last_verified_at: null, created_at: "2026-12-01T11:01:00.000Z", updated_at: "2026-12-01T11:01:00.000Z",
      }
    );
    state.webhook_deliveries.push(
      {
        id: "whd_s9_retry", webhook_endpoint_id: "whk_s9_a", integration_id: "intg_s9_a", org_id: "org_builder",
        event_id: "evt_s9_retry", event_type: "quote.submitted", entity_type: "rfq", entity_id: "rfq_s9",
        payload_json: "{}", attempt_count: 3, status: "retrying", last_http_status: 503,
        last_error: "upstream timeout", next_retry_at: "2026-12-21T12:00:00.000Z", delivered_at: null,
        created_at: "2026-12-02T10:00:00.000Z",
      },
      {
        id: "whd_s9_failed", webhook_endpoint_id: "whk_s9_a", integration_id: "intg_s9_a", org_id: "org_builder",
        event_id: "evt_s9_failed", event_type: "rfq.comparison_ready", entity_type: "rfq", entity_id: "rfq_s9",
        payload_json: "{}", attempt_count: 6, status: "failed", last_http_status: 500,
        last_error: "x".repeat(500), next_retry_at: null, delivered_at: null,
        created_at: "2026-12-02T09:00:00.000Z",
      },
      {
        id: "whd_s9_done", webhook_endpoint_id: "whk_s9_a", integration_id: "intg_s9_a", org_id: "org_builder",
        event_id: "evt_s9_done", event_type: "quote.submitted", entity_type: "rfq", entity_id: "rfq_s9",
        payload_json: "{}", attempt_count: 1, status: "delivered", last_http_status: 200,
        last_error: null, next_retry_at: null, delivered_at: "2026-12-01T12:00:00.000Z",
        created_at: "2026-12-01T12:00:00.000Z",
      }
    );
    state.webhook_scheduled_jobs.push(
      {
        id: "whj_s9_failed", org_id: "org_builder", integration_id: "intg_s9_a", rfq_id: "rfq_1",
        event_type: "rfq.comparison_ready", scheduled_for: "2026-12-01T12:30:00.000Z", status: "failed",
        dispatched_at: null, attempts: 3, last_error: "dispatcher exhausted retries",
        created_at: "2026-12-01T12:00:00.000Z",
      },
      {
        id: "whj_s9_pending", org_id: "org_builder", integration_id: "intg_s9_a", rfq_id: "rfq_1",
        event_type: "rfq.comparison_ready", scheduled_for: "2026-12-02T12:30:00.000Z", status: "pending",
        dispatched_at: null, attempts: 0, last_error: null, created_at: "2026-12-02T12:00:00.000Z",
      }
    );
    state.notification_logs.push({
      id: "not_s9_1", channel: "whatsapp", recipient: "9876543210", template_name: "purchase_order_issued",
      status: "failed", payload: "{}", created_at: "2026-12-02T12:00:00.000Z",
    });

    assert.equal((await callRoute("GET", "/api/v1/admin/integrations")).status, 401);
    assert.equal((await callRoute("GET", "/api/v1/admin/integrations", { token: buyerTok })).status, 403);
    assert.equal(
      (await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/disable", { token: buyerTok, body: {} })).status,
      403
    );
    assert.equal((await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/disable", { body: {} })).status, 401);
    assert.equal((await callRoute("GET", "/api/v1/admin/integrations?status=nope", { token: adminTok })).status, 400);
    assert.equal((await callRoute("GET", "/api/v1/admin/rfqs")).status, 401);
    assert.equal((await callRoute("GET", "/api/v1/admin/rfqs", { token: buyerTok })).status, 403);

    const overview = await callRoute("GET", "/api/v1/admin/integrations", { token: adminTok });
    assert.equal(overview.status, 200, JSON.stringify(overview.body));
    assert.equal(overview.body.integrations.length, 2);
    const row = overview.body.integrations.find((r) => r.integration_id === "intg_s9_a");
    assert.equal(row.builder_name, "KBuilders Constructions");
    assert.equal(row.health_status, "attention");
    assert.equal(row.retrying_delivery_count, 1);
    assert.equal(row.terminal_failure_count, 1);
    assert.equal(row.failed_delivery_count, 2);
    assert.equal(row.deliveries.total_count, 3);
    assert.equal(row.deliveries.retry_attempts_total, 7);
    assert.equal(row.scheduled_jobs.failed_count, 1);
    assert.equal(row.scheduled_jobs.pending_count, 1);
    assert.equal(row.scheduled_jobs.retry_attempts_total, 3);
    assert.ok(row.attention_reasons.includes("terminal_delivery_failures"));
    assert.ok(row.attention_reasons.includes("delivery_retries_pending"));
    assert.ok(row.attention_reasons.includes("scheduled_jobs_failed"));
    assert.equal(row.webhook.url, "https://example.com/hooks/alpha?…");
    assert.deepEqual(row.webhook.subscribed_events, ["rfq.created"]);
    const failedView = row.deliveries.recent.find((d) => d.status === "failed");
    assert.ok(failedView.last_error.length <= 301);
    assert.ok(overview.body.notifications.status_counts.failed >= 1);
    assert.ok(overview.body.notifications.recent.some((n) => n.recipient_masked === "***10"));

    const filtered = await callRoute("GET", "/api/v1/admin/integrations?org_id=org_builder2&status=connected", { token: adminTok });
    assert.equal(filtered.status, 200, JSON.stringify(filtered.body));
    assert.deepEqual(filtered.body.integrations.map((r) => r.integration_id), ["intg_s9_b"]);
    const search = await callRoute("GET", "/api/v1/admin/integrations?q=alpha&provider=generic", { token: adminTok });
    assert.equal(search.status, 200);
    assert.deepEqual(search.body.integrations.map((r) => r.integration_id), ["intg_s9_a"]);

    const serialized = JSON.stringify(overview.body).toLowerCase();
    for (const forbidden of [
      "topsecretcredentialhash", "otherhashsecret", "enc_v1:", "webhooksecret", "supersecretquery",
      "api_key_hash", "api_key_encrypted", "signing_secret", "9876543210",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `stage9 overview leaked ${forbidden}`);
    }

    // Containment: disable stops webhooks, enable leaves webhooks disabled, endpoint toggle works.
    const disable = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/disable", {
      token: adminTok,
      body: { reason: "compromised" },
    });
    assert.equal(disable.status, 200, JSON.stringify(disable.body));
    assert.equal(disable.body.is_enabled, false);
    assert.equal(disable.body.webhook_endpoints_disabled, 1);
    assert.equal(state.integrations.find((i) => i.id === "intg_s9_a").is_enabled, false);
    assert.equal(state.webhook_endpoints.find((e) => e.id === "whk_s9_a").is_enabled, false);

    const enable = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/enable", {
      token: adminTok,
      body: { reason: "false alarm" },
    });
    assert.equal(enable.status, 200, JSON.stringify(enable.body));
    assert.equal(state.integrations.find((i) => i.id === "intg_s9_a").is_enabled, true);
    assert.equal(state.webhook_endpoints.find((e) => e.id === "whk_s9_a").is_enabled, false);

    const epEnable = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/webhooks/whk_s9_a/enable", {
      token: adminTok,
      body: {},
    });
    assert.equal(epEnable.status, 200, JSON.stringify(epEnable.body));
    assert.equal(state.webhook_endpoints.find((e) => e.id === "whk_s9_a").is_enabled, true);

    // Credential revocation: single idempotent revoke, cross-integration 404, revoke-all.
    const revoke = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/credentials/cred_s9_a/revoke", {
      token: adminTok,
      body: { reason: "rotated" },
    });
    assert.equal(revoke.status, 200, JSON.stringify(revoke.body));
    assert.equal(revoke.body.already_revoked, false);
    assert.equal(revoke.body.credential.is_active, false);
    assert.equal(state.integration_credentials.find((c) => c.id === "cred_s9_a").is_active, false);
    assert.ok(state.integration_credentials.find((c) => c.id === "cred_s9_a").revoked_at);
    const revokeAgain = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/credentials/cred_s9_a/revoke", {
      token: adminTok,
      body: {},
    });
    assert.equal(revokeAgain.status, 200);
    assert.equal(revokeAgain.body.already_revoked, true);

    const crossCred = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_b/credentials/cred_s9_a/revoke", {
      token: adminTok,
      body: {},
    });
    assert.equal(crossCred.status, 404);
    const crossEp = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_b/webhooks/whk_s9_a/disable", {
      token: adminTok,
      body: {},
    });
    assert.equal(crossEp.status, 404);
    const missing = await callRoute("POST", "/api/v1/admin/integrations/intg_missing/disable", {
      token: adminTok,
      body: {},
    });
    assert.equal(missing.status, 404);

    state.integration_credentials.push({
      id: "cred_s9_a2", org_id: "org_builder", integration_id: "intg_s9_a", is_active: true, revoked_at: null,
      last_used_at: null, key_label: "Second key", key_prefix: "nb_test_second",
      created_at: "2026-12-02T11:00:00.000Z", api_key_hash: "secondhash",
    });
    const revokeAll = await callRoute("POST", "/api/v1/admin/integrations/intg_s9_a/credentials/revoke-all", {
      token: adminTok,
      body: { reason: "containment" },
    });
    assert.equal(revokeAll.status, 200, JSON.stringify(revokeAll.body));
    assert.equal(revokeAll.body.revoked_count, 1);
    assert.equal(state.integration_credentials.find((c) => c.id === "cred_s9_a2").is_active, false);
    assert.equal(state.integration_credentials.find((c) => c.id === "cred_s9_b").is_active, true);

    const auditActions = state.audit_logs.map((a) => a.action);
    for (const expected of [
      "ADMIN_INTEGRATIONS_VIEWED",
      "ADMIN_INTEGRATION_DISABLED",
      "ADMIN_INTEGRATION_ENABLED",
      "ADMIN_INTEGRATION_WEBHOOK_ENABLED",
      "ADMIN_INTEGRATION_CREDENTIAL_REVOKED",
      "ADMIN_INTEGRATION_CREDENTIALS_REVOKED_ALL",
    ]) {
      assert.ok(auditActions.includes(expected), `missing audit action ${expected}`);
    }
  });

  it("Admin RFQ monitor shows unawarded overdue records, searches and paginates read-only", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const state = activeMockDb.state;
    state.rfqs[0].submission_closes_at = "2000-01-01T00:00:00Z";
    state.rfqs[1].submission_closes_at = "2099-01-01T00:00:00Z";
    const tok = serverAuth.signToken({ sub: "usr_admin" });
    const open = await callRoute("GET", "/api/v1/admin/rfqs?status=active&limit=1&offset=1", { token: tok });
    assert.equal(open.status, 200, JSON.stringify(open.body));
    assert.equal(open.body.total, 2); assert.equal(open.body.rfqs.length, 1);
    const overdue = await callRoute("GET", "/api/v1/admin/rfqs?status=overdue&q=rfq%201", { token: tok });
    assert.equal(overdue.status, 200, JSON.stringify(overdue.body));
    assert.equal(overdue.body.total, 1); assert.equal(overdue.body.rfqs[0].id, "rfq_1");
    assert.equal(overdue.body.rfqs[0].overdue, true); assert.equal(overdue.body.rfqs[0].purchase_orders_count, 0);
    assert.equal(state.purchase_orders.length, 0); assert.equal(state.quotes.length, 0);
  });

  it("TASK 28D: public quotation GET is read-only and unsigned preview exposes no sensitive data", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a", "vnd_b"], auto_match: false },
    });
    assert.equal(invRes.status, 200, JSON.stringify(invRes.body));
    seedQuoteForRfq1({
      id: "qte_existing_preview",
      quoteNumber: "QTE-NGL-2026-0099",
      subtotal: 3800000,
      tax: 684000,
      delivery: 100000,
      total: 4584000,
    });
    const state = activeMockDb.state;
    const snapshot = () =>
      JSON.stringify({
        requirements: state.requirements,
        rfqs: state.rfqs,
        rfq_line_items: state.rfq_line_items,
        requirement_line_items: state.requirement_line_items,
        rfq_vendor_invitations: state.rfq_vendor_invitations,
        quotes: state.quotes,
        quote_line_items: state.quote_line_items,
        audit_logs: state.audit_logs,
        document_counters: state.document_counters,
      });
    const before = snapshot();

    const first = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1");
    assert.equal(first.status, 200);
    assert.equal(first.body.is_preview, true);
    assert.equal(first.body.can_submit, false);
    assert.equal(first.body.submission_mode, "read_only");
    assert.equal(first.body.invited_vendor, null);
    assert.deepEqual(first.body.line_items, []);
    assert.deepEqual(first.body.vendors, []);
    const serialized = JSON.stringify(first.body).toLowerCase();
    for (const forbidden of [
      "rfq_1",
      "rfq_number",
      "rfq-ngl",
      "qte-ngl",
      "kbuilders",
      "vadasery",
      "vnd_a",
      "vnd_b",
      "9842100001",
      "9842100002",
      "prj_1",
      "rli_1",
      "quotes_count",
      "invited_vendors_count",
      "requirement_line_item_id",
    ]) {
      assert.equal(serialized.includes(forbidden), false, `unsigned preview leaked ${forbidden}: ${serialized}`);
    }
    assert.equal(snapshot(), before, "unsigned preview GET must not mutate any procurement state");

    const second = await callRoute("GET", "/api/v1/procurement/public-form/rfq_1");
    assert.equal(second.status, 200);
    assert.equal(second.body.can_submit, false);
    assert.equal(snapshot(), before, "repeat unsigned preview GET must remain read-only");

    const byReq = await callRoute("GET", "/api/v1/procurement/public-form/req_1");
    assert.equal(byReq.status, 200);
    assert.equal(byReq.body.can_submit, false);
    assert.equal(byReq.body.submission_mode, "read_only");
    assert.equal(byReq.body.invited_vendor, null);
    assert.equal(snapshot(), before, "requirement-ref preview GET must remain read-only");
  });

  it("TASK 28D: bound invitation tokens enforce binding, expiry, revocation, decline and cross-vendor isolation", async () => {
    activeMockDb = createMockDb({ lifecycleColumnsPresent: true });
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const vendorATok = serverAuth.signToken({ sub: "usr_va" });
    const vendorBTok = serverAuth.signToken({ sub: "usr_vb" });
    const invRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invite-links", {
      token: buyerTok,
      body: { vendor_ids: ["vnd_a", "vnd_b"], auto_match: false },
    });
    assert.equal(invRes.status, 200, JSON.stringify(invRes.body));
    const invA = invRes.body.invited_vendors.find((x) => x.vendor_id === "vnd_a");
    const invB = invRes.body.invited_vendors.find((x) => x.vendor_id === "vnd_b");
    assert.ok(invA?.signed_path && invB?.signed_path);
    const tokenA = decodeURIComponent(invA.signed_path.split("t=")[1]);
    const tokenB = decodeURIComponent(invB.signed_path.split("t=")[1]);
    const state = activeMockDb.state;
    const recA = state.rfq_vendor_invitations.find((x) => x.rfq_id === "rfq_1" && x.vendor_id === "vnd_a");
    const recB = state.rfq_vendor_invitations.find((x) => x.rfq_id === "rfq_1" && x.vendor_id === "vnd_b");
    assert.ok(recA?.id && recA?.token_nonce);
    assert.ok(recB?.id && recB?.token_nonce);
    assert.notEqual(recA.token_nonce, recB.token_nonce);
    assert.equal(invA.signed_path.includes(recA.token_nonce), false, "signed path must not expose raw invitation nonce");

    // Valid unauthenticated recipient view: works, is supplier-specific, and remains read-only
    const view = await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`);
    assert.equal(view.status, 200);
    assert.equal(view.body.can_submit, true);
    assert.equal(view.body.submission_mode, "signed_link");
    assert.equal(view.body.invited_vendor.id, "vnd_a");
    assert.equal(view.body.invited_vendor.locked, true);
    assert.equal(view.body.rfq_id, "rfq_1");
    assert.equal(view.body.line_items.length, 1);
    assert.equal(view.body.line_items[0].material_name, "OPC 53 Cement");
    const viewJson = JSON.stringify(view.body);
    assert.equal(viewJson.includes(recA.token_nonce), false);
    assert.equal(viewJson.includes(recA.id), false);
    assert.equal(viewJson.includes("token_nonce"), false);
    assert.equal(viewJson.includes("vnd_b"), false);
    assert.equal(viewJson.includes("9842100002"), false);
    assert.deepEqual(view.body.vendors, []);
    assert.equal(recA.status, "invited");
    assert.equal(recA.first_opened_at ?? null, null);
    assert.equal(recA.first_responded_at ?? null, null);
    const quoteCountBefore = state.quotes.length;

    // Tampered signature is rejected and only yields a sanitized read-only preview
    const tampered = tokenA.slice(0, -2) + (tokenA.slice(-2) === "aa" ? "bb" : "aa");
    assert.notEqual(tampered, tokenA);
    const tamperedView = await callRoute("GET", `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tampered)}`);
    assert.equal(tamperedView.status, 200);
    assert.equal(tamperedView.body.is_preview, true);
    assert.equal(tamperedView.body.can_submit, false);
    assert.equal(tamperedView.body.submission_mode, "read_only");
    assert.equal(tamperedView.body.invited_vendor, null);
    assert.deepEqual(tamperedView.body.line_items, []);
    assert.deepEqual(tamperedView.body.vendors, []);
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tampered }),
      })).status,
      403
    );

    // Validly signed tokens with stale nonce or another vendor's invitation id are rejected against DB binding
    const wrongNonceToken = serverAuth.signVendorInviteToken(
      "rfq_1",
      "vnd_a",
      recA.id,
      "wrong-nonce-value",
      Math.floor(Date.now() / 1000) + 3600
    );
    const wrongNonceView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(wrongNonceToken)}`
    );
    assert.equal(wrongNonceView.status, 200);
    assert.equal(wrongNonceView.body.can_submit, false);
    assert.equal(wrongNonceView.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: wrongNonceToken }),
      })).status,
      403
    );
    const wrongInviteIdToken = serverAuth.signVendorInviteToken(
      "rfq_1",
      "vnd_a",
      recB.id,
      recA.token_nonce,
      Math.floor(Date.now() / 1000) + 3600
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: wrongInviteIdToken }),
      })).status,
      403
    );

    // Wrong vendor, token swap, wrong RFQ, and signed-token/session mismatch are rejected
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA, vendor_id: "vnd_b" }),
      })).status,
      403
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenB, vendor_id: "vnd_a" }),
      })).status,
      403
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_2", { invite_token: tokenA }),
      })).status,
      403
    );
    const wrongRfqView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_2?t=${encodeURIComponent(tokenA)}`
    );
    assert.equal(wrongRfqView.status, 200);
    assert.equal(wrongRfqView.body.can_submit, false);
    assert.equal(wrongRfqView.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vendorATok,
        body: sampleQuoteBody("rfq_1", { invite_token: tokenB }),
      })).status,
      403
    );
    const mismatchView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenB)}`,
      { token: vendorATok }
    );
    assert.equal(mismatchView.status, 200);
    assert.equal(mismatchView.body.can_submit, false);
    assert.equal(mismatchView.body.submission_mode, "read_only");
    assert.equal(state.quotes.length, quoteCountBefore);

    // Expired JWT claim is rejected
    const expiredJwt = serverAuth.signVendorInviteToken(
      "rfq_1",
      "vnd_a",
      recA.id,
      recA.token_nonce,
      Math.floor(Date.now() / 1000) - 120
    );
    const expiredJwtView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(expiredJwt)}`
    );
    assert.equal(expiredJwtView.status, 200);
    assert.equal(expiredJwtView.body.can_submit, false);
    assert.equal(expiredJwtView.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: expiredJwt }),
      })).status,
      403
    );

    // DB-backed expiry is enforced even for a still-valid JWT and hides the signed path from builder detail
    recA.token_expires_at = new Date(Date.now() - 60 * 1000).toISOString();
    const dbExpiredView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`
    );
    assert.equal(dbExpiredView.status, 200);
    assert.equal(dbExpiredView.body.can_submit, false);
    assert.equal(dbExpiredView.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
      })).status,
      403
    );
    const expiredDetail = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1", { token: buyerTok });
    assert.equal(expiredDetail.status, 200);
    const expiredInv = expiredDetail.body.invited_vendors.find((x) => x.vendor_id === "vnd_a");
    assert.equal(expiredInv.status, "invited");
    assert.equal(expiredInv.signed_path, null);
    recA.token_expires_at = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    // Revocation immediately invalidates the bound token and hides it from detail/list views
    const revRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/invitations/vnd_b/revoke", {
      token: buyerTok,
    });
    assert.equal(revRes.status, 200, JSON.stringify(revRes.body));
    assert.equal(revRes.body.status, "revoked");
    assert.equal(recB.status, "revoked");
    assert.ok(recB.revoked_at);
    const revokedView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenB)}`
    );
    assert.equal(revokedView.status, 200);
    assert.equal(revokedView.body.can_submit, false);
    assert.equal(revokedView.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenB }),
      })).status,
      403
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vendorBTok,
        body: sampleQuoteBody("rfq_1"),
      })).status,
      403
    );
    const revokedDetail = await callRoute("GET", "/api/v1/procurement/rfqs/rfq_1", { token: buyerTok });
    assert.equal(revokedDetail.status, 200);
    const revokedInv = revokedDetail.body.invited_vendors.find((x) => x.vendor_id === "vnd_b");
    assert.equal(revokedInv.status, "revoked");
    assert.equal(revokedInv.signed_path, null);
    const vendorBList = await callRoute("GET", "/api/v1/procurement/rfqs", { token: vendorBTok });
    assert.equal(vendorBList.status, 200);
    assert.equal(vendorBList.body.some((x) => x.id === "rfq_1"), false);

    // Declined invitation is rejected for both signed-link and authenticated vendor flows
    recA.status = "declined";
    const declinedView = await callRoute(
      "GET",
      `/api/v1/procurement/public-form/rfq_1?t=${encodeURIComponent(tokenA)}`
    );
    assert.equal(declinedView.status, 200);
    assert.equal(declinedView.body.can_submit, false);
    assert.equal(declinedView.body.submission_mode, "read_only");
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        body: sampleQuoteBody("rfq_1", { invite_token: tokenA }),
      })).status,
      403
    );
    assert.equal(
      (await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vendorATok,
        body: sampleQuoteBody("rfq_1"),
      })).status,
      403
    );
    assert.equal(state.quotes.length, quoteCountBefore);
    assert.equal(state.rfq_vendor_invitations.find((x) => x.id === recA.id).status, "declined");
  });
});
