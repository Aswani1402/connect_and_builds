const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-web-int-test-"));

process.env.JWT_SECRET_KEY = "isolated_int_jwt_secret_key_min_32_characters";
process.env.SECRET_KEY = process.env.JWT_SECRET_KEY;
process.env.RFQ_INVITE_SECRET = "isolated_int_rfq_invite_secret_32_characters";

function compileFiles() {
  const files = [
    path.join(WEB_ROOT, "src", "lib", "requirement-intake.ts"),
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
    path.join(WEB_ROOT, "src", "app", "api", "v1", "catalogue", "categories", "route.ts"),
    path.join(WEB_ROOT, "src", "app", "api", "v1", "catalogue", "materials", "route.ts"),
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
    outDir: TMP_DIR,
    paths: { "@/*": ["src/*"] },
  };
  const program = ts.createProgram(files, options, ts.createCompilerHost(options));
  const emit = program.emit();
  const diags = ts.getPreEmitDiagnostics(program).concat(emit.diagnostics);
  if (diags.length > 0) {
    throw new Error(ts.formatDiagnosticsWithColorAndContext(diags, {
      getCurrentDirectory: () => WEB_ROOT,
      getCanonicalFileName: (f) => f,
      getNewLine: () => "\n",
    }));
  }
}

compileFiles();

let mockDbConfigured = true;
const mockState = {
  organizations: [
    { id: "org_b1", name: "Builder One Ltd", org_type: "builder", is_active: true },
    { id: "org_v1", name: "Vendor One", org_type: "vendor", is_active: true },
  ],
  users: [
    { id: "usr_b1", org_id: "org_b1", email: "b1@test.in", full_name: "Builder One", role: "buyer", is_active: true },
    { id: "usr_a1", org_id: "org_b1", email: "a1@test.in", full_name: "Approver One", role: "approver", is_active: true },
  ],
  material_categories: [{ id: "cat_1", name: "Cement & Concrete", slug: "cement-concrete" }],
  material_subcategories: [{ id: "sub_1", category_id: "cat_1", name: "OPC Cement", slug: "opc-cement" }],
  materials: [
    {
      id: "mat_1",
      category_id: "cat_1",
      subcategory_id: "sub_1",
      material_code: "MAT-000001",
      name: "OPC 53 Grade Cement",
      unit: "Bags",
      spec: "50kg Bag",
      grade_variant: "53 Grade",
      is_active: true,
    },
  ],
  material_aliases: [{ id: "mal_1", material_id: "mat_1", alias_name: "Portland 53 Cement", locale: "en" }],
  service_categories: [{ id: "scat_1", name: "Earthwork", slug: "earthwork", description: "Excavation", sort_order: 1, is_active: true }],
  services: [
    {
      id: "svc_1",
      service_category_id: "scat_1",
      service_code: "SRV-0101",
      name: "JCB Backhoe Loader",
      slug: "jcb-backhoe-loader",
      provider_type: "equipment_rental",
      pricing_unit: "Hour",
      description: "Backhoe hire",
      rfq_details_prompt: "Specify site hours",
      is_active: true,
    },
  ],
  vendors: [
    { id: "vnd_pub", org_id: "org_v1", name: "Public Depot", phone: "9842100001", town: "Nagercoil", pincode: "629001", district: "Kanyakumari", state: "Tamil Nadu", is_verified: true, verification_status: "verified", is_active: true, is_public_directory: true, products_summary: "Cement" },
  ],
  vendor_materials: [{ id: "vm_1", vendor_id: "vnd_pub", material_id: "mat_1", mapping_status: "verified", mapping_source: "admin", vendor_unit: "Bags", is_active: true }],
  vendor_services: [],
  vendor_phone_confirmations: [],
  whatsapp_otps: [],
  vendor_categories: [],
  projects: [{ id: "prj_1", org_id: "org_b1", name: "Site A", project_code: "PRJ-001", site_address: "Nagercoil", town: "Nagercoil", status: "active" }],
  requirements: [],
  requirement_line_items: [],
  rfqs: [],
  rfq_line_items: [],
  active_rfq_line_item_claims: [],
  rfq_vendor_invitations: [],
  quotes: [],
  quote_line_items: [],
  purchase_orders: [],
  integrations: [],
  integration_credentials: [],
  webhook_endpoints: [],
  webhook_deliveries: [],
  inbound_idempotency_records: [],
  amal_sync_logs: [],
  external_vendor_references: [],
  document_counters: [],
  audit_logs: [],
};

const integrationInviteRow = (id, rfqId, vendorId) => ({
  id,
  rfq_id: rfqId,
  vendor_id: vendorId,
  status: "invited",
  token_nonce: crypto.randomBytes(24).toString("hex"),
  revoked_at: null,
  token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  created_at: new Date().toISOString(),
  updated_at: new Date().toISOString(),
});

function integrationSnapshot() {
  return JSON.parse(
    JSON.stringify({
      projects: mockState.projects,
      requirements: mockState.requirements,
      requirement_line_items: mockState.requirement_line_items,
      rfqs: mockState.rfqs,
      rfq_line_items: mockState.rfq_line_items,
      active_rfq_line_item_claims: mockState.active_rfq_line_item_claims,
      rfq_vendor_invitations: mockState.rfq_vendor_invitations,
      vendors: mockState.vendors,
      external_vendor_references: mockState.external_vendor_references,
      inbound_idempotency_records: mockState.inbound_idempotency_records,
      amal_sync_logs: mockState.amal_sync_logs,
    })
  );
}
function restoreMock(snap) {
  for (const key of Object.keys(snap)) mockState[key] = snap[key];
}

function runInboundCreateMock(p) {
  const existingIdem = mockState.inbound_idempotency_records.find(
    (r) => r.integration_id === p.integration_id && r.idempotency_key === p.idempotency_key
  );
  if (existingIdem) return { outcome: "existing", existing: { ...existingIdem } };
  const existingExt = mockState.requirements.find(
    (r) => r.org_id === p.org_id && r.external_id === p.builder_ref
  );
  if (existingExt) {
    const existingRfq = mockState.rfqs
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
  const snap = integrationSnapshot();
  try {
    mockState.inbound_idempotency_records.push({
      id: p.claim_id,
      integration_id: p.integration_id,
      org_id: p.org_id,
      idempotency_key: p.idempotency_key,
      external_ref: p.builder_ref,
      request_hash: p.request_hash,
      response_status: 102,
      response_body: "{}",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    let projectId = p.project_id;
    if (!projectId) {
      const proj = p.project || {};
      projectId = proj.id;
      mockState.projects.push({
        id: proj.id,
        org_id: p.org_id,
        name: proj.name,
        project_code: proj.project_code,
        site_address: proj.site_address || "",
        town: proj.town || "",
        pincode: proj.pincode || "",
        status: "active",
      });
    } else if (!mockState.projects.some((x) => x.id === projectId && x.org_id === p.org_id)) {
      throw new Error("project not found for organisation");
    }
    const ts = new Date().toISOString();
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
    mockState.requirements.push(reqRow);
    for (const item of p.items || []) {
      mockState.requirement_line_items.push({
        id: item.id,
        requirement_id: p.requirement_id,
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
    mockState.rfqs.push(rfqRow);
    for (const item of p.items || []) {
      mockState.rfq_line_items.push({
        id: item.rfq_line_item_id,
        rfq_id: p.rfq_id,
        requirement_line_item_id: item.id,
      });
      if (!mockState.active_rfq_line_item_claims.some((c) => c.requirement_line_item_id === item.id)) {
        mockState.active_rfq_line_item_claims.push({
          requirement_line_item_id: item.id,
          rfq_id: p.rfq_id,
        });
      }
    }
    let invited = 0;
    for (const nv of p.nanjil_vendors || []) {
      const vendor = mockState.vendors.find(
        (v) => v.id === nv.vendor_id && v.is_active === true && v.is_public_directory === true
      );
      if (!vendor) continue;
      if (!mockState.rfq_vendor_invitations.some((i) => i.rfq_id === p.rfq_id && i.vendor_id === vendor.id)) {
        mockState.rfq_vendor_invitations.push(integrationInviteRow(nv.invitation_id, p.rfq_id, vendor.id));
        invited += 1;
      }
    }
    for (const ext of p.external_vendors || []) {
      let shadowId = mockState.external_vendor_references.find(
        (e) => e.org_id === p.org_id && e.external_vendor_ref === ext.vendor_ref
      )?.shadow_vendor_id;
      if (!shadowId) {
        shadowId = ext.shadow_vendor_id;
        mockState.vendors.push({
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
        });
        mockState.external_vendor_references.push({
          id: ext.evr_id,
          org_id: p.org_id,
          integration_id: p.integration_id,
          external_vendor_ref: ext.vendor_ref,
          vendor_name: ext.vendor_name,
          contact_hint: ext.contact_hint || null,
          shadow_vendor_id: shadowId,
        });
      }
      if (!mockState.rfq_vendor_invitations.some((i) => i.rfq_id === p.rfq_id && i.vendor_id === shadowId)) {
        mockState.rfq_vendor_invitations.push(integrationInviteRow(ext.invitation_id, p.rfq_id, shadowId));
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
    if (mockState.failInboundAmalLog) {
      const err = mockState.failInboundAmalLog;
      mockState.failInboundAmalLog = null;
      throw err;
    }
    mockState.amal_sync_logs.push({
      id: p.amal_log_id,
      org_id: p.org_id,
      external_indent_id: String(p.builder_ref || "").slice(0, 100),
      status: "processed",
      requirement_id: p.requirement_id,
      request_payload: JSON.stringify(p.raw_payload),
      response_payload: JSON.stringify(resp),
      error_message: null,
      created_at: ts,
      updated_at: ts,
    });
    const claim = mockState.inbound_idempotency_records.find((r) => r.id === p.claim_id);
    claim.external_ref = p.builder_ref;
    claim.requirement_id = p.requirement_id;
    claim.rfq_id = p.rfq_id;
    claim.response_status = 200;
    claim.response_body = JSON.stringify(resp);
    return {
      outcome: "created",
      response: resp,
      requirement: reqRow,
      rfq: rfqRow,
      project: mockState.projects.find((x) => x.id === projectId),
      req_title: p.title,
      invited_count: invited,
    };
  } catch (e) {
    restoreMock(snap);
    throw e;
  }
}

function runReviseRfqMock(p) {
  const old = mockState.rfqs.find((r) => r.id === p.old_rfq_id && r.org_id === p.org_id);
  if (!old) return { outcome: "not_found" };
  if (["awarded", "cancelled"].includes(String(old.status || "").toLowerCase())) {
    return { outcome: "invalid_status", status: old.status };
  }
  const req = mockState.requirements.find((r) => r.id === old.requirement_id);
  if (!req) return { outcome: "requirement_not_found" };
  const snap = integrationSnapshot();
  try {
    const ts = new Date().toISOString();
    const newItems = Array.isArray(p.items) ? p.items : [];
    if (newItems.length > 0) {
      for (const item of newItems) {
        mockState.requirement_line_items.push({
          id: item.id,
          requirement_id: req.id,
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
    const oldRliIds = mockState.rfq_line_items
      .filter((x) => x.rfq_id === old.id)
      .map((x) => x.requirement_line_item_id);
    mockState.active_rfq_line_item_claims = mockState.active_rfq_line_item_claims.filter((c) => c.rfq_id !== old.id);
    old.status = "closed";
    old.updated_at = ts;
    if (mockState.failReviseAfterClose) {
      const err = mockState.failReviseAfterClose;
      mockState.failReviseAfterClose = null;
      throw err;
    }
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
    mockState.rfqs.push(newRfq);
    if (newItems.length > 0) {
      newItems.forEach((item, idx) => {
        mockState.rfq_line_items.push({
          id: (p.rfq_line_item_ids || [])[idx] || `rfl_${crypto.randomBytes(12).toString("hex")}`,
          rfq_id: newRfq.id,
          requirement_line_item_id: item.id,
        });
        if (!mockState.active_rfq_line_item_claims.some((c) => c.requirement_line_item_id === item.id)) {
          mockState.active_rfq_line_item_claims.push({
            requirement_line_item_id: item.id,
            rfq_id: newRfq.id,
          });
        }
      });
    } else {
      for (const rliId of oldRliIds) {
        mockState.rfq_line_items.push({
          id: `rfl_${crypto.randomBytes(12).toString("hex")}`,
          rfq_id: newRfq.id,
          requirement_line_item_id: rliId,
        });
        if (!mockState.active_rfq_line_item_claims.some((c) => c.requirement_line_item_id === rliId)) {
          mockState.active_rfq_line_item_claims.push({
            requirement_line_item_id: rliId,
            rfq_id: newRfq.id,
          });
        }
      }
    }
    for (const inv of mockState.rfq_vendor_invitations.filter((i) => i.rfq_id === old.id)) {
      if (["declined", "revoked"].includes(String(inv.status || "").toLowerCase())) continue;
      if (!mockState.rfq_vendor_invitations.some((i) => i.rfq_id === newRfq.id && i.vendor_id === inv.vendor_id)) {
        mockState.rfq_vendor_invitations.push(
          integrationInviteRow(`rvi_${crypto.randomBytes(12).toString("hex")}`, newRfq.id, inv.vendor_id)
        );
      }
    }
    return {
      outcome: "revised",
      rfq: newRfq,
      previous_rfq_id: old.id,
      revision: Number(p.revision),
      requirement: req,
    };
  } catch (e) {
    restoreMock(snap);
    throw e;
  }
}

async function mockSql(rawQuery, params = []) {
  const q = rawQuery.replace(/\s+/g, " ").trim().toLowerCase();
  if (q === "select nanjil_inbound_create_requirement($1::jsonb) as result") {
    return [{ result: runInboundCreateMock(JSON.parse(params[0])) }];
  }
  if (q === "select nanjil_revise_rfq($1::jsonb) as result") {
    return [{ result: runReviseRfqMock(JSON.parse(params[0])) }];
  }
  if (q.startsWith("select") && q.includes("as code from")) {
    const tblMatch = q.match(/from\s+([a-z_]+)/);
    const colMatch = q.match(/select\s+([a-z_]+)\s+as\s+code/);
    if (!tblMatch || !colMatch) return [];
    const rows = (mockState[tblMatch[1]] || []).filter((r) =>
      String(r[colMatch[1]] || "").startsWith(String(params[0] || "").replace(/%$/, ""))
    );
    return rows.map((r) => ({ code: r[colMatch[1]] }));
  }
  if (q.includes("information_schema.columns")) return [{ c: 2 }];
  if (q.includes("information_schema.tables")) return [{ c: 1 }];
  if (q.startsWith("insert into audit_logs")) return [];
  if (q.startsWith("select u.id, u.email")) {
    const u = mockState.users.find((x) => x.id === params[0]);
    if (!u) return [];
    const o = mockState.organizations.find((x) => x.id === u.org_id);
    return [{ ...u, org_type: o?.org_type, org_name: o?.name }];
  }
  if (q.startsWith("select c.id, c.name, c.slug")) {
    return mockState.material_categories.map((c) => ({ ...c, material_count: 1, subcategory_count: 1 }));
  }
  if (q.startsWith("select count(*)::int as total from materials")) return [{ total: 1 }];
  if (q.startsWith("select m.id, m.material_code, m.name")) {
    return mockState.materials.map((m) => ({ ...m, category_name: "Cement & Concrete", subcategory_name: "OPC Cement" }));
  }
  if (q.startsWith("select material_id, alias_name from material_aliases")) {
    return mockState.material_aliases;
  }
  if (q.startsWith("select * from organizations where id = $1")) return mockState.organizations.filter((x) => x.id === params[0]);
  if (q.startsWith("select * from integrations where org_id = $1") && q.includes("order by created_at")) return mockState.integrations.filter((x) => x.org_id === params[0]);
  if (q.startsWith("select * from integrations where org_id = $1 and is_enabled = true")) return mockState.integrations.filter((x) => x.org_id === params[0] && x.is_enabled);
  if (q.startsWith("select * from integrations where id = $1")) return mockState.integrations.filter((x) => x.id === params[0]);
  if (q.startsWith("insert into integrations")) {
    const row = { id: params[0], org_id: params[1], provider: "generic", display_name: params[2], is_enabled: true, created_at: new Date().toISOString() };
    mockState.integrations.push(row);
    return [row];
  }
  if (q.startsWith("select * from integration_credentials where org_id = $1")) return mockState.integration_credentials.filter((x) => x.org_id === params[0]);
  if (q.startsWith("select * from integration_credentials where api_key_hash = $1")) return mockState.integration_credentials.filter((x) => x.api_key_hash === params[0]);
  if (q.startsWith("insert into integration_credentials")) {
    const row = { id: params[0], org_id: params[1], integration_id: params[2], integration_name: params[3], client_id: params[4], key_prefix: params[5], api_key_hash: params[6], created_by: params[7], is_active: true, created_at: new Date().toISOString(), revoked_at: null, last_used_at: null };
    mockState.integration_credentials.push(row);
    return [row];
  }
  if (q.startsWith("update integration_credentials set is_active = false")) {
    const c = mockState.integration_credentials.find((x) => x.id === params[0] && x.org_id === params[1]);
    if (!c) return [];
    c.is_active = false;
    c.revoked_at = new Date().toISOString();
    return [c];
  }
  if (q.startsWith("update integration_credentials set last_used_at")) return [];
  if (q.startsWith("select * from webhook_endpoints where integration_id = $1 and is_enabled = true")) {
    return mockState.webhook_endpoints.filter((x) => x.integration_id === params[0] && x.is_enabled);
  }
  if (q.startsWith("select * from webhook_endpoints where integration_id = $1")) {
    return mockState.webhook_endpoints.filter((x) => x.integration_id === params[0]);
  }
  if (q.startsWith("select * from webhook_endpoints where id = $1")) {
    return mockState.webhook_endpoints.filter((x) => x.id === params[0]);
  }
  if (q.startsWith("insert into webhook_endpoints")) {
    const row = { id: params[0], integration_id: params[1], org_id: params[2], url: params[3], signing_secret_encrypted: params[4], secret_prefix: params[5], subscribed_events: params[6], is_enabled: params[7], updated_at: new Date().toISOString() };
    mockState.webhook_endpoints.push(row);
    return [row];
  }
  if (q.startsWith("select * from webhook_deliveries where org_id = $1")) return mockState.webhook_deliveries.filter((x) => x.org_id === params[0]);
  if (q.startsWith("select * from webhook_deliveries where id = $1")) return mockState.webhook_deliveries.filter((x) => x.id === params[0]);
  if (q.startsWith("insert into webhook_deliveries")) {
    const row = { id: params[0], webhook_endpoint_id: params[1], integration_id: params[2], org_id: params[3], event_id: params[4], event_type: params[5], entity_type: params[6], entity_id: params[7], payload_json: params[8], attempt_count: 0, status: "pending", created_at: new Date().toISOString() };
    mockState.webhook_deliveries.push(row);
    return [row];
  }
  if (q.startsWith("update webhook_deliveries")) {
    const id = params[params.length - 1];
    const row = mockState.webhook_deliveries.find((x) => x.id === id);
    if (!row) return [];
    row.attempt_count = params[0];
    if (q.includes("status = 'delivered'")) {
      row.status = "delivered";
      row.last_http_status = params[1];
      row.last_error = null;
      row.delivered_at = new Date().toISOString();
    } else if (q.includes("status = 'retrying'")) {
      row.status = "retrying";
      row.last_http_status = params[1];
      row.last_error = params[2];
      row.next_retry_at = params[3];
    }
    return [row];
  }
  if (q.startsWith("select * from inbound_idempotency_records")) {
    return mockState.inbound_idempotency_records.filter((x) => x.integration_id === params[0] && x.idempotency_key === params[1]);
  }
  if (q.startsWith("insert into inbound_idempotency_records")) {
    const row = { id: params[0], integration_id: params[1], org_id: params[2], idempotency_key: params[3], request_hash: params[4], entity_id: params[5], response_body: params[6] };
    mockState.inbound_idempotency_records.push(row);
    return [row];
  }
  if (q.startsWith("select * from requirements where org_id = $1 and external_id = $2")) {
    return mockState.requirements.filter((x) => x.org_id === params[0] && x.external_id === params[1]);
  }
  if (q.startsWith("select * from requirements where org_id = $1 and (integration_id is not null")) {
    return mockState.requirements.filter((x) => x.org_id === params[0]);
  }
  if (q.includes("from projects where id = $1 and org_id = $2")) {
    return mockState.projects.filter((x) => x.id === params[0] && x.org_id === params[1]);
  }
  if (q.startsWith("select * from rfqs where requirement_id = $1")) {
    return mockState.rfqs.filter((x) => x.requirement_id === params[0]);
  }
  if (q.startsWith("select count(*)::int as c from quotes where rfq_id = $1")) {
    return [{ c: mockState.quotes.filter((x) => x.rfq_id === params[0]).length }];
  }
  if (q.startsWith("select * from projects where org_id = $1")) {
    return mockState.projects.filter((x) => x.org_id === params[0]);
  }
  if (q.startsWith("select * from users where org_id = $1")) {
    return mockState.users.filter((x) => x.org_id === params[0]);
  }
  if (q.startsWith("insert into document_counters")) {
    const key = params[0];
    let c = mockState.document_counters.find((x) => x.counter_key === key);
    if (!c) { c = { counter_key: key, last_value: 1 }; mockState.document_counters.push(c); }
    else c.last_value += 1;
    return [c];
  }
  if (q.startsWith("select m.*, s.name as subcat_name from materials")) {
    return mockState.materials.filter((m) => m.name.toLowerCase() === String(params[0]).toLowerCase()).map((m) => ({ ...m, subcat_name: "OPC Cement" }));
  }
  if (q.startsWith("select m.*, s.name as subcat_name from material_aliases")) return [];
  if (q.startsWith("select s.*, sc.name as cat_name from services s")) {
    return mockState.services
      .filter((s) => s.id === params[0] || s.service_code === params[0] || s.slug === params[0])
      .map((s) => {
        const cat = mockState.service_categories.find((c) => c.id === s.service_category_id);
        return { ...s, cat_name: cat?.name || "Earthwork" };
      });
  }
  if (q.startsWith("select v.id, exists (") && q.includes("as phone_confirmed_by_builder")) {
    // The real handler must request current-number, post-call and non-mock evidence.
    assert.match(q, /vpc.confirmed_after_call = true/);
    assert.match(q, /vpc.invalidated_at is null/);
    assert.ok(q.includes("wot.provider_message_id not like 'wamid.mock.%'"));
    assert.ok(q.includes("wot.purpose = 'vendor_verify:' || v.id"));
    const digits = (number) => String(number || "").replace(/[^0-9]/g, "").slice(-10);
    return mockState.vendors.filter(v => params.includes(v.id)).map(v => ({
      id: v.id,
      phone: v.phone,
      phone_confirmed_by_builder: mockState.vendor_phone_confirmations.some(p =>
        p.vendor_id === v.id && p.status === "confirmed" && p.confirmed_after_call && !p.invalidated_at &&
        digits(p.phone_normalized).length === 10 && digits(p.phone_normalized) === digits(v.phone)),
      phone_confirmed_by_vendor: mockState.whatsapp_otps.some(p =>
        p.purpose === "vendor_verify:" + v.id && p.delivery_status === "verified" && p.consumed_at &&
        p.provider_message_id && !p.provider_message_id.startsWith("wamid.mock.") &&
        p.phone === "+91" + digits(v.phone)),
    }));
  }
  if (q.startsWith("select vsm.mapping_status")) {
    return mockState.vendor_services
      .filter((m) => m.service_id === params[0] && m.is_active && m.mapping_status !== "rejected")
      .map((m) => {
        const v = mockState.vendors.find((x) => x.id === m.vendor_id);
        return v && v.is_active && v.is_public_directory ? { ...v, ...m, id: v.id } : null;
      })
      .filter(Boolean);
  }
  if (q.startsWith("select v.* from vendors v join vendor_categories")) {
    return [];
  }
  if (q.startsWith("select s.id, s.name, s.service_category_id")) {
    return mockState.services.filter((s) => s.id === params[0] || s.service_code === params[0]).map((s) => {
      const cat = mockState.service_categories.find((c) => c.id === s.service_category_id);
      return { ...s, category_name: cat?.name || "Earthwork" };
    });
  }
  if (q.startsWith("select r.*, p.name as project_name")) {
    const r = mockState.requirements.find((x) => x.id === params[0]);
    if (!r) return [];
    const p = mockState.projects.find((x) => x.id === r.project_id);
    return [{ ...r, project_name: p?.name || null, project_code: p?.project_code || null }];
  }
  if (q.startsWith("select rfi.id as rfq_line_item_id, rli.* from rfq_line_items")) {
    return mockState.rfq_line_items
      .filter((x) => x.rfq_id === params[0])
      .map((x) => {
        const r = mockState.requirement_line_items.find((ri) => ri.id === x.requirement_line_item_id);
        return r ? { ...r, rfq_line_item_id: x.id } : null;
      })
      .filter(Boolean);
  }
  if (q.startsWith("insert into requirements")) {
    const hasReqType = q.includes("requirement_type");
    const row = hasReqType
      ? {
          id: params[0],
          requirement_code: params[1],
          org_id: params[2],
          project_id: params[3],
          title: params[4],
          requirement_type: params[5],
          source: "portal",
          integration_id: null,
          external_id: null,
          status: "rfq_created",
          delivery_address: params[6],
          delivery_date: params[7],
          instructions: params[8],
          created_by: params[9],
        }
      : {
          id: params[0],
          requirement_code: params[1],
          org_id: params[2],
          project_id: params[3],
          title: params[4],
          source: params[5],
          integration_id: params[6],
          external_id: params[7],
          status: "rfq_created",
          delivery_address: params[8],
          delivery_date: params[9],
          created_by: params[10],
        };
    mockState.requirements.push(row);
    return [row];
  }
  if (q.startsWith("insert into requirement_line_items")) {
    const hasSvcCols = q.includes("requirement_kind");
    const row = hasSvcCols
      ? {
          id: params[0],
          requirement_id: params[1],
          material_id: params[2],
          service_id: params[3],
          service_category_id: params[4],
          requirement_kind: params[5],
          material_name: params[6],
          subcategory_name: params[7],
          quantity: params[8],
          unit: params[9],
          duration_text: params[10],
          capacity_or_workers: params[11],
          target_price_paise: params[12],
          spec_notes: params[13],
        }
      : {
          id: params[0],
          requirement_id: params[1],
          material_id: params[2],
          service_id: params[3],
          material_name: params[4],
          subcategory_name: params[5],
          quantity: params[6],
          unit: params[7],
          spec_notes: params[8],
        };
    mockState.requirement_line_items.push(row);
    return [row];
  }
  if (q.startsWith("insert into rfqs")) {
    const hasElig = q.includes("eligibility_mode");
    const row = hasElig
      ? {
          id: params[0],
          org_id: params[1],
          requirement_id: params[2],
          rfq_number: params[3],
          revision: 1,
          title: params[4],
          status: "open",
          submission_deadline: params[5],
          delivery_address: params[6],
          instructions: params[7],
          eligibility_mode: params[8],
          eligibility_location: params[9],
          created_at: new Date().toISOString(),
        }
      : {
          id: params[0],
          org_id: params[1],
          requirement_id: params[2],
          rfq_number: params[3],
          revision: 1,
          title: params[4],
          status: "open",
          submission_deadline: params[5],
          delivery_address: params[6],
          instructions: params[7],
          created_at: new Date().toISOString(),
        };
    mockState.rfqs.push(row);
    return [row];
  }
  if (q.startsWith("insert into rfq_line_items")) { mockState.rfq_line_items.push({ id: params[0], rfq_id: params[1], requirement_line_item_id: params[2] }); return []; }
  if (q.startsWith("insert into active_rfq_line_item_claims")) { mockState.active_rfq_line_item_claims.push({ id: params[0], requirement_line_item_id: params[1], rfq_id: params[2] }); return []; }
  if (q.startsWith("select id from vendors where id = $1 and is_active = true and is_public_directory = true")) {
    return mockState.vendors.filter((v) => v.id === params[0] && v.is_active && v.is_public_directory);
  }
  if (q.startsWith("select * from external_vendor_references")) {
    return mockState.external_vendor_references.filter((x) => x.org_id === params[0] && x.external_vendor_ref === params[1]);
  }
  if (q.startsWith("insert into vendors")) {
    const v = { id: params[0], org_id: params[1], name: params[2], phone: params[3], is_verified: false, is_active: true, is_public_directory: false };
    mockState.vendors.push(v);
    return [v];
  }
  if (q.startsWith("insert into external_vendor_references")) {
    const r = { id: params[0], org_id: params[1], integration_id: params[2], external_vendor_ref: params[3], vendor_name: params[4], contact_hint: params[5], shadow_vendor_id: params[6] };
    mockState.external_vendor_references.push(r);
    return [r];
  }
  if (q.startsWith("insert into rfq_vendor_invitations") && q.includes("on conflict")) {
    const exists = mockState.rfq_vendor_invitations.find((x) => x.rfq_id === params[1] && x.vendor_id === params[2]);
    if (!exists) {
      mockState.rfq_vendor_invitations.push(
        integrationInviteRow(params[0], params[1], params[2])
      );
    }
    return [];
  }
  if (q.startsWith("select i.vendor_id, v.name as vendor_name")) {
    return mockState.rfq_vendor_invitations
      .filter((i) => i.rfq_id === params[0])
      .map((i) => {
        const v = mockState.vendors.find((x) => x.id === i.vendor_id);
        const ext = mockState.external_vendor_references.find((x) => x.org_id === params[1] && x.shadow_vendor_id === i.vendor_id);
        return {
          vendor_id: i.vendor_id,
          vendor_name: v?.name,
          external_vendor_ref: ext?.external_vendor_ref || null,
          id: i.id,
          status: i.status,
          token_nonce: i.token_nonce || null,
          revoked_at: i.revoked_at || null,
          token_expires_at: i.token_expires_at || null,
        };
      });
  }
  if (q.startsWith("select count(*)::int as total from vendors v")) {
    const pub = mockState.vendors.filter((v) => v.is_active && v.is_public_directory);
    return [{ total: pub.length }];
  }
  if (q.startsWith("select v.* from vendors v")) {
    return mockState.vendors.filter((v) => v.is_active && v.is_public_directory);
  }
  if (q.startsWith("select * from rfqs where id = $1")) return mockState.rfqs.filter((x) => x.id === params[0]);
  if (q.startsWith("select rli.id, rli.material_name, rli.quantity, rli.unit from rfq_line_items")) {
    return mockState.rfq_line_items
      .filter((x) => x.rfq_id === params[0])
      .map((x) => mockState.requirement_line_items.find((r) => r.id === x.requirement_line_item_id))
      .filter(Boolean);
  }
  if (q.startsWith("select * from vendors where id = $1")) return mockState.vendors.filter((x) => x.id === params[0]);
  if (q.startsWith("select id, status from rfq_vendor_invitations")) return mockState.rfq_vendor_invitations.filter((x) => x.rfq_id === params[0] && x.vendor_id === params[1]);
  if (q.startsWith("select * from requirements where id = $1")) return mockState.requirements.filter((x) => x.id === params[0]);
  if (q.startsWith("select id, org_id from requirements where id = $1")) {
    return mockState.requirements
      .filter((x) => x.id === params[0])
      .map((x) => ({ id: x.id, org_id: x.org_id }));
  }
  if (q.startsWith("select id, rfq_id, vendor_id, status, token_nonce, revoked_at, token_expires_at from rfq_vendor_invitations")) {
    return mockState.rfq_vendor_invitations.filter(
      (x) => x.id === params[0] && x.rfq_id === params[1] && x.vendor_id === params[2]
    );
  }
  if (q.startsWith("select id, status, revoked_at, token_nonce, token_expires_at from rfq_vendor_invitations")) {
    return mockState.rfq_vendor_invitations
      .filter((x) => x.rfq_id === params[0] && x.vendor_id === params[1])
      .map((x) => ({
        id: x.id,
        status: x.status,
        revoked_at: x.revoked_at || null,
        token_nonce: x.token_nonce || null,
        token_expires_at: x.token_expires_at || null,
      }));
  }
  if (q.startsWith("select id, status, revoked_at, token_expires_at from rfq_vendor_invitations")) {
    return mockState.rfq_vendor_invitations
      .filter((x) => x.rfq_id === params[0] && x.vendor_id === params[1])
      .map((x) => ({
        id: x.id,
        status: x.status,
        revoked_at: x.revoked_at || null,
        token_expires_at: x.token_expires_at || null,
      }));
  }
  if (q.startsWith("select external_vendor_ref from external_vendor_references where org_id = $1 and shadow_vendor_id = $2")) {
    return mockState.external_vendor_references
      .filter((x) => x.org_id === params[0] && x.shadow_vendor_id === params[1])
      .slice(0, 1)
      .map((x) => ({ external_vendor_ref: x.external_vendor_ref }));
  }
  if (q.startsWith("select external_vendor_ref from external_vendor_references where shadow_vendor_id = $1")) {
    return mockState.external_vendor_references
      .filter((x) => x.shadow_vendor_id === params[0])
      .slice(0, 1)
      .map((x) => ({ external_vendor_ref: x.external_vendor_ref }));
  }
  if (q.startsWith("select * from rfqs where requirement_id = $1 order by revision desc")) {
    const rows = mockState.rfqs
      .filter((r) => r.requirement_id === params[0])
      .sort((a, b) => Number(b.revision || 1) - Number(a.revision || 1));
    return q.includes("limit 1") ? rows.slice(0, 1) : rows;
  }
  if (q.startsWith("select * from rfqs where org_id = $1 and (id = $2 or rfq_number = $2)")) {
    return mockState.rfqs.filter((x) => x.org_id === params[0] && (x.id === params[1] || x.rfq_number === params[1]));
  }
  if (q.startsWith("select * from requirements where org_id = $1 and (id = $2 or requirement_code = $2 or external_id = $2)")) {
    return mockState.requirements.filter(
      (x) => x.org_id === params[0] && (x.id === params[1] || x.requirement_code === params[1] || x.external_id === params[1])
    );
  }
  if (q.startsWith("insert into webhook_scheduled_jobs")) {
    mockState.webhook_scheduled_jobs = mockState.webhook_scheduled_jobs || [];
    const rec = {
      id: params[0],
      org_id: params[1],
      integration_id: params[2],
      rfq_id: params[3],
      scheduled_for: new Date(Date.now() + (Number(params[4]) || 0) * 60000).toISOString(),
      status: "pending",
    };
    mockState.webhook_scheduled_jobs.push(rec);
    return [rec];
  }
  return [];
}

const realNeon = require(path.join(TMP_DIR, "lib", "neon.js"));
const patchedNeon = {
  ...realNeon,
  dbConfigured: () => mockDbConfigured,
  sql: async (q, p) => mockSql(q, p),
  sqlOne: async (q, p) => {
    const rows = await mockSql(q, p);
    return rows.length > 0 ? rows[0] : null;
  },
};

const origLoad = Module._load;
Module._load = function (request) {
  if (request === "@/lib/neon") return patchedNeon;
  if (request === "@/lib/site-url") return require(path.join(TMP_DIR, "lib", "site-url.js"));
  if (request === "@/lib/document-counters") return require(path.join(TMP_DIR, "lib", "document-counters.js"));
  if (request === "@/lib/audit") return require(path.join(TMP_DIR, "lib", "audit.js"));
  if (request === "@/lib/purchase-award") return require(path.join(TMP_DIR, "lib", "purchase-award.js"));
  if (request === "@/lib/server-auth") return require(path.join(TMP_DIR, "lib", "server-auth.js"));
  if (request === "@/lib/po-pdf") return require(path.join(TMP_DIR, "lib", "po-pdf.js"));
  if (request === "@/lib/ssrf") return require(path.join(TMP_DIR, "lib", "ssrf.js"));
  if (request === "@/lib/integrations") return require(path.join(TMP_DIR, "lib", "integrations.js"));
  if (request === "@/lib/services-catalogue") return require(path.join(TMP_DIR, "lib", "services-catalogue.js"));
  if (request === "@/lib/units") return require(path.join(TMP_DIR, "lib", "units.js"));
  if (request === "@/lib/public-fallback") return require(path.join(TMP_DIR, "lib", "public-fallback.js"));
  if (request === "@/lib/public-vendor") return require(path.join(TMP_DIR, "lib", "public-vendor.js"));
  if (request === "@/lib/vendor-catalog-import") return require(path.join(TMP_DIR, "lib", "vendor-catalog-import.js"));
  if (request === "@/lib/catalogue-workflow") return require(path.join(TMP_DIR, "lib", "catalogue-workflow.js"));
  if (request === "@/lib/whatsapp") return require(path.join(TMP_DIR, "lib", "whatsapp.js"));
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

const intakeMod = require(path.join(TMP_DIR, "lib", "requirement-intake.js"));
const serverAuth = require(path.join(TMP_DIR, "lib", "server-auth.js"));
const integrationsMod = require(path.join(TMP_DIR, "lib", "integrations.js"));
const catCategoriesMod = require(path.join(TMP_DIR, "app", "api", "v1", "catalogue", "categories", "route.js"));
const catMaterialsMod = require(path.join(TMP_DIR, "app", "api", "v1", "catalogue", "materials", "route.js"));
const catchAllMod = require(path.join(TMP_DIR, "app", "api", "v1", "[...path]", "route.js"));

after(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

describe("Connected Catalogue, Unit Normalization & Builder Integrations", () => {
  it("normalizes kg to Kg (never Tonnes) and preserves service units", () => {
    assert.equal(intakeMod.normalizeUnit("kg"), "Kg");
    assert.equal(intakeMod.normalizeUnit("kgs"), "Kg");
    assert.equal(intakeMod.normalizeUnit("Kilograms"), "Kg");
    assert.equal(intakeMod.normalizeUnit("hour"), "Hour");
    assert.equal(intakeMod.normalizeUnit("shift"), "Shift");
    assert.equal(intakeMod.normalizeUnit("sample"), "Sample");
  });

  it("queries Postgres for /catalogue/categories & /catalogue/materials with dbConfigured guard", async () => {
    mockDbConfigured = false;
    const guardResp = await catCategoriesMod.GET();
    // Public read-only catalogue routes use the bundled directory when the
    // deployment database is not configured; mutations/auth must still fail closed.
    assert.equal(guardResp.status, 200);
    const fallbackCats = await guardResp.json();
    assert.equal(fallbackCats.length, 10);
    assert.equal(fallbackCats[0].material_count > 0, true);

    mockDbConfigured = true;
    const catResp = await catCategoriesMod.GET();
    assert.equal(catResp.status, 200);
    const cats = await catResp.json();
    assert.equal(cats[0].material_count, 1);

    const matResp = await catMaterialsMod.GET(new Request("http://localhost:3000/api/v1/catalogue/materials?q=Portland"));
    assert.equal(matResp.status, 200);
    const mats = await matResp.json();
    assert.equal(mats.items[0].material_code, "MAT-000001");
    assert.deepEqual(mats.items[0].aliases, ["Portland 53 Cement"]);
  });

  it("enforces PUT /vendors/{id} auth guard, webhook encryption/signing, idempotency & quote qty locking", async (t) => {
    // This test supplies a mock HTTP transport. Resolve only its fixture
    // domain deterministically; production SSRF validation is unchanged.
    const dns = require("node:dns").promises;
    t.mock.method(dns, "lookup", async (hostname, options) => {
      assert.equal(hostname, "example.com");
      assert.equal(options.all, true);
      return [{ address: "93.184.216.34", family: 4 }];
    });
    t.after(() => integrationsMod.setWebhookPostTransport());
    mockDbConfigured = true;
    // 1. Unauthenticated PUT /vendors/{id} rejected with 401
    const putReq = new Request("http://localhost:3000/api/v1/vendors/vnd_pub", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Tampered" }),
    });
    const putResp = await catchAllMod.PUT(putReq, { params: Promise.resolve({ path: ["vendors", "vnd_pub"] }) });
    assert.equal(putResp.status, 401);

    // 2. Webhook secret encryption round-trip & HMAC verification
    const ptSecret = "whsec_test_secret_123456";
    const ct = integrationsMod.encryptWebhookSecret(ptSecret);
    assert.ok(ct.startsWith("enc_v1:"));
    assert.equal(integrationsMod.decryptWebhookSecret(ct), ptSecret);

    // 3. Configure builder API key + webhook & ingest inbound requirement
    const buyerToken = serverAuth.signToken({ sub: "usr_b1", org_id: "org_b1", role: "buyer" });
    const keyRes = await catchAllMod.POST(
      new Request("http://localhost:3000/api/v1/integrations/api-keys", {
        method: "POST",
        headers: { authorization: `Bearer ${buyerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "Test Key" }),
      }),
      { params: Promise.resolve({ path: ["integrations", "api-keys"] }) }
    );
    assert.equal(keyRes.status, 200);
    const { id: keyId, api_key: rawApiKey } = await keyRes.json();

    const capturedWebhooks = [];
    integrationsMod.setWebhookPostTransport(async (url, bodyBytes, headers) => {
      capturedWebhooks.push({ url, raw: bodyBytes, json: JSON.parse(bodyBytes.toString("utf8")), headers });
      return { status: 500, body: "simulated error" };
    });

    const whRes = await catchAllMod.PUT(
      new Request("http://localhost:3000/api/v1/integrations/webhook", {
        method: "PUT",
        headers: { authorization: `Bearer ${buyerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ url: "https://example.com/hook", subscribed_events: ["rfq.created", "quote.received", "rfq.completed"] }),
      }),
      { params: Promise.resolve({ path: ["integrations", "webhook"] }) }
    );
    assert.equal(whRes.status, 200);

    const inboundBody = {
      builder_reference: "AMAL-REQ-99",
      project: { code: "PRJ-001" },
      delivery_location: "Nagercoil",
      items: [{ material: "OPC 53 Grade Cement", quantity: 100, unit: "Bags" }],
      nanjil_vendor_ids: ["vnd_pub"],
      external_vendors: [{ vendor_ref: "EXT-01", name: "Builder Private Quarry" }],
    };

    const inRes = await catchAllMod.POST(
      new Request("http://localhost:3000/api/v1/integrations/requirements", {
        method: "POST",
        headers: { authorization: `Bearer ${rawApiKey}`, "idempotency-key": "idem-99", "content-type": "application/json" },
        body: JSON.stringify(inboundBody),
      }),
      { params: Promise.resolve({ path: ["integrations", "requirements"] }) }
    );
    assert.equal(inRes.status, 200);
    const inJson = await inRes.json();
    assert.equal(inJson.status, "rfq_created");
    assert.equal(mockState.purchase_orders.length, 0);

    // Failed HTTP 500 webhook marked as retrying with next_retry_at
    assert.equal(capturedWebhooks.length, 1);
    assert.equal(mockState.webhook_deliveries[0].status, "retrying");
    assert.ok(mockState.webhook_deliveries[0].next_retry_at);

    // Shadow vendor hidden from public directory list
    const listVRes = await catchAllMod.GET(
      new Request("http://localhost:3000/api/v1/vendors"),
      { params: Promise.resolve({ path: ["vendors"] }) }
    );
    const listVJson = await listVRes.json();
    assert.equal(listVJson.total, 1);

    // Altered Idempotency-Key returns 409 Conflict
    const conflictRes = await catchAllMod.POST(
      new Request("http://localhost:3000/api/v1/integrations/requirements", {
        method: "POST",
        headers: { authorization: `Bearer ${rawApiKey}`, "idempotency-key": "idem-99", "content-type": "application/json" },
        body: JSON.stringify({ ...inboundBody, delivery_location: "Changed" }),
      }),
      { params: Promise.resolve({ path: ["integrations", "requirements"] }) }
    );
    assert.equal(conflictRes.status, 409);

    // Tampered quantity on quote submit rejected (400)
    const extLink = capturedWebhooks[0].json.quote_links.find((l) => l.vendor_source === "external");
    const extToken = new URL(`http://localhost${extLink.signed_path}`).searchParams.get("t");
    const tamperRes = await catchAllMod.POST(
      new Request("http://localhost:3000/api/v1/procurement/quotes", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          rfq_id: inJson.rfq_id,
          invite_token: extToken,
          delivery_paise: 1000,
          items: [{ material_name: "OPC 53 Grade Cement", quantity: 999, unit: "Bags", unit_price_paise: 38000, tax_rate_bps: 1800 }],
        }),
      }),
      { params: Promise.resolve({ path: ["procurement", "quotes"] }) }
    );
    assert.equal(tamperRes.status, 400);

    // Key revocation returns immediate 401
    const revokeResp = await catchAllMod.POST(
      new Request(`http://localhost:3000/api/v1/integrations/api-keys/${keyId}/revoke`, {
        method: "POST",
        headers: { authorization: `Bearer ${buyerToken}` },
      }),
      { params: Promise.resolve({ path: ["integrations", "api-keys", keyId, "revoke"] }) }
    );
    assert.equal(revokeResp.status, 200, await revokeResp.clone().text());
    const revRes = await catchAllMod.GET(
      new Request(`http://localhost:3000/api/v1/integrations/rfqs/${inJson.rfq_id}`, {
        headers: { authorization: `Bearer ${rawApiKey}` },
      }),
      { params: Promise.resolve({ path: ["integrations", "rfqs", inJson.rfq_id] }) }
    );
    assert.equal(revRes.status, 401, await revRes.clone().text());
    integrationsMod.setWebhookPostTransport();
  });

  it("uses actual vendor contact evidence on service matches without promoting candidate services", async () => {
    const fixtures = ["business", "builder", "owner", "stale", "mock", "uncalled", "invalidated", "consent", "private"].map((key, i) => ({
      id: "vnd_proof_" + key, name: key, phone: "984210020" + i,
      is_verified: key === "business", verification_status: key === "business" ? "verified" : "unverified",
      is_active: true, is_public_directory: key !== "private", town: "Test town", district: "Kanyakumari",
      whatsapp_opt_in: key === "consent",
    }));
    const [business, builder, owner, stale, mock, uncalled, invalidated, consent, hidden] = fixtures;
    const confirmation = (v, phone, extra = {}) => ({
      vendor_id: v.id, phone_normalized: phone, status: "confirmed", confirmed_after_call: true,
      invalidated_at: null, ...extra,
    });
    const otp = (v, provider) => ({
      purpose: "vendor_verify:" + v.id, phone: "+91" + v.phone, delivery_status: "verified",
      consumed_at: "2026-12-27T00:00:00Z", provider_message_id: provider,
    });
    mockState.vendors.push(...fixtures);
    mockState.vendor_services.push(...fixtures.map(v => ({
      vendor_id: v.id, service_id: "svc_1", mapping_status: [business.id, owner.id].includes(v.id) ? "verified" : "candidate",
      is_active: true,
    })));
    mockState.vendor_phone_confirmations.push(
      confirmation(builder, "+91 " + builder.phone),
      confirmation(stale, "9842111111"),
      confirmation(uncalled, uncalled.phone, { confirmed_after_call: false }),
      confirmation(invalidated, invalidated.phone, { invalidated_at: "2026-12-27T00:00:00Z" }),
      confirmation(hidden, hidden.phone),
    );
    mockState.whatsapp_otps.push(otp(owner, "wamid.real-test"), otp(mock, "wamid.mock.synthetic"));
    try {
      const endpoint = "http://localhost:3000/api/v1/services/svc_1/vendors";
      const get = async (suffix = "") => {
        const response = await catchAllMod.GET(new Request(endpoint + suffix), { params: Promise.resolve({ path: ["services", "svc_1", "vendors"] }) });
        assert.equal(response.status, 200, await response.clone().text());
        return response.json();
      };
      const result = await get();
      const byId = Object.fromEntries(result.vendors.map(v => [v.vendor_id, v]));
      assert.equal(result.verified_count, 3);
      assert.equal(result.candidate_count, 5);
      assert.equal(result.approved_count, 1);
      assert.deepEqual(result.approved_vendors.map(v => v.vendor_id), [business.id]);
      assert.equal(byId[builder.id].display_verified, true);
      assert.equal(byId[builder.id].phone_confirmed_by_builder, true);
      assert.equal(byId[builder.id].is_verified, false, "a call must not grant administrative business approval");
      assert.equal(byId[owner.id].phone_confirmed_by_vendor, true);
      assert.equal(byId[owner.id].is_verified, false, "OTP is contact evidence, not business approval");
      assert.ok(result.candidate_vendors.some(v => v.vendor_id === builder.id));
      assert.ok(result.candidate_vendors.some(v => v.vendor_id === owner.id));
      for (const vendor of [stale, mock, uncalled, invalidated, consent]) assert.equal(byId[vendor.id].display_verified, false, vendor.id);
      assert.equal(byId[hidden.id], undefined);
      assert.ok(!("provider_message_id" in byId[owner.id]) && !("org_id" in byId[owner.id]));
      const verifiedOnly = await get("?verified_only=true");
      assert.deepEqual(verifiedOnly.vendors.map(v => v.vendor_id).sort(), [business.id, builder.id, owner.id].sort());
      assert.equal(verifiedOnly.candidate_count, 0);
      assert.equal(verifiedOnly.approved_count, 1);
    } finally {
      const ids = new Set(fixtures.map(v => v.id));
      mockState.vendors = mockState.vendors.filter(v => !ids.has(v.id));
      mockState.vendor_services = mockState.vendor_services.filter(v => !ids.has(v.vendor_id));
      mockState.vendor_phone_confirmations = [];
      mockState.whatsapp_otps = [];
    }
  });

  it("supports Batch 4 Service / Equipment / Labour RFQ metadata and separated approved vs candidate providers", async () => {
    mockDbConfigured = true;
    const svcBuyerToken = serverAuth.signToken({ sub: "usr_b1", org_id: "org_b1", role: "buyer" });
    const svcVendorsRes = await catchAllMod.GET(
      new Request("http://localhost:3000/api/v1/services/svc_1/vendors"),
      { params: Promise.resolve({ path: ["services", "svc_1", "vendors"] }) }
    );
    assert.equal(svcVendorsRes.status, 200);
    const svcVendors = await svcVendorsRes.json();
    assert.ok(Array.isArray(svcVendors.approved_vendors));
    assert.ok(Array.isArray(svcVendors.candidate_vendors));

    const svcReqRes = await catchAllMod.POST(
      new Request("http://localhost:3000/api/v1/procurement/requirements", {
        method: "POST",
        headers: { authorization: `Bearer ${svcBuyerToken}`, "content-type": "application/json" },
        body: JSON.stringify({
          project_id: "prj_1",
          title: "Backhoe Hire & Earthwork",
          delivery_address: "Nagercoil",
          instructions: "Bring diesel & operator",
          eligibility_mode: "all_eligible",
          eligibility_location: "Nagercoil",
          items: [
            {
              service_id: "svc_1",
              requirement_kind: "equipment",
              material_name: "JCB Backhoe Loader",
              quantity: 12,
              unit: "Hour",
              duration_text: "2 Days",
              capacity_or_workers: "1 JCB 3DX",
            },
          ],
        }),
      }),
      { params: Promise.resolve({ path: ["procurement", "requirements"] }) }
    );
    assert.equal(svcReqRes.status, 200, await svcReqRes.clone().text());
    const svcReq = await svcReqRes.json();
    assert.equal(svcReq.requirement_type, "service");
    assert.equal(svcReq.eligibility_mode, "all_eligible");

    const rfqDetailRes = await catchAllMod.GET(
      new Request(`http://localhost:3000/api/v1/procurement/rfqs/${svcReq.rfq_id}`, {
        headers: { authorization: `Bearer ${svcBuyerToken}` },
      }),
      { params: Promise.resolve({ path: ["procurement", "rfqs", svcReq.rfq_id] }) }
    );
    assert.equal(rfqDetailRes.status, 200, await rfqDetailRes.clone().text());
    const rfqDetailJson = await rfqDetailRes.json();
    assert.equal(rfqDetailJson.eligibility_mode, "all_eligible");
    assert.equal(rfqDetailJson.line_items[0].service_id, "svc_1");
    assert.equal(rfqDetailJson.line_items[0].duration_text, "2 Days");
    assert.equal(rfqDetailJson.line_items[0].capacity_or_workers, "1 JCB 3DX");
  });

  it("TASK 28D: inbound requirements are atomic, idempotent, org/integration gated and safely revisable", async () => {
    mockDbConfigured = true;
    for (const key of [
      "requirements",
      "requirement_line_items",
      "rfqs",
      "rfq_line_items",
      "active_rfq_line_item_claims",
      "rfq_vendor_invitations",
      "quotes",
      "quote_line_items",
      "purchase_orders",
      "purchase_order_items",
      "purchase_order_revisions",
      "purchase_order_approvals",
      "inbound_idempotency_records",
      "amal_sync_logs",
      "external_vendor_references",
      "integrations",
      "integration_credentials",
      "webhook_endpoints",
      "webhook_deliveries",
      "webhook_scheduled_jobs",
      "document_counters",
      "audit_logs",
    ]) {
      if (Array.isArray(mockState[key])) mockState[key].length = 0;
    }
    mockState.vendors = mockState.vendors.filter((v) => v.id === "vnd_pub");
    mockState.projects = mockState.projects.filter((p) => p.id === "prj_1");
    const org = mockState.organizations.find((o) => o.id === "org_b1");
    org.is_active = true;

    const buyerToken = serverAuth.signToken({ sub: "usr_b1", org_id: "org_b1", role: "buyer" });
    const keyRes = await catchAllMod.POST(
      new Request("http://localhost:3000/api/v1/integrations/api-keys", {
        method: "POST",
        headers: { authorization: `Bearer ${buyerToken}`, "content-type": "application/json" },
        body: JSON.stringify({ label: "Inbound 28D" }),
      }),
      { params: Promise.resolve({ path: ["integrations", "api-keys"] }) }
    );
    assert.equal(keyRes.status, 200, await keyRes.clone().text());
    const { api_key: rawApiKey } = await keyRes.json();
    const intg = mockState.integrations.find((i) => i.org_id === "org_b1" && i.is_enabled);
    assert.ok(intg);

    const postInbound = async (body, idemKey, apiKey = rawApiKey) =>
      catchAllMod.POST(
        new Request("http://localhost:3000/api/v1/integrations/requirements", {
          method: "POST",
          headers: {
            authorization: `Bearer ${apiKey}`,
            "content-type": "application/json",
            ...(idemKey === null ? {} : { "idempotency-key": idemKey }),
          },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ path: ["integrations", "requirements"] }) }
      );
    const counts = () => ({
      requirements: mockState.requirements.length,
      lineItems: mockState.requirement_line_items.length,
      rfqs: mockState.rfqs.length,
      rfqLineItems: mockState.rfq_line_items.length,
      claims: mockState.active_rfq_line_item_claims.length,
      invitations: mockState.rfq_vendor_invitations.length,
      idem: mockState.inbound_idempotency_records.length,
      amal: mockState.amal_sync_logs.length,
      extRefs: mockState.external_vendor_references.length,
      vendors: mockState.vendors.length,
    });

    const rawBody = {
      builder_reference: "AMAL-28D-001",
      title: "28D inbound atomic cement",
      project: { code: "PRJ-001", name: "Site A" },
      delivery_location: "Nagercoil",
      required_by: "2027-12-20",
      submission_deadline: "2027-12-18",
      items: [
        {
          material: "OPC 53 Grade Cement",
          quantity: 120,
          unit: "Bags",
          specifications: "Fresh stock",
          size: "50kg",
          brand: "UltraTech",
          manufacturer: "UltraTech Cement Ltd",
          custom_spec: "keep-me",
        },
      ],
      nanjil_vendor_ids: ["vnd_pub"],
      external_vendors: [{ vendor_ref: "EXT-28D", name: "External Quarry", contact_hint: "9842100099" }],
      source_system: "amal-erp",
      external_po_id: "EPO-77",
      po_number: "PO-EXT-77",
      external_project_id: "PROJ-EXT-77",
      unmapped_top_level: { nested: true, keep: "original" },
    };

    const res1 = await postInbound(rawBody, "idem-28d-1");
    assert.equal(res1.status, 200, await res1.clone().text());
    const first = await res1.json();
    assert.equal(first.status, "rfq_created");
    assert.equal(first.invited_vendors_count, 2);
    assert.equal(first.external_po_id, "EPO-77");
    assert.equal(first.po_number, "PO-EXT-77");
    assert.equal(first.external_project_id, "PROJ-EXT-77");
    assert.equal(first.source_system, "amal-erp");
    assert.equal(first.external_builder_reference, "AMAL-28D-001");
    assert.ok(first.unmapped_fields.includes("unmapped_top_level"));
    assert.ok(first.unmapped_fields.includes("items[0].custom_spec"));
    const afterFirst = counts();
    assert.equal(afterFirst.requirements, 1);
    assert.equal(afterFirst.rfqs, 1);
    assert.equal(afterFirst.rfqLineItems, 1);
    assert.equal(afterFirst.invitations, 2);
    assert.equal(afterFirst.idem, 1);
    assert.equal(afterFirst.amal, 1);
    assert.equal(afterFirst.extRefs, 1);

    // Raw payload, external refs and specs are preserved
    const reqRow = mockState.requirements.find((r) => r.id === first.requirement_id);
    assert.equal(reqRow.external_id, "AMAL-28D-001");
    assert.equal(reqRow.title, "28D inbound atomic cement");
    const rliRow = mockState.requirement_line_items.find((li) => li.requirement_id === reqRow.id);
    assert.ok(rliRow.spec_notes.includes("Fresh stock"));
    assert.ok(rliRow.spec_notes.includes("50kg"));
    assert.equal(rliRow.quantity, 120);
    assert.equal(rliRow.unit, "Bags");
    assert.ok(
      rliRow.spec_notes.includes("brand: UltraTech"),
      `brand must be preserved as its own spec line: ${rliRow.spec_notes}`
    );
    assert.ok(
      rliRow.spec_notes.includes("manufacturer: UltraTech Cement Ltd"),
      `distinct manufacturer must be preserved (not collapsed into brand): ${rliRow.spec_notes}`
    );
    const extRef = mockState.external_vendor_references.find((e) => e.org_id === "org_b1");
    assert.equal(extRef.external_vendor_ref, "EXT-28D");
    assert.equal(extRef.vendor_name, "External Quarry");
    assert.equal(extRef.contact_hint, "9842100099");
    const amalLog = mockState.amal_sync_logs.find((l) => l.requirement_id === reqRow.id);
    assert.ok(amalLog);
    assert.deepEqual(JSON.parse(amalLog.request_payload), rawBody);
    assert.equal(amalLog.external_indent_id, "AMAL-28D-001");

    // Legitimate sequential replay returns the original result without duplicating records
    const res2 = await postInbound(rawBody, "idem-28d-1");
    assert.equal(res2.status, 200, await res2.clone().text());
    const replay = await res2.json();
    assert.equal(replay.duplicate, true);
    assert.equal(replay.requirement_id, first.requirement_id);
    assert.equal(replay.rfq_id, first.rfq_id);
    assert.equal(replay.nanjil_requirement_id, first.nanjil_requirement_id);
    assert.equal(replay.nanjil_rfq_id, first.nanjil_rfq_id);
    assert.deepEqual(counts(), afterFirst);

    // Same key with altered payload conflicts cleanly
    const changed = await postInbound({ ...rawBody, delivery_location: "Changed" }, "idem-28d-1");
    assert.equal(changed.status, 409);

    // Different key with a different reference creates an independent requirement/RFQ set
    const otherBody = {
      ...rawBody,
      builder_reference: "AMAL-28D-002",
      external_po_id: "EPO-78",
      title: "28D second inbound",
      items: [{ material: "OPC 53 Grade Cement", quantity: 40, unit: "Bags", specifications: "Second" }],
    };
    const resOther = await postInbound(otherBody, "idem-28d-2");
    assert.equal(resOther.status, 200, await resOther.clone().text());
    const other = await resOther.json();
    assert.notEqual(other.requirement_id, first.requirement_id);
    assert.notEqual(other.rfq_id, first.rfq_id);
    assert.equal(counts().requirements, 2);
    assert.equal(counts().rfqs, 2);

    // Duplicate builder_reference with a new key returns the existing requirement and creates nothing
    const countBeforeDupRef = counts();
    const dupRef = await postInbound({ ...rawBody, title: "changed duplicate ref" }, "idem-28d-3");
    assert.equal(dupRef.status, 409);
    const dupRefJson = await dupRef.json();
    assert.equal(dupRefJson.requirement_id, first.requirement_id);
    assert.deepEqual(counts(), countBeforeDupRef);

    // An in-progress idempotency claim returns 409 rather than duplicating work
    const canonical = (v) => {
      if (Array.isArray(v)) return v.map(canonical);
      if (v && typeof v === "object") {
        return Object.keys(v)
          .sort()
          .reduce((acc, k) => {
            acc[k] = canonical(v[k]);
            return acc;
          }, {});
      }
      return v;
    };
    const rawBodyHash = crypto.createHash("sha256").update(JSON.stringify(canonical(rawBody)), "utf8").digest("hex");
    mockState.inbound_idempotency_records.push({
      id: "iir_28d_inprogress",
      integration_id: intg.id,
      org_id: "org_b1",
      idempotency_key: "idem-28d-inprogress",
      request_hash: rawBodyHash,
      response_status: 102,
      response_body: "{}",
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    });
    const inProgress = await postInbound(rawBody, "idem-28d-inprogress");
    assert.equal(inProgress.status, 409);
    assert.match(String((await inProgress.json()).detail || ""), /already in progress/i);
    mockState.inbound_idempotency_records = mockState.inbound_idempotency_records.filter(
      (r) => r.id !== "iir_28d_inprogress"
    );

    // Inactive organisation and disabled integration are rejected without side effects
    const beforeGates = counts();
    org.is_active = false;
    const inactiveOrg = await postInbound({ ...rawBody, builder_reference: "AMAL-28D-ORG" }, "idem-28d-org");
    assert.equal(inactiveOrg.status, 403);
    org.is_active = true;
    intg.is_enabled = false;
    const inactiveIntg = await postInbound({ ...rawBody, builder_reference: "AMAL-28D-INTG" }, "idem-28d-intg");
    assert.equal(inactiveIntg.status, 403);
    intg.is_enabled = true;
    assert.deepEqual(counts(), beforeGates);

    // Raw payload log failure rolls back the whole inbound transaction; clean retry then succeeds
    const failBody = {
      ...rawBody,
      builder_reference: "AMAL-28D-FAIL",
      external_po_id: "EPO-FAIL",
      external_vendors: [{ vendor_ref: "EXT-28D-FAIL", name: "Rollback Quarry", contact_hint: "9842100088" }],
    };
    const beforeFail = counts();
    mockState.failInboundAmalLog = new Error("simulated raw payload log failure");
    const failedRes = await postInbound(failBody, "idem-28d-fail");
    assert.equal(failedRes.status, 500);
    assert.deepEqual(counts(), beforeFail, "failed inbound transaction must not leave orphan records");
    assert.equal(mockState.requirements.some((r) => r.external_id === "AMAL-28D-FAIL"), false);
    assert.equal(
      mockState.inbound_idempotency_records.some((r) => r.idempotency_key === "idem-28d-fail"),
      false
    );
    const retryRes = await postInbound(failBody, "idem-28d-fail");
    assert.equal(retryRes.status, 200, await retryRes.clone().text());
    const retryJson = await retryRes.json();
    assert.equal(retryJson.status, "rfq_created");
    assert.equal(counts().requirements, beforeFail.requirements + 1);
    assert.equal(counts().rfqs, beforeFail.rfqs + 1);
    assert.equal(counts().idem, beforeFail.idem + 1);
    assert.equal(counts().amal, beforeFail.amal + 1);

    // Concurrent same-key requests create exactly one requirement/RFQ set and both return the same identifiers
    const concBody = {
      ...rawBody,
      builder_reference: "AMAL-28D-CONC",
      external_po_id: "EPO-CONC",
      title: "28D concurrent inbound",
      external_vendors: [{ vendor_ref: "EXT-28D-CONC", name: "Concurrent Quarry" }],
    };
    const beforeConc = counts();
    const [concA, concB] = await Promise.all([
      postInbound(concBody, "idem-28d-conc"),
      postInbound(concBody, "idem-28d-conc"),
    ]);
    assert.equal(concA.status, 200, await concA.clone().text());
    assert.equal(concB.status, 200, await concB.clone().text());
    const concJsonA = await concA.json();
    const concJsonB = await concB.json();
    assert.equal(concJsonA.requirement_id, concJsonB.requirement_id);
    assert.equal(concJsonA.rfq_id, concJsonB.rfq_id);
    assert.equal(concJsonA.nanjil_requirement_id, concJsonB.nanjil_requirement_id);
    assert.equal(concJsonA.nanjil_rfq_id, concJsonB.nanjil_rfq_id);
    assert.equal(mockState.requirements.filter((r) => r.external_id === "AMAL-28D-CONC").length, 1);
    assert.equal(mockState.rfqs.filter((r) => r.requirement_id === concJsonA.requirement_id).length, 1);
    assert.equal(mockState.inbound_idempotency_records.filter((r) => r.idempotency_key === "idem-28d-conc").length, 1);
    assert.equal(mockState.amal_sync_logs.filter((l) => l.requirement_id === concJsonA.requirement_id).length, 1);
    assert.equal(counts().requirements, beforeConc.requirements + 1);
    assert.equal(counts().rfqs, beforeConc.rfqs + 1);

    // Revision validation failure leaves the old RFQ, claims and invitations untouched
    const oldRfqId = first.rfq_id;
    const oldReqId = first.requirement_id;
    const oldRfqBefore = { ...mockState.rfqs.find((r) => r.id === oldRfqId) };
    const oldClaimsBefore = mockState.active_rfq_line_item_claims.filter((c) => c.rfq_id === oldRfqId).length;
    const oldInvitesBefore = mockState.rfq_vendor_invitations
      .filter((i) => i.rfq_id === oldRfqId)
      .map((i) => ({ id: i.id, vendor_id: i.vendor_id, status: i.status }));
    const revise = async (body) =>
      catchAllMod.POST(
        new Request(`http://localhost:3000/api/v1/integrations/rfqs/${oldRfqId}/revise`, {
          method: "POST",
          headers: { authorization: `Bearer ${rawApiKey}`, "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
        { params: Promise.resolve({ path: ["integrations", "rfqs", oldRfqId, "revise"] }) }
      );
    const beforeInvalidRevise = counts();
    const invalidRevise = await revise({
      title: "28D invalid revision",
      items: [{ material: "OPC 53 Grade Cement", quantity: 0, unit: "Bags" }],
    });
    assert.equal(invalidRevise.status, 422);
    assert.equal(mockState.rfqs.find((r) => r.id === oldRfqId).status, "open");
    assert.equal(mockState.active_rfq_line_item_claims.filter((c) => c.rfq_id === oldRfqId).length, oldClaimsBefore);
    assert.deepEqual(counts(), beforeInvalidRevise);

    // Mark one old invitation revoked to prove revision copies only active invitations
    const oldInvRows = mockState.rfq_vendor_invitations.filter((i) => i.rfq_id === oldRfqId);
    const revokedOldInv = oldInvRows.find((i) => !["vnd_pub"].includes(i.vendor_id));
    assert.ok(revokedOldInv);
    revokedOldInv.status = "revoked";
    revokedOldInv.revoked_at = new Date().toISOString();
    const activeOldInvites = mockState.rfq_vendor_invitations.filter(
      (i) => i.rfq_id === oldRfqId && !["declined", "revoked"].includes(String(i.status || "").toLowerCase())
    );
    assert.equal(activeOldInvites.length, 1);
    const invitesBeforeRevise = mockState.rfq_vendor_invitations
      .filter((i) => i.rfq_id === oldRfqId)
      .map((i) => ({ id: i.id, vendor_id: i.vendor_id, status: i.status, revoked_at: i.revoked_at }));

    // Revision transaction failure after closing old RFQ rolls back everything
    const beforeReviseFail = counts();
    mockState.failReviseAfterClose = new Error("simulated revision failure after close");
    const failedRevise = await revise({
      title: "28D revision should rollback",
      submission_deadline: "2027-01-20",
      items: [{ material: "OPC 53 Grade Cement", quantity: 150, unit: "Bags", specifications: "Revised" }],
    });
    assert.equal(failedRevise.status, 500);
    assert.equal(mockState.rfqs.find((r) => r.id === oldRfqId).status, oldRfqBefore.status);
    assert.equal(mockState.active_rfq_line_item_claims.filter((c) => c.rfq_id === oldRfqId).length, oldClaimsBefore);
    assert.deepEqual(
      mockState.rfq_vendor_invitations
        .filter((i) => i.rfq_id === oldRfqId)
        .map((i) => ({ id: i.id, vendor_id: i.vendor_id, status: i.status, revoked_at: i.revoked_at })),
      invitesBeforeRevise
    );
    assert.equal(counts().rfqs, beforeReviseFail.rfqs);
    assert.equal(counts().rfqLineItems, beforeReviseFail.rfqLineItems);
    assert.equal(counts().lineItems, beforeReviseFail.lineItems);
    assert.equal(mockState.rfqs.some((r) => r.title === "28D revision should rollback"), false);

    // Successful revision closes old RFQ, moves claims and copies only active invitations
    const revised = await revise({
      title: "28D revision 2",
      submission_deadline: "2027-01-20",
      delivery_location: "Nagercoil",
      items: [{ material: "OPC 53 Grade Cement", quantity: 150, unit: "Bags", specifications: "Revised spec" }],
    });
    assert.equal(revised.status, 200, await revised.clone().text());
    const revisedJson = await revised.json();
    assert.equal(revisedJson.status, "revised");
    assert.equal(revisedJson.previous_rfq_id, oldRfqId);
    assert.equal(revisedJson.revision, 2);
    assert.notEqual(revisedJson.rfq_id, oldRfqId);
    const oldAfter = mockState.rfqs.find((r) => r.id === oldRfqId);
    const newAfter = mockState.rfqs.find((r) => r.id === revisedJson.rfq_id);
    assert.equal(oldAfter.status, "closed");
    assert.equal(newAfter.status, "open");
    assert.equal(newAfter.revision, 2);
    assert.equal(newAfter.requirement_id, oldReqId);
    assert.equal(mockState.active_rfq_line_item_claims.filter((c) => c.rfq_id === oldRfqId).length, 0);
    const newClaims = mockState.active_rfq_line_item_claims.filter((c) => c.rfq_id === revisedJson.rfq_id);
    assert.equal(newClaims.length, 1);
    const newInvites = mockState.rfq_vendor_invitations.filter((i) => i.rfq_id === revisedJson.rfq_id);
    assert.equal(newInvites.length, 1);
    assert.equal(newInvites[0].vendor_id, "vnd_pub");
    assert.equal(newInvites[0].status, "invited");
    assert.ok(newInvites[0].token_nonce);
    assert.equal(newInvites[0].revoked_at, null);
    assert.ok(new Date(newInvites[0].token_expires_at).getTime() > Date.now());
    // Old invitations remain attached to the closed old RFQ and were not deleted
    assert.equal(
      mockState.rfq_vendor_invitations.filter((i) => i.rfq_id === oldRfqId).length,
      oldInvitesBefore.length
    );

    // Material + service inbound: a service line preserves service_id, duration and capacity
    // even when there is no catalogue material product to match.
    const svcBody = {
      ...rawBody,
      builder_reference: "AMAL-28D-SVC",
      external_po_id: "EPO-SVC",
      title: "28D service inbound",
      nanjil_vendor_ids: [],
      external_vendors: [],
      items: [
        {
          service_id: "svc_1",
          material: "JCB Backhoe Hire",
          quantity: 12,
          unit: "Hour",
          duration_text: "2 Days",
          capacity_or_workers: "1 JCB 3DX",
          specifications: "Operator included",
        },
      ],
    };
    const svcRes = await postInbound(svcBody, "idem-28d-svc");
    assert.equal(svcRes.status, 200, await svcRes.clone().text());
    const svcJson = await svcRes.json();
    const svcRli = mockState.requirement_line_items.find(
      (li) => li.requirement_id === svcJson.requirement_id
    );
    assert.ok(svcRli, "service line item must be persisted");
    assert.equal(svcRli.service_id, "svc_1");
    assert.equal(svcRli.material_id, null);
    assert.equal(Number(svcRli.quantity), 12);
    assert.equal(svcRli.unit, "Hour");
    assert.equal(svcRli.duration_text, "2 Days");
    assert.equal(svcRli.capacity_or_workers, "1 JCB 3DX");
    assert.ok(String(svcRli.spec_notes || "").includes("Operator included"));
  });
});
