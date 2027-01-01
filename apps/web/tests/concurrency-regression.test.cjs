const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
// The numbering/deadline fixtures intentionally exercise a fixed historical date.
require("node:test").mock.timers.enable({apis:["Date"],now:new Date("2026-12-02T12:00:00Z")});
const crypto = require("node:crypto");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

// Keep numbering fixtures aligned with the current allocation year.
const fixtureYear = new Date().getFullYear();
const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_COMPILED_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-web-conc-test-"));

const TEST_JWT_SECRET = "isolated_next_conc_jwt_secret_key_min_32_chars";
const TEST_INVITE_SECRET = "isolated_next_conc_rfq_invite_secret_32_chars";
process.env.DATABASE_URL = process.env.DATABASE_URL || "postgresql://test_user:test_pass@neon.invalid/neondb";
process.env.JWT_SECRET_KEY = TEST_JWT_SECRET;
process.env.SECRET_KEY = TEST_JWT_SECRET;
process.env.RFQ_INVITE_SECRET = TEST_INVITE_SECRET;

function compileFiles() {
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
    paths: { "@/*": ["src/*"] },
  };
  const host = ts.createCompilerHost(options);
  const program = ts.createProgram(files, options, host);
  const emitResult = program.emit();
  const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);
  if (diagnostics.length > 0) {
    throw new Error("TypeScript compilation failed");
  }
}

compileFiles();

function createConcurrentMockDb({
  documentCountersPresent = true,
  lifecycleColumnsPresent = true,
  historicalBaseline = true,
} = {}) {
  let tick = 1;
  const nextIso = () => new Date(Date.UTC(2026, 11, 2, 12, 0, tick++)).toISOString();

  // Async mutex per RFQ row to emulate PostgreSQL SELECT ... FOR UPDATE serialization in READ COMMITTED
  const rfqLocks = new Map();
  async function withRfqRowLock(rfqId, fn) {
    const prev = rfqLocks.get(rfqId) || Promise.resolve();
    let release;
    const next = new Promise((res) => { release = res; });
    rfqLocks.set(rfqId, next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }

  const state = {
    documentCountersPresent,
    lifecycleColumnsPresent,
    failNextQuoteCte: null,
    failNextAwardCte: null,
    failNextCreateRfqCte: null,
    forceQuoteNumberCollisionCount: 0,
    forcePoNumberCollisionCount: 0,
    forceRfqNumberCollisionCount: 0,
    beforeLockedQuoteCte: null,
    beforeLockedAwardCte: null,
    beforeLockedCreateRfqCte: null,
    lastCreateRfqSql: null,
    lastSubmitQuoteSql: null,
    lastAwardQuoteSql: null,
    document_counters: [],
    organizations: [
      { id: "org_builder", name: "KBuilders Constructions", org_type: "builder", is_active: true },
      { id: "org_va", name: "Vendor A Co", org_type: "vendor", is_active: true },
      { id: "org_vb", name: "Vendor B Co", org_type: "vendor", is_active: true },
    ],
    users: [
      { id: "usr_buyer", org_id: "org_builder", email: "buyer@kbuilders.in", full_name: "Buyer", role: "buyer", is_active: true },
      { id: "usr_approver", org_id: "org_builder", email: "approver@kbuilders.in", full_name: "Approver", role: "approver", is_active: true },
      { id: "usr_va", org_id: "org_va", email: "va@t.in", full_name: "VA", role: "vendor_admin", is_active: true },
      { id: "usr_vb", org_id: "org_vb", email: "vb@t.in", full_name: "VB", role: "vendor_admin", is_active: true },
    ],
    vendors: [
      { id: "vnd_a", org_id: "org_va", name: "Vendor A Co", town: "Nagercoil", phone: "9842100001", is_verified: true },
      { id: "vnd_b", org_id: "org_vb", name: "Vendor B Co", town: "Marthandam", phone: "9842100002", is_verified: true },
      { id: "vnd_legacy", org_id: null, name: "Legacy Uninvited Brick Yard", town: "Nagercoil", phone: "9842100099", is_verified: true },
    ],
    projects: [
      { id: "prj_1", org_id: "org_builder", name: "Site Alpha", project_code: "NB-2026-0001", site_address: "Nagercoil", town: "Nagercoil", status: "active" },
    ],
    requirements: [
      { id: "req_1", requirement_code: "REQ-20261202-001", org_id: "org_builder", project_id: "prj_1", title: "Indent 1", status: "rfq_created", delivery_address: "Nagercoil", delivery_date: "2027-12-20" },
      { id: "req_2", requirement_code: "REQ-20261202-002", org_id: "org_builder", project_id: "prj_1", title: "Indent 2", status: "rfq_created", delivery_address: "Thuckalay", delivery_date: "2027-12-22" },
    ],
    requirement_line_items: [
      { id: "rli_1", requirement_id: "req_1", material_id: "mat_1", material_name: "OPC 53 Cement", subcategory_name: "Cement, lime and binders", quantity: 100, unit: "Bags" },
      { id: "rli_2", requirement_id: "req_2", material_id: "mat_2", material_name: "TMT Steel 12mm", subcategory_name: "Reinforcing steel", quantity: 5, unit: "Tonnes" },
    ],
    rfqs: [
      { id: "rfq_1", org_id: "org_builder", requirement_id: "req_1", rfq_number: `RFQ-NGL-${fixtureYear}-0001`, title: "RFQ 1", status: "open", submission_deadline: "2027-12-25", delivery_address: "Nagercoil", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" },
      { id: "rfq_2", org_id: "org_builder", requirement_id: "req_2", rfq_number: `RFQ-NGL-${fixtureYear}-0002`, title: "RFQ 2", status: "open", submission_deadline: "2027-12-25", delivery_address: "Thuckalay", created_at: "2026-12-01T10:00:00Z", updated_at: "2026-12-01T10:00:00Z" },
    ],
    rfq_line_items: [
      { id: "rfqi_1", rfq_id: "rfq_1", requirement_line_item_id: "rli_1" },
      { id: "rfqi_2", rfq_id: "rfq_2", requirement_line_item_id: "rli_2" },
    ],
    active_rfq_line_item_claims: [
      { requirement_line_item_id: "rli_1", rfq_id: "rfq_1" },
      { requirement_line_item_id: "rli_2", rfq_id: "rfq_2" },
    ],
    rfq_vendor_invitations: [
      { id: "rvi_a1", rfq_id: "rfq_1", vendor_id: "vnd_a", status: "invited", first_opened_at: null, first_responded_at: null, token_nonce: "nonce_a1", revoked_at: null, token_expires_at: "2027-12-01T00:00:00.000Z", created_at: "2026-12-01T10:01:00Z", updated_at: "2026-12-01T10:01:00Z" },
      { id: "rvi_b1", rfq_id: "rfq_1", vendor_id: "vnd_b", status: "invited", first_opened_at: null, first_responded_at: null, token_nonce: "nonce_b1", revoked_at: null, token_expires_at: "2027-12-01T00:00:00.000Z", created_at: "2026-12-01T10:01:00Z", updated_at: "2026-12-01T10:01:00Z" },
      { id: "rvi_a2", rfq_id: "rfq_2", vendor_id: "vnd_a", status: "invited", first_opened_at: null, first_responded_at: null, token_nonce: "nonce_a2", revoked_at: null, token_expires_at: "2027-12-01T00:00:00.000Z", created_at: "2026-12-01T10:01:00Z", updated_at: "2026-12-01T10:01:00Z" },
    ],
    quotes: historicalBaseline
      ? [
          // Historical quote without an rfq_vendor_invitations row (must stay readable!)
          {
            id: "qte_hist_1", rfq_id: "rfq_1", vendor_id: "vnd_legacy", quote_number: `QTE-NGL-${fixtureYear}-0032`,
            status: "submitted", subtotal_paise: 4100000, tax_paise: 738000, delivery_paise: 100000,
            total_paise: 4938000, valid_until: "2026-12-20", payment_terms: "Immediate", notes: "Legacy",
            created_at: "2026-12-01T09:00:00Z", updated_at: "2026-12-01T09:00:00Z",
          },
        ]
      : [],
    quote_line_items: historicalBaseline
      ? [
          {
            id: "qli_hist_1", quote_id: "qte_hist_1", requirement_line_item_id: "rli_1",
            material_name: "OPC 53 Cement", quantity: 100, unit: "Bags",
            unit_price_paise: 41000, tax_rate_bps: 1800, tax_basis_paise: 4100000,
            tax_source: "vendor_declared", tax_notes: null, tax_paise: 738000, total_paise: 4838000,
          },
        ]
      : [],
    purchase_orders: historicalBaseline
      ? [
          {
            id: "po_hist_1", org_id: "org_builder", project_id: "prj_1", rfq_id: "rfq_legacy",
            quote_id: "qte_legacy_0", vendor_id: "vnd_legacy", po_number: `PO-NGL-${fixtureYear}-0011`,
            status: "issued", subtotal_paise: 100000, tax_paise: 18000, delivery_paise: 0,
            total_paise: 118000, delivery_date: null, delivery_address: "Nagercoil",
            payment_terms: "Net 15", notes: null, pdf_url: "/api/v1/procurement/purchase-orders/po_hist_1/pdf",
            created_by: "usr_approver", created_at: "2026-11-30T10:00:00Z", updated_at: "2026-11-30T10:00:00Z",
          },
        ]
      : [],
    purchase_order_items: [],
    purchase_order_approvals: [],
    purchase_order_revisions: [],
    audit_logs: [],
  };

  async function sql(rawQuery, params = []) {
    const q = rawQuery.replace(/\s+/g, " ").trim().toLowerCase();
    // These fixtures exercise existing quote submission/award concurrency,
    // not the separately tested pre-PO approval queue. Its table is empty.
    if (q.startsWith("select a.quote_id, a.org_id, a.requested_by, a.quote_revision") &&
        q.includes("from quote_approval_requests a") &&
        q.includes("where a.org_id = $1 and ($3::text is null or r.id = $3)")) {
      assert.ok(state.organizations.some((o) => o.id === params[0]));
      assert.ok(state.users.some((u) => u.id === params[1] && u.org_id === params[0]));
      return [];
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
      state.audit_logs.push({ id: params[0], action: params[3], entity_id: params[5] });
      return [];
    }
    if (q === "select * from rfqs where id = $1") return state.rfqs.filter((r) => r.id === params[0]);
    if (q === "select * from rfqs where rfq_number = $1") return state.rfqs.filter((r) => r.rfq_number === params[0]);
    if (q === "select * from rfqs where id = $1 or rfq_number = $1") return state.rfqs.filter((r) => r.id === params[0] || r.rfq_number === params[0]);
    if (q.startsWith("select * from vendors where id = $1") || q.startsWith("select id from vendors where id = $1")) return state.vendors.filter((v) => v.id === params[0]);
    if (q.startsWith("select * from vendors where org_id = $1")) return state.vendors.filter((v) => v.org_id === params[0]);
    if (q.startsWith("select external_vendor_ref from external_vendor_references where shadow_vendor_id = $1 limit 1")) return [];
    if (q.startsWith("select external_vendor_ref from external_vendor_references where org_id = $1 and shadow_vendor_id = $2")) return [];
    if (q.startsWith("select * from organizations where id = $1")) {
      return state.organizations.filter((o) => o.id === params[0]);
    }
    if (q.startsWith("select id, org_id from requirements where id = $1")) {
      return state.requirements
        .filter((r) => r.id === params[0])
        .map((r) => ({ id: r.id, org_id: r.org_id }));
    }
    if (q.startsWith("select id, rfq_id, vendor_id, status, token_nonce, revoked_at, token_expires_at from rfq_vendor_invitations")) {
      return state.rfq_vendor_invitations
        .filter((i) => i.id === params[0] && i.rfq_id === params[1] && i.vendor_id === params[2])
        .map((i) => ({
          id: i.id,
          rfq_id: i.rfq_id,
          vendor_id: i.vendor_id,
          status: i.status,
          token_nonce: i.token_nonce || null,
          revoked_at: i.revoked_at || null,
          token_expires_at: i.token_expires_at || null,
        }));
    }
    if (q.startsWith("select id, status, revoked_at, token_nonce, token_expires_at from rfq_vendor_invitations")) {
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
    if (q.startsWith("select id, status, revoked_at, token_expires_at from rfq_vendor_invitations")) {
      return state.rfq_vendor_invitations
        .filter((i) => i.rfq_id === params[0] && i.vendor_id === params[1])
        .map((i) => ({
          id: i.id,
          status: i.status,
          revoked_at: i.revoked_at || null,
          token_expires_at: i.token_expires_at || null,
        }));
    }
    if (q.startsWith("select id, status from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2")) {
      return state.rfq_vendor_invitations.filter((i) => i.rfq_id === params[0] && i.vendor_id === params[1]);
    }
    if (q.startsWith("select * from rfqs where requirement_id = $1 order by revision desc")) {
      const rows = state.rfqs
        .filter((r) => r.requirement_id === params[0])
        .sort((a, b) => Number(b.revision || 1) - Number(a.revision || 1));
      return q.includes("limit 1") ? rows.slice(0, 1) : rows;
    }
    if (q.startsWith("select vendor_id, status from rfq_vendor_invitations where rfq_id = $1")) {
      return state.rfq_vendor_invitations
        .filter((i) => i.rfq_id === params[0])
        .map((i) => ({ vendor_id: i.vendor_id, status: i.status }));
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
    if (q === "select id, rfq_id from quotes where id = $1") {
      return state.quotes.filter((x) => x.id === params[0]).map((x) => ({ id: x.id, rfq_id: x.rfq_id }));
    }
    if (q === "select * from quotes where id = $1") {
      return state.quotes.filter((x) => x.id === params[0]);
    }
    if (q.startsWith("update quotes set submission_outcome = 'unchanged'")) {
      const x = state.quotes.find((q2) => q2.id === params[0]);
      if (x) x.submission_outcome = "unchanged";
      return x ? [{ id: x.id }] : [];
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
    if (q === "select * from requirements where id = $1") return state.requirements.filter((r) => r.id === params[0]);
    if (q === "select * from organizations where id = $1") {
      return state.organizations.filter((o) => o.id === params[0]);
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
      if (po) {
        po.status = params[0];
        po.approval_status = params[1];
        po.required_approvals = params[2];
        po.revision = po.revision || 1;
      }
      return po ? [po] : [];
    }
    if (q.startsWith("select q.*, v.name as vendor_name")) {
      return state.quotes
        .filter((x) => x.rfq_id === params[0])
        .map((x) => {
          const v = state.vendors.find((vx) => vx.id === x.vendor_id);
          return { ...x, vendor_name: v?.name, vendor_town: v?.town, vendor_contact_person: v?.contact_person || null, vendor_phone: v?.phone || null, is_verified: v?.is_verified };
        });
    }
    if (q === "select * from quote_line_items where quote_id = $1") {
      return state.quote_line_items.filter((x) => x.quote_id === params[0]);
    }
    if (q.startsWith("select") && q.includes("as code from")) {
      const tbl = q.match(/from\s+([a-z_]+)/)[1];
      const col = q.match(/select\s+([a-z_]+)\s+as\s+code/)[1];
      const pfx = String(params[0] || "").replace(/%$/, "");
      return (state[tbl] || []).filter((r) => String(r[col] || "").startsWith(pfx)).map((r) => ({ code: r[col] }));
    }

    if (q.startsWith("select") && q.includes("from requirements where id = $1 and org_id = $2")) {
      return state.requirements.filter((r) => r.id === params[0] && r.org_id === params[1]);
    }
    if (q.startsWith("select") && q.includes("from requirements where requirement_code = $1 and org_id = $2")) {
      return state.requirements.filter((r) => r.requirement_code === params[0] && r.org_id === params[1]);
    }
    if (q.startsWith("select * from requirement_line_items where requirement_id = $1 and id in")) {
      const targetIds = new Set(params.slice(1));
      return state.requirement_line_items.filter((x) => x.requirement_id === params[0] && targetIds.has(x.id));
    }
    if (q === "select * from requirement_line_items where requirement_id = $1") {
      return state.requirement_line_items.filter((x) => x.requirement_id === params[0]);
    }
    if (q.startsWith("select rli.id, rli.material_name, rli.quantity, rli.unit from rfq_line_items rfi")) {
      const rfqId = params[0];
      return state.rfq_line_items
        .filter((rfi) => rfi.rfq_id === rfqId)
        .map((rfi) => {
          const rli = state.requirement_line_items.find((x) => x.id === rfi.requirement_line_item_id);
          return rli ? { id: rli.id, material_name: rli.material_name, quantity: rli.quantity, unit: rli.unit } : null;
        })
        .filter(Boolean);
    }
    if (q.startsWith("with locked_req as ( select id, org_id, status from requirements where id = $1 and org_id = $2 for update")) {
      state.lastCreateRfqSql = rawQuery;
      const reqId = params[0];
      const orgId = params[1];
      if (state.beforeLockedCreateRfqCte) {
        const hook = state.beforeLockedCreateRfqCte;
        state.beforeLockedCreateRfqCte = null;
        await hook();
      }
      return withRfqRowLock(`req:${reqId}`, async () => {
        await Promise.resolve();
        if (state.failNextCreateRfqCte) {
          const err = state.failNextCreateRfqCte;
          state.failNextCreateRfqCte = null;
          throw err;
        }
        const useCounters = q.includes("insert into document_counters");
        if (useCounters && !state.documentCountersPresent) {
          throw new Error('relation "document_counters" does not exist');
        }
        const reqRow = state.requirements.find((r) => r.id === reqId && r.org_id === orgId);
        if (!reqRow) return [];
        const linePayload = JSON.parse(params[8] || "[]");
        const invitePayload = JSON.parse(params[9] || "[]");
        const expectedCount = params[10];
        const validItems = linePayload.filter((lp) =>
          state.requirement_line_items.some((rli) => rli.id === lp.requirement_line_item_id && rli.requirement_id === reqRow.id)
        );
        const conflicts = state.active_rfq_line_item_claims
          .filter((c) => validItems.some((vi) => vi.requirement_line_item_id === c.requirement_line_item_id))
          .map((c) => ({
            requirement_line_item_id: c.requirement_line_item_id,
            rfq_number: state.rfqs.find((r) => r.id === c.rfq_id)?.rfq_number || c.rfq_id,
          }));
        if (validItems.length !== expectedCount || conflicts.length > 0) {
          return [{
            found_req_id: reqRow.id,
            locked_items_count: validItems.length,
            rfq_id: null,
            rfq_number: null,
            title: null,
            submission_deadline: null,
            inserted_items_count: 0,
            inserted_invitations_count: 0,
            conflicts_json: conflicts,
          }];
        }
        if (state.forceRfqNumberCollisionCount > 0) {
          state.forceRfqNumberCollisionCount -= 1;
          const err = new Error('duplicate key value violates unique constraint "ix_rfqs_rfq_number"');
          err.code = "23505";
          err.constraint = "ix_rfqs_rfq_number";
          throw err;
        }
        let rfqNumber = params[3];
        if (useCounters) {
          assert.match(rawQuery, /case\s+when\s+length\(s\.last_value::text\)\s*>=\s*4/i);
          const key = params[11];
          let floorVal = 0;
          for (const existing of state.rfqs) {
            const val = String(existing.rfq_number || "");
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
          rfqNumber = `${key}${String(ctr.last_value).padStart(4, "0")}`;
        }
        if (state.rfqs.some((r) => r.rfq_number === rfqNumber)) {
          const err = new Error('duplicate key value violates unique constraint "ix_rfqs_rfq_number"');
          err.code = "23505";
          err.constraint = "ix_rfqs_rfq_number";
          throw err;
        }
        const rfqRow = {
          id: params[2], org_id: reqRow.org_id, requirement_id: reqRow.id,
          rfq_number: rfqNumber, title: params[4], status: "open",
          submission_deadline: params[5] || null, delivery_address: params[6],
          instructions: params[7], created_at: nextIso(), updated_at: nextIso(),
        };
        state.rfqs.push(rfqRow);
        for (const lp of validItems) {
          state.rfq_line_items.push({ id: lp.rfq_line_item_id, rfq_id: rfqRow.id, requirement_line_item_id: lp.requirement_line_item_id });
          state.active_rfq_line_item_claims.push({ requirement_line_item_id: lp.requirement_line_item_id, rfq_id: rfqRow.id });
        }
        let invCount = 0;
        for (const inv of invitePayload) {
          if (state.vendors.some((v) => v.id === inv.vendor_id)) {
            state.rfq_vendor_invitations.push({
              id: inv.inv_id, rfq_id: rfqRow.id, vendor_id: inv.vendor_id,
              status: "invited", first_opened_at: null, first_responded_at: null,
              token_nonce: `nonce-${inv.inv_id}`, revoked_at: null,
              token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
              created_at: nextIso(), updated_at: nextIso(),
            });
            invCount++;
          }
        }
        reqRow.status = "rfq_created";
        return [{
          found_req_id: reqRow.id,
          locked_items_count: validItems.length,
          rfq_id: rfqRow.id,
          rfq_number: rfqRow.rfq_number,
          title: rfqRow.title,
          submission_deadline: rfqRow.submission_deadline,
          inserted_items_count: validItems.length,
          inserted_invitations_count: invCount,
          conflicts_json: [],
        }];
      });
    }

    if (q.startsWith("with target_rfq as ( select id, org_id, rfq_number, status from rfqs")) {
      const target = state.rfqs.find((r) => r.id === params[0] || r.rfq_number === params[0]);
      if (!target) return [];
      return withRfqRowLock(target.id, async () => {
        await Promise.resolve();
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
      });
    }

    if (q.startsWith("with locked_rfq as ( select r.id, r.requirement_id, r.status, r.submission_deadline, r.collection_deadline, r.created_at, r.submission_closes_at from rfqs")) {
      state.lastSubmitQuoteSql = rawQuery;
      const rfqId = params[0];
      if (state.beforeLockedQuoteCte) {
        const hook = state.beforeLockedQuoteCte;
        state.beforeLockedQuoteCte = null;
        await hook();
      }
      return withRfqRowLock(rfqId, async () => {
        await Promise.resolve();
        if (state.failNextQuoteCte) {
          const err = state.failNextQuoteCte;
          state.failNextQuoteCte = null;
          throw err;
        }
        const useCounters = q.includes("insert into document_counters");
        if (useCounters && !state.documentCountersPresent) {
          throw new Error('relation "document_counters" does not exist');
        }
        const rfqRow = state.rfqs.find((x) => x.id === rfqId);
        if (!rfqRow) return [];
        const reqRow = state.requirements.find((x) => x.id === rfqRow.requirement_id) || null;
        const invRow = state.rfq_vendor_invitations.find((x) => x.rfq_id === rfqRow.id && x.vendor_id === params[1]) || null;
        const allowUninvited = params[17] === true;
        const expectedInvId = String(params[18] || "");
        const expectedNonce = String(params[19] || "");
        const matchedInv = invRow && (!expectedInvId || (invRow.id === expectedInvId && (!expectedNonce || invRow.token_nonce === expectedNonce)));
        const todayUtc = new Date().toISOString().slice(0, 10);
        const rfqOpen = ["open", "issued", "active", "submitted"].includes(String(rfqRow.status).toLowerCase());
        const deadlineOk = rfqRow.submission_closes_at ? Date.parse(rfqRow.submission_closes_at) > Date.now() : (!rfqRow.submission_deadline || String(rfqRow.submission_deadline).slice(0, 10) >= todayUtc);
        const reqOk = !reqRow || ["submitted", "rfq_created", "quoted"].includes(String(reqRow.status).toLowerCase());
        const invActiveOk = matchedInv && !["declined", "revoked"].includes(String(invRow.status || "invited").toLowerCase()) && !invRow.revoked_at && (!invRow.token_expires_at || new Date(invRow.token_expires_at).getTime() > Date.now());
        const invOk = invRow ? invActiveOk : allowUninvited;
        if (!rfqOpen || !deadlineOk || !reqOk || !invOk) {
          return [{
            rfq_status: rfqRow.status, rfq_deadline: rfqRow.submission_deadline, rfq_closes_at: rfqRow.submission_closes_at, rfq_created_at: rfqRow.created_at,
            req_status: reqRow?.status || null, inv_status: invRow?.status || null,
            inv_revoked_at: invRow?.revoked_at || null, inv_token_expires_at: invRow?.token_expires_at || null,
            quote_id: null, quote_number: null, payment_terms: null, inserted_lines_count: 0,
          }];
        }

        if (state.forceQuoteNumberCollisionCount > 0) {
          state.forceQuoteNumberCollisionCount -= 1;
          const err = new Error('duplicate key value violates unique constraint "ix_quotes_quote_number"');
          err.code = "23505";
          err.constraint = "ix_quotes_quote_number";
          throw err;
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
          assert.match(rawQuery, /case\s+when\s+length\(s\.last_value::text\)\s*>=\s*4/i);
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

        const lines = JSON.parse(params[11] || "[]");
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
          created_at: nextIso(), updated_at: nextIso(),
        };
        let updatedInv = invRow;
        try {
          state.quotes.push(qRow);
          for (const li of lines) state.quote_line_items.push({ quote_id: qRow.id, ...li });
          const ts = nextIso();
          if (invRow) {
            invRow.status = "quoted";
            invRow.first_opened_at = invRow.first_opened_at || ts;
            invRow.first_responded_at = invRow.first_responded_at || ts;
            invRow.updated_at = ts;
            updatedInv = invRow;
          } else {
            const rec = {
              id: params[12], rfq_id: rfqRow.id, vendor_id: params[1], status: "quoted",
              first_opened_at: ts, first_responded_at: ts,
              token_nonce: params[20], revoked_at: null,
              token_expires_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
              created_at: ts, updated_at: ts,
            };
            state.rfq_vendor_invitations.push(rec);
            updatedInv = rec;
          }
          if (reqRow && ["submitted", "rfq_created"].includes(String(reqRow.status).toLowerCase())) {
            reqRow.status = "quoted";
          }
          if (state.failQuoteCteAfterInsert) {
            const err = state.failQuoteCteAfterInsert;
            state.failQuoteCteAfterInsert = null;
            throw err;
          }
        } catch (e) {
          state.quotes = snapshot.quotes;
          state.quote_line_items = snapshot.quote_line_items;
          state.rfq_vendor_invitations = snapshot.invitations;
          state.requirements = snapshot.requirements;
          throw e;
        }
        return [{
          rfq_status: rfqRow.status, rfq_deadline: rfqRow.submission_deadline, rfq_closes_at: rfqRow.submission_closes_at, rfq_created_at: rfqRow.created_at,
          req_status: reqRow?.status || null, inv_status: updatedInv?.status || null,
          inv_revoked_at: updatedInv?.revoked_at || null, inv_token_expires_at: updatedInv?.token_expires_at || null,
          quote_id: qRow.id, quote_number: qRow.quote_number,
          payment_terms: qRow.payment_terms, inserted_lines_count: lines.length,
          submission_outcome: qRow.submission_outcome,
        }];
      });
    }

    if (q.startsWith("with locked_rfq as ( select id, org_id, requirement_id, status from rfqs")) {
      state.lastAwardQuoteSql = rawQuery;
      const rfqId = params[0];
      const quoteId = params[1];
      if (state.beforeLockedAwardCte) {
        const hook = state.beforeLockedAwardCte;
        state.beforeLockedAwardCte = null;
        await hook();
      }
      return withRfqRowLock(rfqId, async () => {
        await Promise.resolve();
        if (state.failNextAwardCte) {
          const err = state.failNextAwardCte;
          state.failNextAwardCte = null;
          throw err;
        }
        const useCounters = q.includes("insert into document_counters");
        if (useCounters && !state.documentCountersPresent) {
          throw new Error('relation "document_counters" does not exist');
        }
        const rfqRow = state.rfqs.find((x) => x.id === rfqId);
        if (!rfqRow) return [];
        const reqRow = state.requirements.find((x) => x.id === rfqRow.requirement_id) || null;
        const qRow = state.quotes.find((x) => x.id === quoteId && x.rfq_id === rfqRow.id) || null;
        const quotePoCount = state.purchase_orders.filter((p) => p.quote_id === quoteId).length;
        const rfqPoCount = state.purchase_orders.filter((p) => p.rfq_id === rfqId && String(p.status).toLowerCase() !== "cancelled").length;
        const isAdmin = params[params.length - 2] === true;
        const userOrg = params[params.length - 1];
        const eligible =
          reqRow && qRow && (isAdmin || rfqRow.org_id === userOrg) &&
          ["open", "issued", "active", "submitted"].includes(String(rfqRow.status).toLowerCase()) &&
          !["awarded", "rejected", "cancelled", "withdrawn"].includes(String(qRow.status).toLowerCase()) &&
          !["awarded", "closed", "cancelled", "draft"].includes(String(reqRow.status).toLowerCase()) &&
          quotePoCount === 0 && rfqPoCount === 0;
        if (!eligible) {
          return [{
            rfq_id: rfqRow.id, rfq_org_id: rfqRow.org_id, rfq_status: rfqRow.status,
            req_id: reqRow?.id || null, req_status: reqRow?.status || null,
            quote_id: qRow?.id || null, quote_status: qRow?.status || null,
            quote_po_count: quotePoCount, rfq_po_count: rfqPoCount,
            po_id: null, po_number: null, vendor_id: null, pdf_url: null, total_paise: null,
          }];
        }

        if (state.forcePoNumberCollisionCount > 0) {
          state.forcePoNumberCollisionCount -= 1;
          const err = new Error('duplicate key value violates unique constraint "ix_purchase_orders_po_number"');
          err.code = "23505";
          err.constraint = "ix_purchase_orders_po_number";
          throw err;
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
          assert.match(rawQuery, /case\s+when\s+length\(s\.last_value::text\)\s*>=\s*4/i);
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
        if (q.includes("ins_po_approvals as") && !q.includes("join quote_approval_decisions d")) {
          state.purchase_order_approvals.push({id:`poa_${crypto.randomUUID()}`,purchase_order_id:poRow.id,approver_user_id:params[2],decision:"approved",approval_level:1,created_at:nextIso(),reason:params[5] || "Award approval"});
        }
        for (const li of state.quote_line_items.filter((x) => x.quote_id === qRow.id)) {
          state.purchase_order_items.push({ id: `poi_${crypto.randomUUID().slice(0, 12)}`, purchase_order_id: poRow.id, quote_line_item_id: li.id });
        }
        return [{
          rfq_id: rfqRow.id, rfq_org_id: rfqRow.org_id, rfq_status: rfqRow.status,
          req_id: reqRow.id, req_status: reqRow.status,
          quote_id: qRow.id, quote_status: qRow.status,
          quote_po_count: quotePoCount, rfq_po_count: rfqPoCount,
          po_id: poRow.id, po_number: poRow.po_number, vendor_id: poRow.vendor_id,
          pdf_url: poRow.pdf_url, total_paise: poRow.total_paise,
        }];
      });
    }

    throw new Error(`Unhandled query in concurrency mock: ${rawQuery}`);
  }

  return { state, sql };
}

let activeDb = createConcurrentMockDb();
const realNeon = require(path.join(TMP_COMPILED_DIR, "lib", "neon.js"));
const patchedNeon = {
  ...realNeon,
  dbConfigured: () => true,
  sql: async (q, p) => activeDb.sql(q, p),
  sqlOne: async (q, p) => {
    const rows = await activeDb.sql(q, p);
    return rows.length > 0 ? rows[0] : null;
  },
};

const origLoad = Module._load;
Module._load = function (request) {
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
const routeMod = require(path.join(TMP_COMPILED_DIR, "app", "api", "v1", "[...path]", "route.js"));

async function callRoute(method, urlPath, { body = null, token = null } = {}) {
  const cleanPath = urlPath.replace(/^\/api\/v1\//, "").split("?")[0].split("/").filter(Boolean);
  const headers = { "content-type": "application/json" };
  if (token) headers.authorization = `Bearer ${token}`;
  const req = new Request(`http://localhost:3000${urlPath}`, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const res = await routeMod[method](req, { params: Promise.resolve({ path: cleanPath }) });
  const raw = await res.text();
  let jsonBody = raw;
  try { jsonBody = JSON.parse(raw); } catch {}
  return { status: res.status, body: jsonBody };
}

function sampleQuoteBody(rfqId, pricePaise = 38000, extra = {}) {
  const rfi = activeDb.state.rfq_line_items.find((x) => x.rfq_id === rfqId);
  const rliId = rfi ? rfi.requirement_line_item_id : "rli_1";
  const rli = activeDb.state.requirement_line_items.find((x) => x.id === rliId);
  return {
    rfq_id: rfqId,
    delivery_paise: 100000,
    items: [
      {
        material_name: rli?.material_name || "OPC 53 Cement",
        requirement_line_item_id: rliId,
        quantity: rli?.quantity || 100,
        unit: rli?.unit || "Bags",
        unit_price_paise: pricePaise,
        tax_rate_bps: 1800,
      },
    ],
    ...extra,
  };
}

after(() => {
  fs.rmSync(TMP_COMPILED_DIR, { recursive: true, force: true });
});

describe("Next.js procurement concurrency, atomicity & numbering suite", () => {
  it("handles concurrent quote submissions from multiple vendors with monotonic numbers beyond historical 0032", async () => {
    activeDb = createConcurrentMockDb();
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const vbTok = serverAuth.signToken({ sub: "usr_vb" });

    const [r1, r2] = await Promise.all([
      callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 38000) }),
      callRoute("POST", "/api/v1/procurement/quotes", { token: vbTok, body: sampleQuoteBody("rfq_1", 39000) }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    assert.notEqual(r1.body.quote_number, r2.body.quote_number);
    const nums = [r1.body.quote_number, r2.body.quote_number].sort();
    assert.deepEqual(nums, [`QTE-NGL-${fixtureYear}-0033`, `QTE-NGL-${fixtureYear}-0034`]);
    assert.equal(activeDb.state.quote_line_items.length, 3);
    // Legacy historical quote without invitation stays intact and readable in comparison matrix
    const cmp = await callRoute("GET", "/api/v1/procurement/quotes/compare/rfq_1", {
      token: serverAuth.signToken({ sub: "usr_buyer" }),
    });
    assert.equal(cmp.status, 200);
    assert.equal(cmp.body.quotes_count, 3);
  });

  it("retries quote_number unique constraint (23505) up to bound and never swallows non-unique errors", async () => {
    activeDb = createConcurrentMockDb({ documentCountersPresent: true });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    activeDb.state.forceQuoteNumberCollisionCount = 2;

    const ok = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vaTok,
      body: sampleQuoteBody("rfq_1", 38000),
    });
    assert.equal(ok.status, 200);
    assert.equal(activeDb.state.forceQuoteNumberCollisionCount, 0);

    // Exhausted retries fail cleanly with 500
    activeDb.state.forceQuoteNumberCollisionCount = 6;
    const failCollision = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vaTok,
      body: sampleQuoteBody("rfq_1", 37500),
    });
    assert.equal(failCollision.status, 500);
    assert.equal(activeDb.state.quotes.length, 2); // historical + first ok

    // Non-unique DB error propagates immediately without leaving partial quote/line items
    activeDb.state.forceQuoteNumberCollisionCount = 0;
    const prevQuotes = activeDb.state.quotes.length;
    const prevLines = activeDb.state.quote_line_items.length;
    activeDb.state.failNextQuoteCte = new Error("simulated quote line constraint failure");
    const errRes = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: serverAuth.signToken({ sub: "usr_vb" }),
      body: sampleQuoteBody("rfq_1", 37000),
    });
    assert.equal(errRes.status, 500);
    assert.equal(activeDb.state.quotes.length, prevQuotes);
    assert.equal(activeDb.state.quote_line_items.length, prevLines);
    assert.equal(
      activeDb.state.rfq_vendor_invitations.find((i) => i.rfq_id === "rfq_1" && i.vendor_id === "vnd_b").status,
      "invited"
    );
  });

  it("blocks submitQuote racing with closeRfq when RFQ transitions to closed between pre-check and CTE lock", async () => {
    activeDb = createConcurrentMockDb();
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });

    // Inject RFQ closure right after submitQuote passes initial read-only validation, before CTE FOR UPDATE runs
    activeDb.state.beforeLockedQuoteCte = async () => {
      const closeRes = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/close", { token: buyerTok });
      assert.equal(closeRes.status, 200);
    };

    const subRes = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vaTok,
      body: sampleQuoteBody("rfq_1", 38000),
    });
    assert.equal(subRes.status, 400);
    assert.match(subRes.body.detail, /closed/i);
    assert.equal(activeDb.state.quotes.length, 1); // Only historical baseline remains
    assert.equal(activeDb.state.active_rfq_line_item_claims.filter((c) => c.rfq_id === "rfq_1").length, 0);
  });

  it("allows quotation after first comparison, but rechecks exact cutoff after acquiring the write lock", async () => {
    activeDb = createConcurrentMockDb();
    const rfq = activeDb.state.rfqs.find(r => r.id === "rfq_1");
    rfq.created_at = new Date(Date.now() - 12 * 3600000).toISOString();
    rfq.collection_deadline = new Date(Date.now() - 11 * 3600000).toISOString();
    rfq.submission_closes_at = new Date(Date.now() + 12 * 3600000).toISOString();
    const first = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: serverAuth.signToken({ sub: "usr_va" }), body: sampleQuoteBody("rfq_1", 38000),
    });
    assert.equal(first.status, 200, JSON.stringify(first.body));
    const count = activeDb.state.quotes.length;
    const lineCount = activeDb.state.quote_line_items.length;
    activeDb.state.beforeLockedQuoteCte = async () => {
      // Simulate the exact closing moment passing between the handler's
      // eligibility check and the database's locked write.
      rfq.submission_closes_at = new Date(Date.now() - 1000).toISOString();
    };
    const second = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: serverAuth.signToken({ sub: "usr_vb" }), body: sampleQuoteBody("rfq_1", 39000),
    });
    assert.equal(second.status, 400, JSON.stringify(second.body));
    assert.match(second.body.detail, /deadline has passed/i);
    assert.equal(activeDb.state.quotes.length, count);
    assert.equal(activeDb.state.quote_line_items.length, lineCount);
    assert.match(activeDb.state.lastSubmitQuoteSql, /submission_closes_at[\s\S]*clock_timestamp\(\)/);
  });

  it("prevents concurrent double-award on same quote and competing quotes, and stops award vs close race", async () => {
    activeDb = createConcurrentMockDb();
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const vbTok = serverAuth.signToken({ sub: "usr_vb" });

    const qa = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 38000) })).body.quote_id;
    const qb = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vbTok, body: sampleQuoteBody("rfq_1", 39000) })).body.quote_id;

    // 1. Concurrent award on same quote + competing quote simultaneously
    const [r1, r2, r3] = await Promise.all([
      callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, { token: approverTok, body: { notes: "A1" } }),
      callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, { token: approverTok, body: { notes: "A2" } }),
      callRoute("POST", `/api/v1/procurement/quotes/${qb}/award`, { token: approverTok, body: { notes: "B1" } }),
    ]);

    const okCount = [r1, r2, r3].filter((r) => r.status === 200).length;
    const failCount = [r1, r2, r3].filter((r) => r.status === 400).length;
    assert.equal(okCount, 1);
    assert.equal(failCount, 2);
    assert.equal(activeDb.state.purchase_orders.filter((p) => p.rfq_id === "rfq_1").length, 1);
    const createdPo = activeDb.state.purchase_orders.find((p) => p.rfq_id === "rfq_1");
    assert.equal(createdPo.po_number, `PO-NGL-${fixtureYear}-0012`);

    // 2. Closing an already-awarded RFQ is rejected cleanly
    const closeAfterAward = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_1/close", { token: buyerTok });
    assert.equal(closeAfterAward.status, 400);

    // 3. Award racing with Close on rfq_2 (closure wins right before locked award CTE runs)
    const qc = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_2", 42000) })).body.quote_id;
    activeDb.state.beforeLockedAwardCte = async () => {
      const c = await callRoute("POST", "/api/v1/procurement/rfqs/rfq_2/close", { token: buyerTok });
      assert.equal(c.status, 200);
    };
    const awardAfterClose = await callRoute("POST", `/api/v1/procurement/quotes/${qc}/award`, { token: approverTok, body: {} });
    assert.equal(awardAfterClose.status, 400);
    assert.equal(activeDb.state.purchase_orders.filter((p) => p.rfq_id === "rfq_2").length, 0);
  });

  it("enforces uq_purchase_orders_quote_id non-retry and rolls back atomically on award CTE error", async () => {
    activeDb = createConcurrentMockDb();
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const qa = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 38000) })).body.quote_id;

    // Simulate failure inside atomic award CTE
    activeDb.state.failNextAwardCte = new Error("simulated po item failure");
    const errAward = await callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, { token: approverTok, body: {} });
    assert.equal(errAward.status, 500);
    assert.equal(activeDb.state.purchase_orders.filter((p) => p.rfq_id === "rfq_1").length, 0);
    assert.equal(activeDb.state.rfqs.find((r) => r.id === "rfq_1").status, "open");
    assert.equal(activeDb.state.quotes.find((q) => q.id === qa).status, "submitted");

    // po_number unique violation (23505) retries safely; uq_purchase_orders_quote_id fails with 400 without retry
    activeDb.state.forcePoNumberCollisionCount = 2;
    const retryOk = await callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, { token: approverTok, body: {} });
    assert.equal(retryOk.status, 200);
    assert.equal(activeDb.state.forcePoNumberCollisionCount, 0);
    assert.equal(retryOk.body.po_number, `PO-NGL-${fixtureYear}-0012`);

    // Pre-existing unmigrated schema fallback (documentCountersPresent: false) still works safely
    activeDb = createConcurrentMockDb({ documentCountersPresent: false });
    const q2 = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_2", 40000) })).body;
    assert.equal(q2.quote_number, `QTE-NGL-${fixtureYear}-0033`);
    const po2 = await callRoute("POST", `/api/v1/procurement/quotes/${q2.quote_id}/award`, { token: approverTok, body: {} });
    assert.equal(po2.status, 200);
    assert.equal(po2.body.po_number, `PO-NGL-${fixtureYear}-0012`);
  });

  it("allocates sequential numbers cleanly at 9999, 10000, 10001, and 125000 without lpad truncation", async () => {
    activeDb = createConcurrentMockDb();
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });

    // Seed counters right before 10,000 rollover (4-digit boundary) and large value 124,999
    activeDb.state.document_counters.push(
      { counter_key: `QTE-NGL-${fixtureYear}-`, last_value: 9998 },
      { counter_key: `PO-NGL-${fixtureYear}-`, last_value: 9998 },
      { counter_key: `RFQ-NGL-${fixtureYear}-`, last_value: 9998 }
    );

    const q9999 = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 38000) });
    const q10000 = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 37500) });
    const q10001 = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 37000) });
    assert.equal(q9999.status, 200);
    assert.equal(q10000.status, 200);
    assert.equal(q10001.status, 200);
    assert.equal(q9999.body.quote_number, `QTE-NGL-${fixtureYear}-9999`);
    assert.equal(q10000.body.quote_number, `QTE-NGL-${fixtureYear}-10000`);
    assert.equal(q10001.body.quote_number, `QTE-NGL-${fixtureYear}-10001`);
    assert.match(activeDb.state.lastSubmitQuoteSql, /case\s+when\s+length\(s\.last_value::text\)\s*>=\s*4/i);
    assert.doesNotMatch(activeDb.state.lastSubmitQuoteSql, /\|\|\s*lpad\(/i);

    const po9999 = await callRoute("POST", `/api/v1/procurement/quotes/${q9999.body.quote_id}/award`, { token: approverTok, body: {} });
    assert.equal(po9999.status, 200);
    assert.equal(po9999.body.po_number, `PO-NGL-${fixtureYear}-9999`);

    const qRfq2 = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_2", 40000) });
    const po10000 = await callRoute("POST", `/api/v1/procurement/quotes/${qRfq2.body.quote_id}/award`, { token: approverTok, body: {} });
    assert.equal(po10000.status, 200);
    assert.equal(po10000.body.po_number, `PO-NGL-${fixtureYear}-10000`);
    assert.match(activeDb.state.lastAwardQuoteSql, /case\s+when\s+length\(s\.last_value::text\)\s*>=\s*4/i);
    assert.doesNotMatch(activeDb.state.lastAwardQuoteSql, /\|\|\s*lpad\(/i);

    // Create two unclaimed requirements/line items for atomic createRfq 9999 -> 10000 -> 125000
    activeDb.state.requirements.push(
      { id: "req_hi_1", requirement_code: "REQ-20261203-001", org_id: "org_builder", project_id: "prj_1", title: "Hi 1", status: "submitted", delivery_address: "Nagercoil", delivery_date: "2027-12-28" },
      { id: "req_hi_2", requirement_code: "REQ-20261203-002", org_id: "org_builder", project_id: "prj_1", title: "Hi 2", status: "submitted", delivery_address: "Nagercoil", delivery_date: "2027-12-28" },
      { id: "req_hi_3", requirement_code: "REQ-20261203-003", org_id: "org_builder", project_id: "prj_1", title: "Hi 3", status: "submitted", delivery_address: "Nagercoil", delivery_date: "2027-12-28" }
    );
    activeDb.state.requirement_line_items.push(
      { id: "rli_hi_1", requirement_id: "req_hi_1", material_id: "mat_1", material_name: "Steel", subcategory_name: "Steel", quantity: 10, unit: "Tonnes" },
      { id: "rli_hi_2", requirement_id: "req_hi_2", material_id: "mat_1", material_name: "Sand", subcategory_name: "Sand", quantity: 20, unit: "CFT" },
      { id: "rli_hi_3", requirement_id: "req_hi_3", material_id: "mat_1", material_name: "Bricks", subcategory_name: "Bricks", quantity: 1000, unit: "Nos" }
    );
    const rfq9999 = await callRoute("POST", "/api/v1/procurement/rfqs", { token: buyerTok, body: { requirement_id: "req_hi_1", vendor_ids: ["vnd_a"] } });
    const rfq10000 = await callRoute("POST", "/api/v1/procurement/rfqs", { token: buyerTok, body: { requirement_id: "req_hi_2", vendor_ids: ["vnd_a"] } });
    assert.equal(rfq9999.status, 200);
    assert.equal(rfq10000.status, 200);
    assert.equal(rfq9999.body.rfq_number, `RFQ-NGL-${fixtureYear}-9999`);
    assert.equal(rfq10000.body.rfq_number, `RFQ-NGL-${fixtureYear}-10000`);

    // Verify large counter >= 125,000
    activeDb.state.document_counters.find((c) => c.counter_key === `RFQ-NGL-${fixtureYear}-`).last_value = 124999;
    const rfqLarge = await callRoute("POST", "/api/v1/procurement/rfqs", { token: buyerTok, body: { requirement_id: "req_hi_3", vendor_ids: ["vnd_a"] } });
    assert.equal(rfqLarge.status, 200);
    assert.equal(rfqLarge.body.rfq_number, `RFQ-NGL-${fixtureYear}-125000`);
  });

  it("executes Next.js createRfq atomically with zero orphans on concurrent claim or CTE failure", async () => {
    activeDb = createConcurrentMockDb();
    const buyerTok = serverAuth.signToken({ sub: "usr_buyer" });
    activeDb.state.requirements.push({
      id: "req_3", requirement_code: "REQ-20261203-004", org_id: "org_builder", project_id: "prj_1",
      title: "Indent 3", status: "submitted", delivery_address: "Nagercoil", delivery_date: "2027-12-28",
    });
    activeDb.state.requirement_line_items.push({
      id: "rli_3", requirement_id: "req_3", material_id: "mat_1", material_name: "M-Sand", subcategory_name: "Sand", quantity: 100, unit: "CFT",
    });

    // Mid-CTE error leaves 0 rfqs, 0 rfq_line_items, 0 claims, 0 invitations
    activeDb.state.failNextCreateRfqCte = new Error("simulated createRfq mid-CTE failure");
    const errRes = await callRoute("POST", "/api/v1/procurement/rfqs", {
      token: buyerTok,
      body: { requirement_id: "req_3", line_item_ids: ["rli_3"], vendor_ids: ["vnd_a", "vnd_b"] },
    });
    assert.equal(errRes.status, 500);
    assert.equal(activeDb.state.rfqs.filter((r) => r.requirement_id === "req_3").length, 0);
    assert.equal(activeDb.state.rfq_line_items.filter((x) => x.requirement_line_item_id === "rli_3").length, 0);
    assert.equal(activeDb.state.active_rfq_line_item_claims.filter((c) => c.requirement_line_item_id === "rli_3").length, 0);
    assert.equal(activeDb.state.requirements.find((r) => r.id === "req_3").status, "submitted");

    // Competing concurrent createRfq requests for same line item: strictly 1 succeeds, 0 orphan RFQs created
    const [r1, r2] = await Promise.all([
      callRoute("POST", "/api/v1/procurement/rfqs", {
        token: buyerTok,
        body: { requirement_id: "req_3", line_item_ids: ["rli_3"], vendor_ids: ["vnd_a"] },
      }),
      callRoute("POST", "/api/v1/procurement/rfqs", {
        token: buyerTok,
        body: { requirement_id: "req_3", line_item_ids: ["rli_3"], vendor_ids: ["vnd_b"] },
      }),
    ]);
    assert.deepEqual([r1.status, r2.status].sort((a, b) => a - b), [200, 400]);
    assert.equal(activeDb.state.rfqs.filter((r) => r.requirement_id === "req_3").length, 1);
    assert.equal(activeDb.state.active_rfq_line_item_claims.filter((c) => c.requirement_line_item_id === "rli_3").length, 1);
  });
});

describe("Neon HTTP read/write classification, transport retries & error fidelity (real neon.ts)", () => {
  it("1. retries read queries and pure read-only WITH CTEs on transient 5xx/network errors", async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls += 1;
      if (calls === 1) {
        return new Response(JSON.stringify({ message: "upstream timeout" }), { status: 502 });
      }
      if (calls === 2) {
        throw new Error("ECONNRESET");
      }
      return new Response(JSON.stringify({ rows: [{ id: "rfq_1" }] }), { status: 200 });
    };

    const rows = await realNeon.sql(
      "WITH open_rfqs AS (SELECT id, updated_at FROM rfqs WHERE status = 'update') SELECT id FROM open_rfqs",
      [],
      { fetchImpl: mockFetch, retryDelayMs: 0 }
    );
    assert.equal(calls, 3);
    assert.deepEqual(rows, [{ id: "rfq_1" }]);
  });

  it("2. never classifies writable CTEs or locking statements as ordinary reads", () => {
    assert.equal(realNeon.isReadOnlySql("SELECT * FROM rfqs WHERE status = 'delete'"), true);
    assert.equal(realNeon.isReadOnlySql("WITH summary AS (SELECT id, created_at FROM rfqs) SELECT * FROM summary"), true);

    assert.equal(
      realNeon.isReadOnlySql(
        "WITH target_rfq AS (SELECT id FROM rfqs WHERE id = $1 FOR UPDATE), closed_rfq AS (UPDATE rfqs SET status = 'closed' RETURNING id) SELECT * FROM closed_rfq"
      ),
      false
    );
    assert.equal(
      realNeon.isReadOnlySql(
        "WITH locked_rfq AS (SELECT id FROM rfqs FOR UPDATE), ins_quote AS (INSERT INTO quotes (id) VALUES ($1) RETURNING id) SELECT * FROM ins_quote"
      ),
      false
    );
    assert.equal(
      realNeon.isReadOnlySql(
        "WITH locked_rfq AS (SELECT id FROM rfqs FOR UPDATE), ins_po AS (INSERT INTO purchase_orders (id) VALUES ($1) RETURNING id) SELECT * FROM ins_po"
      ),
      false
    );
    assert.equal(realNeon.isReadOnlySql("SELECT * FROM rfqs FOR UPDATE"), false);
    assert.equal(realNeon.isReadOnlySql("SELECT 1; DELETE FROM quotes"), false);
  });

  it("3. never retries SQL constraint errors and preserves code, constraint, detail, and definiteFailure", async () => {
    let calls = 0;
    const mockFetch = async () => {
      calls += 1;
      return new Response(
        JSON.stringify({
          message: 'duplicate key value violates unique constraint "ix_quotes_quote_number"',
          code: "23505",
          constraint: "ix_quotes_quote_number",
          detail: "Key (quote_number)=(QTE-NGL-2026-0033) already exists.",
        }),
        { status: 400 }
      );
    };

    // Even when called on a SELECT/WITH query shape, constraint/4xx errors must fail fast without retrying
    await assert.rejects(
      () =>
        realNeon.sql(
          "WITH cte AS (SELECT id FROM quotes) SELECT * FROM cte",
          [],
          { fetchImpl: mockFetch, retryDelayMs: 0 }
        ),
      (err) => {
        assert.ok(err instanceof realNeon.NeonSqlError);
        assert.equal(err.code, "23505");
        assert.equal(err.constraint, "ix_quotes_quote_number");
        assert.match(err.detail, /QTE-NGL-2026-0033/);
        assert.equal(err.failureKind, "constraint");
        assert.equal(err.definiteFailure, true);
        assert.equal(err.commitOutcomeUncertain, false);
        assert.equal(realNeon.isUniqueViolation(err, ["quote_number"]), true);
        return true;
      }
    );
    assert.equal(calls, 1);
  });

  it("4. does not replay submitQuote on network failure after possible commit (zero duplicate quotes, HTTP 503)", async () => {
    activeDb = createConcurrentMockDb();
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    let writeFetchCalls = 0;

    // Route write CTE calls through realNeon.sql with a failing HTTP fetch simulating dropped response after commit
    const origSqlOne = patchedNeon.sqlOne;
    patchedNeon.sqlOne = async (query, params, options) => {
      if (/with locked_rfq as/i.test(query)) {
        return realNeon.sqlOne(query, params, {
          ...options,
          retryDelayMs: 0,
          fetchImpl: async () => {
            writeFetchCalls += 1;
            // Simulate PostgreSQL already committed before TCP connection drops
            throw new Error("socket hang up after commit");
          },
        });
      }
      return activeDb.sql(query, params).then((r) => (r.length ? r[0] : null));
    };

    try {
      const res = await callRoute("POST", "/api/v1/procurement/quotes", {
        token: vaTok,
        body: sampleQuoteBody("rfq_1", 38000),
      });
      assert.equal(writeFetchCalls, 1);
      assert.equal(res.status, 503);
      assert.equal(res.body.uncertain_commit, true);
    } finally {
      patchedNeon.sqlOne = origSqlOne;
    }
  });

  it("5. does not replay awardQuote on HTTP 502 after possible commit (zero duplicate POs, HTTP 503)", async () => {
    activeDb = createConcurrentMockDb();
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const qa = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 38000) })).body.quote_id;

    let awardFetchCalls = 0;
    const origSqlOne = patchedNeon.sqlOne;
    patchedNeon.sqlOne = async (query, params, options) => {
      if (/with locked_rfq as[\s\S]*ins_po/i.test(query)) {
        return realNeon.sqlOne(query, params, {
          ...options,
          retryDelayMs: 0,
          fetchImpl: async () => {
            awardFetchCalls += 1;
            return new Response(JSON.stringify({ message: "Bad Gateway after commit" }), { status: 502 });
          },
        });
      }
      return activeDb.sql(query, params).then((r) => (r.length ? r[0] : null));
    };

    try {
      const res = await callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, {
        token: approverTok,
        body: {},
      });
      assert.equal(awardFetchCalls, 1);
      assert.equal(res.status, 503);
      assert.equal(res.body.uncertain_commit, true);
      assert.equal(res.body.failure_kind, "http_transient");
    } finally {
      patchedNeon.sqlOne = origSqlOne;
    }
  });

  it("6. guarantees write-once behavior on uncertain commit and deterministic idempotent rejection via uq_purchase_orders_quote_id", async () => {
    // Direct neon.ts contract: an explicit timeout on a writable CTE surfaces commitOutcomeUncertain=true, definiteFailure=false in 1 attempt
    let writeCalls = 0;
    await assert.rejects(
      () =>
        realNeon.sql(
          "WITH target_rfq AS (SELECT id FROM rfqs FOR UPDATE), closed_rfq AS (UPDATE rfqs SET status='closed' FROM target_rfq WHERE rfqs.id=target_rfq.id RETURNING rfqs.id) SELECT * FROM closed_rfq",
          [],
          {
            readOnly: false,
            retryDelayMs: 0,
            fetchImpl: async () => {
              writeCalls += 1;
              const err = new Error("The operation timed out");
              err.name = "TimeoutError";
              throw err;
            },
          }
        ),
      (err) => {
        assert.ok(err instanceof realNeon.NeonSqlError);
        assert.equal(err.isWriteOperation, true);
        assert.equal(err.failureKind, "timeout");
        assert.equal(err.definiteFailure, false);
        assert.equal(err.commitOutcomeUncertain, true);
        return true;
      }
    );
    assert.equal(writeCalls, 1);

    // If caller verifies and retries an already-committed awardQuote, uq_purchase_orders_quote_id blocks any second PO deterministically
    activeDb = createConcurrentMockDb();
    const approverTok = serverAuth.signToken({ sub: "usr_approver" });
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const qa = (await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: sampleQuoteBody("rfq_1", 38000) })).body.quote_id;

    const first = await callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, { token: approverTok, body: {} });
    const second = await callRoute("POST", `/api/v1/procurement/quotes/${qa}/award`, { token: approverTok, body: {} });
    assert.equal(first.status, 200);
    assert.equal(second.status, 400);
    assert.equal(activeDb.state.purchase_orders.filter((p) => p.quote_id === qa).length, 1);
  });

  it("TASK 28D: detects exact duplicate sequential and concurrent quote submissions as unchanged while allowing revisions", async () => {
    activeDb = createConcurrentMockDb();
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const vbTok = serverAuth.signToken({ sub: "usr_vb" });

    const bodyA = sampleQuoteBody("rfq_1", 38000);
    const firstA = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: bodyA });
    assert.equal(firstA.status, 200, JSON.stringify(firstA.body));
    const invA = activeDb.state.rfq_vendor_invitations.find((i) => i.rfq_id === "rfq_1" && i.vendor_id === "vnd_a");
    const respondedAt = invA.first_responded_at;
    const quotesAfterFirst = activeDb.state.quotes.length;
    const linesAfterFirst = activeDb.state.quote_line_items.length;

    // Sequential identical submission is detected as unchanged without new quote/lines or lifecycle reset
    const dupA = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body: bodyA });
    assert.equal(dupA.status, 200, JSON.stringify(dupA.body));
    assert.equal(dupA.body.submission_outcome, "unchanged");
    assert.equal(dupA.body.unchanged, true);
    assert.equal(dupA.body.quote_id, firstA.body.quote_id);
    assert.equal(activeDb.state.quotes.length, quotesAfterFirst);
    assert.equal(activeDb.state.quote_line_items.length, linesAfterFirst);
    assert.equal(activeDb.state.quotes.find((q) => q.id === firstA.body.quote_id).submission_outcome, "unchanged");
    assert.equal(invA.status, "quoted");
    assert.equal(invA.first_responded_at, respondedAt);

    // Changed payload is accepted as a permitted revision
    const revisedA = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vaTok,
      body: sampleQuoteBody("rfq_1", 37500),
    });
    assert.equal(revisedA.status, 200, JSON.stringify(revisedA.body));
    assert.notEqual(revisedA.body.quote_id, firstA.body.quote_id);
    assert.equal(activeDb.state.quotes.length, quotesAfterFirst + 1);
    assert.equal(activeDb.state.quote_line_items.length, linesAfterFirst + 1);
    assert.equal(
      activeDb.state.rfq_vendor_invitations.find((i) => i.id === invA.id).first_responded_at,
      respondedAt
    );

    // Concurrent identical submissions for the same vendor: one created and one unchanged, never two rows
    const quotesBeforeB = activeDb.state.quotes.length;
    const linesBeforeB = activeDb.state.quote_line_items.length;
    const bodyB = sampleQuoteBody("rfq_1", 39500);
    const [c1, c2] = await Promise.all([
      callRoute("POST", "/api/v1/procurement/quotes", { token: vbTok, body: bodyB }),
      callRoute("POST", "/api/v1/procurement/quotes", { token: vbTok, body: bodyB }),
    ]);
    assert.deepEqual([c1.status, c2.status], [200, 200], JSON.stringify([c1.body, c2.body]));
    const outcomes = [c1.body.submission_outcome, c2.body.submission_outcome].sort();
    assert.deepEqual(outcomes, ["created", "unchanged"]);
    const unchangedB = c1.body.submission_outcome === "unchanged" ? c1 : c2;
    const createdB = c1.body.submission_outcome === "created" ? c1 : c2;
    assert.equal(unchangedB.body.unchanged, true);
    assert.equal(unchangedB.body.quote_id, createdB.body.quote_id);
    assert.equal(activeDb.state.quotes.length, quotesBeforeB + 1);
    assert.equal(activeDb.state.quote_line_items.length, linesBeforeB + 1);
    assert.equal(activeDb.state.quotes.filter((q) => q.rfq_id === "rfq_1" && q.vendor_id === "vnd_b").length, 1);
    const invB = activeDb.state.rfq_vendor_invitations.find((i) => i.rfq_id === "rfq_1" && i.vendor_id === "vnd_b");
    assert.equal(invB.status, "quoted");
    const quoteNumbers = activeDb.state.quotes.map((q) => q.quote_number);
    assert.equal(new Set(quoteNumbers).size, quoteNumbers.length, "quote numbers must stay unique");
  });

  it("TASK 28D: rejects partial, duplicate, unknown, tampered and invalid-value quote lines using authoritative RFQ items", async () => {
    activeDb = createConcurrentMockDb();
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    activeDb.state.requirement_line_items.push({
      id: "rli_1b",
      requirement_id: "req_1",
      material_id: "mat_2",
      material_name: "Fe550 TMT Bar",
      subcategory_name: "Reinforcing steel",
      quantity: 10,
      unit: "Tonnes",
    });
    activeDb.state.rfq_line_items.push({ id: "rfqi_1b", rfq_id: "rfq_1", requirement_line_item_id: "rli_1b" });

    const lineCement = {
      material_name: "OPC 53 Cement",
      requirement_line_item_id: "rli_1",
      quantity: 100,
      unit: "Bags",
      unit_price_paise: 38000,
      tax_rate_bps: 1800,
    };
    const lineSteel = {
      material_name: "Fe550 TMT Bar",
      requirement_line_item_id: "rli_1b",
      quantity: 10,
      unit: "Tonnes",
      unit_price_paise: 50000,
      tax_rate_bps: 1800,
    };
    const baseBody = (lines, extra = {}) => ({
      rfq_id: "rfq_1",
      delivery_paise: 100000,
      items: lines,
      ...extra,
    });
    const beforeQuotes = activeDb.state.quotes.length;
    const beforeLines = activeDb.state.quote_line_items.length;
    const expectReject = async (body, pattern) => {
      const res = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body });
      assert.equal(res.status, 400, `${pattern}: ${JSON.stringify(res.body)}`);
      assert.match(String(res.body.detail || ""), pattern);
      assert.equal(activeDb.state.quotes.length, beforeQuotes);
      assert.equal(activeDb.state.quote_line_items.length, beforeLines);
    };

    await expectReject(baseBody([lineCement]), /Every RFQ line item must be quoted exactly once/i);
    await expectReject(baseBody([lineCement, { ...lineCement }]), /Duplicate quotation line item/i);
    await expectReject(baseBody([{ ...lineCement, requirement_line_item_id: "rli_unknown" }, lineSteel]), /does not belong to this RFQ/i);
    await expectReject(baseBody([{ ...lineCement, quantity: 999 }, lineSteel]), /locked at/i);
    await expectReject(baseBody([{ ...lineCement, unit: "Kg" }, lineSteel]), /locked as/i);
    await expectReject(baseBody([{ ...lineCement, tax_rate_bps: 10001 }, lineSteel]), /Tax rate/i);
    await expectReject(baseBody([{ ...lineCement, tax_rate_bps: -1 }, lineSteel]), /Tax rate/i);
    await expectReject(baseBody([{ ...lineCement, tax_rate_bps: 1800.5 }, lineSteel]), /Tax rate/i);
    await expectReject(baseBody([{ ...lineCement, unit_price_paise: -100 }, lineSteel]), /cannot be negative/i);
    await expectReject(baseBody([{ ...lineCement, unit_price_paise: "Infinity" }, lineSteel]), /finite monetary amount/i);
    await expectReject(baseBody([lineCement, lineSteel], { delivery_paise: -1 }), /cannot be negative/i);
    await expectReject(baseBody([lineCement, lineSteel], { valid_until: "2026-02-31" }), /valid calendar date/i);
    await expectReject(baseBody([lineCement, lineSteel], { valid_until: "20-12-2026" }), /YYYY-MM-DD/i);
    await expectReject(baseBody([lineCement, lineSteel], { valid_until: "2020-01-01" }), /past/i);

    // Browser names are ignored; canonical RFQ item names/quantities/units and server totals are stored
    const spoofedNames = await callRoute("POST", "/api/v1/procurement/quotes", {
      token: vaTok,
      body: baseBody([
        { ...lineCement, material_name: "Tampered Cement Name" },
        { ...lineSteel, material_name: "Tampered Steel Name" },
      ], { valid_until: "2027-01-15", delivery_timeline: "7 days", payment_terms: "50% advance", notes: "keep optional fields" }),
    });
    assert.equal(spoofedNames.status, 200, JSON.stringify(spoofedNames.body));
    const storedQuote = activeDb.state.quotes.find((q) => q.id === spoofedNames.body.quote_id);
    assert.ok(storedQuote);
    assert.equal(storedQuote.subtotal_paise, 4300000);
    assert.equal(storedQuote.tax_paise, 774000);
    assert.equal(storedQuote.delivery_paise, 100000);
    assert.equal(storedQuote.total_paise, 5174000);
    const storedLines = activeDb.state.quote_line_items.filter((li) => li.quote_id === storedQuote.id);
    assert.equal(storedLines.length, 2);
    const byRli = Object.fromEntries(storedLines.map((li) => [li.requirement_line_item_id, li]));
    assert.equal(byRli.rli_1.material_name, "OPC 53 Cement");
    assert.equal(byRli.rli_1.quantity, 100);
    assert.equal(byRli.rli_1.unit, "Bags");
    assert.equal(byRli.rli_1b.material_name, "Fe550 TMT Bar");
    assert.equal(byRli.rli_1b.quantity, 10);
    assert.equal(byRli.rli_1b.unit, "Tonnes");
    assert.equal(storedQuote.payment_terms, "50% advance");
    assert.equal(storedQuote.delivery_timeline, "7 days");
    assert.equal(storedQuote.notes, "keep optional fields");
    assert.equal(String(storedQuote.valid_until).slice(0, 10), "2027-01-15");
  });

  it("TASK 28D: failed quote transaction rolls back partial quote, lines, invitation and requirement mutations", async () => {
    activeDb = createConcurrentMockDb();
    const vaTok = serverAuth.signToken({ sub: "usr_va" });
    const state = activeDb.state;
    const inviteA = state.rfq_vendor_invitations.find((i) => i.rfq_id === "rfq_1" && i.vendor_id === "vnd_a");
    const req1 = state.requirements.find((r) => r.id === "req_1");
    const counts = () => ({
      quotes: state.quotes.length,
      lines: state.quote_line_items.length,
      invitations: state.rfq_vendor_invitations.length,
    });
    const before = counts();
    const invBefore = { ...inviteA };
    const reqStatusBefore = req1.status;
    const body = sampleQuoteBody("rfq_1", 38000);

    // Failure injected after quote/line/invitation/requirement writes inside the mock transaction
    state.failQuoteCteAfterInsert = new Error("simulated mid-transaction quote failure");
    const failed = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body });
    assert.equal(failed.status, 500);
    assert.deepEqual(counts(), before);
    const invAfterFail = state.rfq_vendor_invitations.find((i) => i.id === invBefore.id);
    const reqAfterFail = state.requirements.find((r) => r.id === "req_1");
    assert.equal(invAfterFail.status, invBefore.status);
    assert.equal(invAfterFail.first_opened_at ?? null, invBefore.first_opened_at ?? null);
    assert.equal(invAfterFail.first_responded_at ?? null, invBefore.first_responded_at ?? null);
    assert.equal(reqAfterFail.status, reqStatusBefore);

    // Clean retry of the same payload succeeds exactly once with no orphaned rows
    const retried = await callRoute("POST", "/api/v1/procurement/quotes", { token: vaTok, body });
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(state.quotes.length, before.quotes + 1);
    assert.equal(state.quote_line_items.length, before.lines + 1);
    assert.equal(state.rfq_vendor_invitations.find((i) => i.id === invBefore.id).status, "quoted");
    assert.equal(state.requirements.find((r) => r.id === "req_1").status, "quoted");
    assert.equal(state.quote_line_items.filter((li) => li.quote_id === retried.body.quote_id).length, 1);
  });
});
