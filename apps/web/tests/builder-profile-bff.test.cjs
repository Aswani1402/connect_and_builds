const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const ts = require("typescript");
const Module = require("module");

process.env.JWT_SECRET_KEY = "builder_profile_bff_test_secret_min_32_chars";
process.env.SECRET_KEY = process.env.JWT_SECRET_KEY;
process.env.RFQ_INVITE_SECRET = "builder_profile_bff_invite_secret_32ch";

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-builder-profile-bff-"));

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
  },
  {
    id: "usr_builder_missing",
    org_id: "org_builder_missing",
    email: "missing@builder.in",
    full_name: "Missing Profile Builder",
    role: "buyer",
    is_active: true,
    org_is_active: true,
    token_version: 0,
    org_type: "builder",
    org_name: "Missing Profile Org",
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
  },
  {
    id: "usr_admin",
    org_id: "org_admin",
    email: "admin@platform.in",
    full_name: "Platform Admin",
    role: "admin",
    is_active: true,
    org_is_active: true,
    token_version: 0,
    org_type: "admin",
    org_name: "Platform Admin Org",
  },
];

function profileA() {
  return {
    id: "bbp_a",
    org_id: "org_builder_a",
    legal_name: "A Legal",
    contact_person: "A Person",
    business_phone: "9876543210",
    business_email: "a@example.com",
    whatsapp_number: null,
    whatsapp_opt_in: false,
    address: "1 Builder Street",
    town: "Nagercoil",
    district: "Kanyakumari",
    state: "Tamil Nadu",
    pincode: "629001",
    gstin: null,
    created_at: "2026-12-19T00:00:00.000Z",
    updated_at: "2026-12-19T00:00:00.000Z",
  };
}

function profileB() {
  return {
    id: "bbp_b",
    org_id: "org_builder_b",
    legal_name: "B Legal",
    contact_person: "B Person",
    business_phone: "9876543211",
    business_email: "b@example.com",
    whatsapp_number: null,
    whatsapp_opt_in: false,
    address: "2 Supplier Street",
    town: "Coimbatore",
    district: "Coimbatore",
    state: "Tamil Nadu",
    pincode: "641001",
    gstin: null,
    created_at: "2026-12-19T00:00:00.000Z",
    updated_at: "2026-12-19T00:00:00.000Z",
  };
}

let profiles = [profileA(), profileB()];

function resetProfiles() {
  profiles.splice(0, profiles.length, profileA(), profileB());
}

const store = {
  users: USERS,
  get profiles() {
    return profiles;
  },
  reset: resetProfiles,
  async query(queryText, params = []) {
    const q = String(queryText).toLowerCase();

    if (q.includes("from users u join organizations o")) {
      const userId = params[0];
      return USERS.filter((u) => u.id === userId && u.is_active && u.org_is_active);
    }

    if (q.includes("from builder_business_profiles")) {
      const orgId = params[0];
      return profiles.filter((p) => p.org_id === orgId);
    }

    if (q.trimStart().startsWith("update builder_business_profiles")) {
      const setStart = q.indexOf(" set ") + 5;
      const whereStart = q.lastIndexOf(" where ");
      const setClause = q.slice(setStart, whereStart);
      const orgId = params[params.length - 1];
      const profile = profiles.find((p) => p.org_id === orgId);
      if (!profile) return [];

      const assignments = [...setClause.matchAll(/([a-z_][a-z0-9_]*)\s*=\s*\$(\d+)/g)];
      for (const assignment of assignments) {
        const column = assignment[1];
        const paramIndex = Number(assignment[2]) - 1;
        if (column === "updated_at") continue;
        profile[column] = params[paramIndex];
      }
      profile.updated_at = "2026-12-19T01:00:00.000Z";
      return [];
    }

    if (q.includes("insert into builder_business_profiles")) {
      const orgId = params[1];
      if (profiles.some((p) => p.org_id === orgId)) return [];
      const columns = q.match(/builder_business_profiles \(([^)]+)\)/)[1].split(",").map((c) => c.trim());
      const profile = { whatsapp_opt_in: false };
      columns.forEach((column, i) => profile[column] = params[i]);
      profiles.push(profile);
      return [profile];
    }

    throw new Error(`Unexpected SQL in builder profile BFF test: ${String(queryText).slice(0, 200)}`);
  },
};

const realNeon = require(path.join(TMP_DIR, "lib", "neon.js"));
const patchedNeon = {
  ...realNeon,
  dbConfigured: () => true,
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
  return serverAuth.signToken({
    sub: user.id,
    org_id: user.org_id,
    role: user.role,
    tv: 0,
  });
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
const missingBuilder = USERS.find((u) => u.id === "usr_builder_missing");
const vendorUser = USERS.find((u) => u.role === "vendor_admin");
const adminUser = USERS.find((u) => u.role === "admin");

describe("Next BFF builder profile /builders/me", () => {
  beforeEach(() => resetProfiles());

  it("GET returns the authenticated builder organization profile", async () => {
    const res = await callRoute("GET", "/api/v1/builders/me", { token: tokenFor(builderA) });

    assert.equal(res.status, 200);
    assert.equal(res.body.id, "bbp_a");
    assert.equal(res.body.org_id, "org_builder_a");
    assert.equal(res.body.organization.id, "org_builder_a");
    assert.equal(res.body.organization.name, "A Builders");
    assert.equal(res.body.organization.org_type, "builder");
    assert.equal(res.body.whatsapp_opt_in, false);
  });

  it("returns 404 for a missing profile and never creates one from GET or PATCH", async () => {
    const beforeCount = profiles.length;
    const token = tokenFor(missingBuilder);

    const getRes = await callRoute("GET", "/api/v1/builders/me", { token });
    assert.equal(getRes.status, 404);
    assert.match(getRes.body.detail, /not found/i);

    const patchRes = await callRoute("PATCH", "/api/v1/builders/me", {
      token,
      body: { legal_name: "Must not be created" },
    });
    assert.equal(patchRes.status, 404);

    assert.equal(profiles.length, beforeCount);
    assert.equal(profiles.some((p) => p.org_id === "org_builder_missing"), false);
  });

  it("explicit POST creates only the missing caller profile, validates and never overwrites", async () => {
    const token = tokenFor(missingBuilder);
    const invalid = await callRoute("POST", "/api/v1/builders/me", {token, body:{pincode:"bad"}});
    assert.equal(invalid.status, 400);
    assert.equal(profiles.length, 2);
    for(const user of [vendorUser, adminUser]) {
      const denied = await callRoute("POST", "/api/v1/builders/me", {token:tokenFor(user), body:{legal_name:"Forbidden"}});
      assert.equal(denied.status, 403);
    }
    const created = await callRoute("POST", "/api/v1/builders/me", {token,body:{org_id:builderA.org_id,legal_name:"Legacy builder",business_email:"LEGACY@example.com"}});
    assert.equal(created.status, 201);
    assert.equal(created.body.org_id,missingBuilder.org_id);
    assert.equal(created.body.business_email,"legacy@example.com");
    assert.equal(created.body.whatsapp_opt_in,false);
    const duplicate = await callRoute("POST", "/api/v1/builders/me", {token,body:{legal_name:"Must not overwrite"}});
    assert.equal(duplicate.status,409);
    const fresh = await callRoute("GET","/api/v1/builders/me",{token});
    assert.equal(fresh.body.legal_name,"Legacy builder");
    assert.equal(profiles.length,3);
  });

  it("PATCH persists allowed fields, reloads the profile, and ignores client org/profile identifiers", async () => {
    const res = await callRoute("PATCH", "/api/v1/builders/me", {
      token: tokenFor(builderA),
      body: {
        legal_name: "A Updated",
        contact_person: "New Person",
        business_phone: "9999999999",
        business_email: "Updated@Example.COM",
        whatsapp_number: "9888888888",
        whatsapp_opt_in: true,
        address: "New Address",
        town: "New Town",
        district: "New District",
        state: "Tamil Nadu",
        pincode: "629002",
        gstin: "",
        id: "bbp_hack",
        org_id: "org_builder_b",
        role: "admin",
      },
    });

    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal(res.body.id, "bbp_a");
    assert.equal(res.body.org_id, "org_builder_a");
    assert.equal(res.body.legal_name, "A Updated");
    assert.equal(res.body.contact_person, "New Person");
    assert.equal(res.body.business_email, "updated@example.com");
    assert.equal(res.body.whatsapp_number, "9888888888");
    assert.equal(res.body.whatsapp_opt_in, true);
    assert.equal(res.body.pincode, "629002");
    assert.equal(res.body.gstin, null);
    assert.equal(res.body.organization.id, "org_builder_a");

    const reload = await callRoute("GET", "/api/v1/builders/me", { token: tokenFor(builderA) });
    assert.equal(reload.status, 200);
    assert.equal(reload.body.legal_name, "A Updated");
    assert.equal(reload.body.whatsapp_opt_in, true);

    const stored = profiles.find((p) => p.id === "bbp_a");
    assert.equal(stored.org_id, "org_builder_a");
    assert.equal(stored.id, "bbp_a");
    assert.equal(stored.legal_name, "A Updated");
    assert.equal("role" in stored, false);
  });

  it("keeps WhatsApp consent unchanged unless explicitly provided and supports explicit false", async () => {
    const token = tokenFor(builderA);

    const unchanged = await callRoute("PATCH", "/api/v1/builders/me", {
      token,
      body: { legal_name: "No consent field" },
    });
    assert.equal(unchanged.status, 200);
    assert.equal(unchanged.body.whatsapp_opt_in, false);

    const enabled = await callRoute("PATCH", "/api/v1/builders/me", {
      token,
      body: { whatsapp_opt_in: true },
    });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.whatsapp_opt_in, true);

    const disabled = await callRoute("PATCH", "/api/v1/builders/me", {
      token,
      body: { whatsapp_opt_in: false },
    });
    assert.equal(disabled.status, 200);
    assert.equal(disabled.body.whatsapp_opt_in, false);

    assert.equal(profiles.find((p) => p.id === "bbp_a").whatsapp_opt_in, false);
  });

  it("rejects invalid email, PIN and GSTIN without persisting partial updates", async () => {
    const token = tokenFor(builderA);
    const cases = [
      ["business_email", "bad-email", "Invalid business email address."],
      ["pincode", "12345", "PIN code must be 6 digits."],
      ["gstin", "BAD-GSTIN", "Invalid GSTIN format."],
    ];

    for (const [field, value, detail] of cases) {
      const res = await callRoute("PATCH", "/api/v1/builders/me", {
        token,
        body: { [field]: value },
      });
      assert.equal(res.status, 400, `${field} should be rejected`);
      assert.equal(res.body.detail, detail);
    }

    const stored = profiles.find((p) => p.id === "bbp_a");
    assert.equal(stored.business_email, "a@example.com");
    assert.equal(stored.pincode, "629001");
    assert.equal(stored.gstin, null);
  });

  it("rejects vendor and admin profile access", async () => {
    const vendorToken = tokenFor(vendorUser);
    assert.equal((await callRoute("GET", "/api/v1/builders/me", { token: vendorToken })).status, 403);
    assert.equal(
      (await callRoute("PATCH", "/api/v1/builders/me", { token: vendorToken, body: {} })).status,
      403
    );

    const adminToken = tokenFor(adminUser);
    assert.equal((await callRoute("GET", "/api/v1/builders/me", { token: adminToken })).status, 403);
    assert.equal(
      (await callRoute("PATCH", "/api/v1/builders/me", { token: adminToken, body: {} })).status,
      403
    );
  });

  it("isolates builder organizations on GET and PATCH", async () => {
    const tokenB = tokenFor(builderB);

    const getB = await callRoute("GET", "/api/v1/builders/me", { token: tokenB });
    assert.equal(getB.status, 200);
    assert.equal(getB.body.id, "bbp_b");
    assert.equal(getB.body.org_id, "org_builder_b");
    assert.equal(getB.body.organization.id, "org_builder_b");

    const patchB = await callRoute("PATCH", "/api/v1/builders/me", {
      token: tokenB,
      body: {
        legal_name: "B Updated",
        whatsapp_opt_in: true,
        id: "bbp_a",
        org_id: "org_builder_a",
      },
    });
    assert.equal(patchB.status, 200);
    assert.equal(patchB.body.id, "bbp_b");
    assert.equal(patchB.body.org_id, "org_builder_b");
    assert.equal(patchB.body.legal_name, "B Updated");
    assert.equal(patchB.body.whatsapp_opt_in, true);

    const storedA = profiles.find((p) => p.id === "bbp_a");
    const storedB = profiles.find((p) => p.id === "bbp_b");
    assert.equal(storedA.org_id, "org_builder_a");
    assert.equal(storedA.legal_name, "A Legal");
    assert.equal(storedA.whatsapp_opt_in, false);
    assert.equal(storedB.org_id, "org_builder_b");
    assert.equal(storedB.legal_name, "B Updated");
  });
});
