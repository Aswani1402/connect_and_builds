const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
// The numbering/deadline fixtures intentionally exercise a fixed historical date.
require("node:test").mock.timers.enable({apis:["Date"],now:new Date("2026-12-19T12:00:00Z")});
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const ts = require("typescript");
const Module = require("module");

process.env.JWT_SECRET_KEY = "requirement_contact_persistence_test_secret_32ch";
process.env.SECRET_KEY = process.env.JWT_SECRET_KEY;
process.env.RFQ_INVITE_SECRET = "requirement_contact_persistence_invite_secret";

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-requirement-contact-"));

const compileFiles = [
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
  path.join(WEB_ROOT, "src", "lib", "public-fallback.ts"),
  path.join(WEB_ROOT, "src", "lib", "public-vendor.ts"),
  path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts"),
];

const compilerOptions = {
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

const program = ts.createProgram(compileFiles, compilerOptions, ts.createCompilerHost(compilerOptions));
const emitResult = program.emit();
const diagnostics = ts.getPreEmitDiagnostics(program).concat(emitResult.diagnostics);
if (diagnostics.length > 0) {
  throw new Error(
    ts.formatDiagnosticsWithColorAndContext(diagnostics, {
      getCurrentDirectory: () => WEB_ROOT,
      getCanonicalFileName: (f) => f,
      getNewLine: () => "\n",
    })
  );
}

const USERS = [
  {
    id: "usr_builder_a",
    org_id: "org_builder_a",
    email: "a@builder.in",
    full_name: "A Builder",
    role: "buyer",
    is_active: true,
    org_is_active: true,
    token_version: 0,
    org_type: "builder",
    org_name: "A Builders",
    phone: "9000000001",
  },
  {
    id: "usr_builder_b",
    org_id: "org_builder_b",
    email: "b@builder.in",
    full_name: "B Builder",
    role: "buyer",
    is_active: true,
    org_is_active: true,
    token_version: 0,
    org_type: "builder",
    org_name: "B Builders",
    phone: "9000000002",
  },
  {
    id: "usr_vendor",
    org_id: "org_vendor",
    email: "vendor@supplier.in",
    full_name: "Vendor User",
    role: "vendor_admin",
    is_active: true,
    org_is_active: true,
    token_version: 0,
    org_type: "vendor",
    org_name: "Supplier Org",
    phone: "9000000003",
  },
];

const projects = [
  {
    id: "prj_direct_a",
    org_id: "org_builder_a",
    name: "Direct Requisitions",
    project_code: "PRJ-DIRECT-A",
    site_address: "1 Builder Street",
  },
];

const requirements = [];
const lineItems = [];
const rfqs = [];
const rfqItems = [];
const claims = [];
const queries = [];

function resetStore() {
  requirements.splice(0, requirements.length);
  lineItems.splice(0, lineItems.length);
  rfqs.splice(0, rfqs.length);
  rfqItems.splice(0, rfqItems.length);
  claims.splice(0, claims.length);
  queries.splice(0, queries.length);
}

const store = {
  users: USERS,
  requirements,
  lineItems,
  rfqs,
  reset: resetStore,
  async query(queryText, params = []) {
    const q = String(queryText).toLowerCase();
    queries.push({ text: q, params });

    if (q.includes("from users u join organizations o")) {
      return USERS.filter((u) => u.id === params[0] && u.is_active && u.org_is_active);
    }

    if (q.includes("from projects") && q.includes("project_code like")) {
      return projects.filter((p) => p.org_id === params[0]);
    }

    if (q.includes("from projects where id")) {
      return projects.filter((p) => p.id === params[0]);
    }

    if (q.includes("from organizations where id")) {
      return [{ id: params[0], name: "A Builders" }];
    }

    if (q.includes("insert into requirements")) {
      const row = {
        id: params[0],
        requirement_code: params[1],
        org_id: params[2],
        project_id: params[3],
        title: params[4],
        requirement_type: params[5],
        source: "portal",
        external_id: null,
        status: "rfq_created",
        delivery_address: params[6],
        delivery_date: params[7],
        instructions: params[8],
        contact_name: params[9],
        contact_phone: params[10],
        created_by: params[11],
        created_at: "2026-12-19T00:00:00.000Z",
        updated_at: "2026-12-19T00:00:00.000Z",
      };
      requirements.push(row);
      return [row];
    }

    if (q.includes("insert into requirement_line_items")) {
      for (let offset = 0; offset < params.length; offset += 22) {
        const row = params.slice(offset, offset + 22);
        const item = {
          id: row[0],
          requirement_id: row[1],
          material_id: row[2],
          service_id: row[3],
          service_category_id: row[4],
          requirement_kind: row[5],
          material_name: row[6],
          subcategory_name: row[7],
          quantity: row[8],
          unit: row[9],
          duration_text: row[10],
          capacity_or_workers: row[11],
          target_price_paise: row[12],
          spec_notes: row[13],
        };
        lineItems.push(item);
      }
      return [];
    }

    if (q.includes("from rfqs where requirement_id")) {
      return rfqs.filter((r) => r.requirement_id === params[0]);
    }

    if (q.includes("from rfqs where id = $1")) {
      return rfqs.filter((r) => r.id === params[0]);
    }

    if (q.includes("insert into rfqs")) {
      const rfq = {
        id: params[0],
        org_id: params[1],
        requirement_id: params[2],
        rfq_number: params[3],
        title: params[4],
        status: "open",
        submission_deadline: params[5],
        delivery_address: params[6],
        instructions: params[7],
        eligibility_mode: params[8],
        eligibility_location: params[9],
        created_at: "2026-12-19T00:00:00.000Z",
        updated_at: "2026-12-19T00:00:00.000Z",
      };
      rfqs.push(rfq);
      return [rfq];
    }

    if (q.includes("insert into rfq_line_items")) {
      for (let i = 0; i < params.length; i += 3) rfqItems.push(params.slice(i, i + 3));
      return [];
    }

    if (q.includes("insert into active_rfq_line_item_claims")) {
      for (let i = 0; i < params.length; i += 2) claims.push(params.slice(i, i + 2));
      return [];
    }

    if (q.startsWith("update requirements set status")) {
      return [];
    }

    if (q.includes("from requirements r")) {
      if (q.includes("where r.id = $1")) {
        const id = params[0];
        const orgId = params[1];
        return requirements
          .filter((r) => r.id === id && (!orgId || r.org_id === orgId))
          .map((r) => ({ ...r, project_name: "Direct Project", project_code: "PRJ-DIRECT-A" }));
      }

      const orgId = params[0];
      return requirements
        .filter((r) => r.org_id === orgId)
        .map((r) => ({
          ...r,
          project_name: "Direct Project",
          project_code: "PRJ-DIRECT-A",
          org_name: "A Builders",
          items_count: 1,
          rfq_id: rfqs[0]?.id || null,
          rfq_number: rfqs[0]?.rfq_number || null,
          quotes_count: 0,
        }));
    }

    if (q.includes("from requirements where id = $1")) {
      return requirements.filter((r) => r.id === params[0]);
    }

    if (q.includes("from requirement_line_items")) {
      return lineItems
        .filter((i) => i.requirement_id === params[0])
        .map((i) => ({ ...i, rfq_line_item_id: "rfi_1" }));
    }

    if (q.includes("from quotes") && q.includes("count(*)")) {
      return [{ c: 0 }];
    }

    if (q.includes("rfq_vendor_invitations")) {
      return [];
    }

    if (q.includes("from requirements r")) {
      if (q.includes("where r.id = $1")) {
        const id = params[0];
        const orgId = params[1];
        return requirements
          .filter((r) => r.id === id && (!orgId || r.org_id === orgId))
          .map((r) => ({ ...r, project_name: "Direct Project", project_code: "PRJ-DIRECT-A" }));
      }

      const orgId = params[0];
      return requirements
        .filter((r) => r.org_id === orgId)
        .map((r) => ({ ...r, project_name: "Direct Project", project_code: "PRJ-DIRECT-A", org_name: "A Builders", items_count: 1, rfq_id: rfqs[0]?.id || null, rfq_number: rfqs[0]?.rfq_number || null, quotes_count: 0 }));
    }

    if (q.includes("from requirements where id = $1")) {
      return requirements.filter((r) => r.id === params[0]);
    }

    if (q.includes("insert into audit_logs")) {
      return [];
    }

    return [];
  },
};

const realNeon = require(path.join(TMP_DIR, "lib", "neon.js"));
const patchedNeon = {
  ...realNeon,
  dbConfigured: () => true,
  // The mock store tests payloads; real PostgreSQL transaction tests cover rollback.
  withSqlTransaction: async (work) => work(),
  sql: (queryText, params) => store.query(queryText, params),
  sqlOne: async (queryText, params) => (await store.query(queryText, params))[0] || null,
};

class MockNextResponse extends Response {
  constructor(body, init) {
    super(body, init);
  }

  static json(data, init = {}) {
    const headers = new Headers(init.headers || {});
    if (!headers.has("content-type")) headers.set("content-type", "application/json");
    return new MockNextResponse(JSON.stringify(data), { ...init, headers });
  }
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "@/lib/neon") return patchedNeon;

  if (request === "@/lib/document-counters") {
    return {
      allocateSequential: async () => 1,
      hasDocumentCountersTable: async () => true,
      nextSequential: async () => "RFQ-NGL-2026-0001",
      nextSequential3: async () => "REQ-20261219-001",
      resetDocumentCountersCache: () => {},
    };
  }

  if (request === "@/lib/audit") {
    return { audit: async () => {} };
  }

  if (request.startsWith("@/lib/")) {
    const relativeFile = request.slice("@/".length);
    const compiledFile = path.join(TMP_DIR, `${relativeFile}.js`);
    if (fs.existsSync(compiledFile)) return require(compiledFile);
  }

  if (request === "next/server") {
    return { NextRequest: globalThis.Request, NextResponse: MockNextResponse };
  }

  return originalLoad.apply(this, arguments);
};

const serverAuth = require(path.join(TMP_DIR, "lib", "server-auth.js"));
const routeMod = require(path.join(TMP_DIR, "app", "api", "v1", "[...path]", "route.js"));

function tokenFor(user) {
  return serverAuth.signToken({ sub: user.id, org_id: user.org_id, role: user.role, tv: 0 });
}

async function callRoute(method, urlPath, { token, body } = {}) {
  const headers = new Headers({ "content-type": "application/json" });
  if (token) headers.set("authorization", `Bearer ${token}`);

  const request = new Request(`http://localhost:3000${urlPath}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });

  const segments = urlPath
    .replace(/^\/api\/v1\//, "")
    .split("?")[0]
    .split("/")
    .filter(Boolean);

  const context = { params: Promise.resolve({ path: segments }) };
  const response = await routeMod[method](request, context);
  const text = await response.text();
  let parsedBody;
  try {
    parsedBody = JSON.parse(text);
  } catch {
    parsedBody = text;
  }

  return { status: response.status, body: parsedBody };
}

const builderA = USERS.find((u) => u.id === "usr_builder_a");
const builderB = USERS.find((u) => u.id === "usr_builder_b");
const vendorUser = USERS.find((u) => u.id === "usr_vendor");

function requirementBody(overrides = {}) {
  return {
    title: "Cement Requirement",
    delivery_address: "1 Builder Street",
    delivery_date: new Date(Date.now() + 7 * 86400000).toISOString().slice(0, 10),
    instructions: "Deliver before noon",
    contact_name: "Builder Contact",
    contact_phone: "9876543210",
    eligibility_mode: "invite_only",
    items: [
      {
        material_name: "OPC Cement",
        subcategory_name: "Cement",
        quantity: 10,
        unit: "Bags",
        requirement_kind: "material",
      },
    ],
    ...overrides,
  };
}

describe("Next BFF requirement contact snapshot persistence", () => {
  beforeEach(() => resetStore());

  it("migration 0028 defines the expected nullable contact columns", () => {
    const migrationPath = path.resolve(
      WEB_ROOT,
      "../../packages/db/alembic/versions/0028_requirement_builder_contact.py"
    );
    const migration = fs.readFileSync(migrationPath, "utf8");
    assert.match(migration, /contact_name/);
    assert.match(migration, /contact_phone/);
    assert.match(migration, /sa\.String\(length=255\)/);
    assert.match(migration, /sa\.String\(length=50\)/);
    assert.match(migration, /nullable=True/);
  });

  it("creates a requirement with contact snapshot and preserves line-item/RFQ creation", async () => {
    const res = await callRoute("POST", "/api/v1/procurement/requirements", {
      token: tokenFor(builderA),
      body: requirementBody(),
    });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.ok(res.body.rfq_id);
    assert.equal(requirements.length, 1);
    assert.equal(lineItems.length, 1);
    assert.equal(rfqs.length, 1);

    const requirement = requirements[0];
    assert.equal(requirement.org_id, "org_builder_a");
    assert.equal(requirement.contact_name, "Builder Contact");
    assert.equal(requirement.contact_phone, "9876543210");

    const insert = queries.find((q) => q.text.includes("insert into requirements"));
    assert.ok(insert);
    assert.equal(insert.params[9], "Builder Contact");
    assert.equal(insert.params[10], "9876543210");
    assert.equal(insert.params[2], "org_builder_a");
    assert.equal(insert.params[11], "usr_builder_a");

    assert.ok(queries.some((q) => q.text.includes("insert into requirement_line_items")));
    assert.ok(queries.some((q) => q.text.includes("insert into rfq_line_items")));
    assert.ok(queries.some((q) => q.text.includes("insert into active_rfq_line_item_claims")));
  });

  for (const count of [10, 50]) it(`batches ${count} exact requirement/RFQ items and claims without losing rows`, async () => {
    const items = Array.from({length: count}, (_, i) => ({material_name: `Test item ${i}`, quantity: i + 1, unit: "Nos"}));
    const result = await callRoute("POST", "/api/v1/procurement/requirements", {token: tokenFor(builderA), body: requirementBody({items})});
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(lineItems.length, count);
    assert.equal(new Set(lineItems.map(x => x.id)).size, count);
    assert.deepEqual(lineItems.map(x => x.quantity), items.map(x => x.quantity));
    assert.equal(rfqItems.length, count);
    assert.equal(claims.length, count);
    assert.deepEqual(rfqItems.map(q => q[2]), lineItems.map(x => x.id));
    for (const table of ["requirement_line_items", "rfq_line_items", "active_rfq_line_item_claims"]) {
      assert.equal(queries.filter(q => q.text.includes(`insert into ${table}`)).length, 1);
    }
  });

  it("normalizes blank contact values to NULL", async () => {
    const res = await callRoute("POST", "/api/v1/procurement/requirements", {
      token: tokenFor(builderA),
      body: requirementBody({ contact_name: "   ", contact_phone: "" }),
    });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(requirements.length, 1);
    assert.equal(requirements[0].contact_name, null);
    assert.equal(requirements[0].contact_phone, null);

    const insert = queries.find((q) => q.text.includes("insert into requirements"));
    assert.equal(insert.params[9], null);
    assert.equal(insert.params[10], null);
  });

  it("returns contact snapshot in builder list and detail but rejects vendor detail access", async () => {
    const created = await callRoute("POST", "/api/v1/procurement/requirements", {
      token: tokenFor(builderA),
      body: requirementBody(),
    });
    assert.equal(created.status, 200);
    const requirementId = created.body.requirement_id;

    const list = await callRoute("GET", "/api/v1/procurement/requirements", { token: tokenFor(builderA) });
    assert.equal(list.status, 200);
    const row = list.body.find((r) => r.id === requirementId);
    assert.ok(row);
    assert.equal(row.contact_name, "Builder Contact");
    assert.equal(row.contact_phone, "9876543210");

    const detail = await callRoute("GET", `/api/v1/procurement/requirements/${requirementId}`, {
      token: tokenFor(builderA),
    });
    assert.equal(detail.status, 200);
    assert.equal(detail.body.contact_name, "Builder Contact");
    assert.equal(detail.body.contact_phone, "9876543210");

    const otherBuilder = await callRoute("GET", "/api/v1/procurement/requirements", { token: tokenFor(builderB) });
    assert.equal(otherBuilder.status, 200);
    assert.equal(otherBuilder.body.length, 0);

    const vendorDetail = await callRoute("GET", `/api/v1/procurement/requirements/${requirementId}`, {
      token: tokenFor(vendorUser),
    });
    assert.equal(vendorDetail.status, 403);
  });

  it("does not expose builder contact fields on the public vendor quote form", async () => {
    const created = await callRoute("POST", "/api/v1/procurement/requirements", {
      token: tokenFor(builderA),
      body: requirementBody(),
    });
    assert.equal(created.status, 200);
    const rfqId = created.body.rfq_id;

    const publicForm = await callRoute("GET", `/api/v1/procurement/public-form/${rfqId}`);
    assert.equal(publicForm.status, 200, JSON.stringify(publicForm.body));
    assert.equal("contact_name" in publicForm.body, false);
    assert.equal("contact_phone" in publicForm.body, false);
    assert.equal(JSON.stringify(publicForm.body).includes("Builder Contact"), false);
    assert.equal(JSON.stringify(publicForm.body).includes("9876543210"), false);
  });

  it("rejects invalid contact length and phone digits without inserting", async () => {
    const longName = "x".repeat(256);
    const badName = await callRoute("POST", "/api/v1/procurement/requirements", {
      token: tokenFor(builderA),
      body: requirementBody({ contact_name: longName }),
    });
    assert.equal(badName.status, 400);
    assert.match(badName.body.detail, /too long/i);
    assert.equal(requirements.length, 0);

    const badPhone = await callRoute("POST", "/api/v1/procurement/requirements", {
      token: tokenFor(builderA),
      body: requirementBody({ contact_name: "Valid Name", contact_phone: "123" }),
    });
    assert.equal(badPhone.status, 400);
    assert.match(badPhone.body.detail, /valid builder phone/i);
    assert.equal(requirements.length, 0);
  });
});
