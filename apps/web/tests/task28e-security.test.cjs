const { describe, it, after, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { EventEmitter } = require("node:events");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const ts = require("typescript");

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-web-t28e-"));

const TEST_JWT_SECRET = "isolated_task28e_jwt_secret_key_min_32_chars";
const TEST_INVITE_SECRET = "isolated_task28e_invite_secret_min_32_chars";
process.env.JWT_SECRET_KEY = TEST_JWT_SECRET;
process.env.SECRET_KEY = TEST_JWT_SECRET;
process.env.RFQ_INVITE_SECRET = TEST_INVITE_SECRET;
process.env.NODE_ENV = "test";
delete process.env.ENVIRONMENT;
delete process.env.WHATSAPP_APP_SECRET;
delete process.env.WHATSAPP_VERIFY_TOKEN;
delete process.env.FAST2SMS_API_KEY;
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_URL_UNPOOLED;
delete process.env.POSTGRES_URL_NON_POOLING;
delete process.env.NEON_DATABASE_URL;
delete process.env.NEON_POSTGRES_URL;

function compileFiles() {
  const files = [
    path.join(WEB_ROOT, "src", "lib", "server-auth.ts"),
    path.join(WEB_ROOT, "src", "lib", "ssrf.ts"),
    path.join(WEB_ROOT, "src", "lib", "whatsapp.ts"),
    path.join(WEB_ROOT, "src", "lib", "auth-otp.ts"),
    path.join(WEB_ROOT, "src", "lib", "otp-store.ts"),
    path.join(WEB_ROOT, "src", "lib", "google-oauth-config.ts"),
    path.join(WEB_ROOT, "src", "lib", "google-oauth.ts"),
    path.join(WEB_ROOT, "src", "lib", "vendor-catalog-import.ts"),
    path.join(WEB_ROOT, "src", "lib", "site-url.ts"),
    path.join(WEB_ROOT, "src", "lib", "audit.ts"),
    path.join(WEB_ROOT, "src", "lib", "document-counters.ts"),
    path.join(WEB_ROOT, "src", "lib", "purchase-award.ts"),
    path.join(WEB_ROOT, "src", "lib", "integrations.ts"),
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

let mockDbConfigured = false;
let sqlImpl = async () => [];
let sqlOneImpl = async () => null;
const neonMock = {
  dbConfigured: () => mockDbConfigured,
  newId: (prefix) => `${prefix}_${crypto.randomBytes(8).toString("hex")}`,
  num: (v) => Number(v || 0),
  iso: (v) => (v ? new Date(v).toISOString() : null),
  isUniqueViolation: () => false,
  money: (v) => String(v ?? 0),
  todayCode: () => "20261215",
  yearPrefix: () => "2026",
  sql: (...args) => sqlImpl(...args),
  sqlOne: (...args) => sqlOneImpl(...args),
};

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/neon") return neonMock;
  if (request.startsWith("@/lib/")) {
    const target = path.join(TMP_DIR, "lib", `${request.slice("@/lib/".length)}.js`);
    if (fs.existsSync(target)) return require(target);
  }
  if (request === "next/server") {
    return {
      NextRequest: globalThis.Request,
      NextResponse: class MockNextResponse extends globalThis.Response {
        constructor(body, init = {}) {
          super(body, init);
          this.cookies = { set() {}, get() { return undefined; } };
        }
        static json(data, init = {}) {
          return new MockNextResponse(JSON.stringify(data), {
            status: init.status || 200,
            headers: { "content-type": "application/json", ...(init.headers || {}) },
          });
        }
        static redirect(url, init = {}) {
          return new MockNextResponse(null, {
            status: init.status || 302,
            headers: { location: String(url), ...(init.headers || {}) },
          });
        }
      },
    };
  }
  return origLoad.apply(this, arguments);
};

const serverAuth = require(path.join(TMP_DIR, "lib", "server-auth.js"));
const ssrf = require(path.join(TMP_DIR, "lib", "ssrf.js"));
const wa = require(path.join(TMP_DIR, "lib", "whatsapp.js"));
const authOtp = require(path.join(TMP_DIR, "lib", "auth-otp.js"));
const oauth = require(path.join(TMP_DIR, "lib", "google-oauth.js"));
const importer = require(path.join(TMP_DIR, "lib", "vendor-catalog-import.js"));
const integrations = require(path.join(TMP_DIR, "lib", "integrations.js"));

after(() => fs.rmSync(TMP_DIR, { recursive: true, force: true }));

beforeEach(() => {
  process.env.ENVIRONMENT = "test";
  delete process.env.WHATSAPP_APP_SECRET;
  delete process.env.WHATSAPP_VERIFY_TOKEN;
  delete process.env.FAST2SMS_API_KEY;
  process.env.WHATSAPP_PROVIDER = "mock";
  mockDbConfigured = false;
  sqlImpl = async () => [];
  sqlOneImpl = async () => null;
});

describe("vendor phone verification delivery safety", () => {
  it("rejects hosted-preview mock codes before writing any challenge", async () => {
    const previous = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = "preview";
    let writes = 0;
    sqlImpl = async () => { writes++; return []; };
    try {
      await assert.rejects(wa.issueOtp("+919842100001", { purpose: "vendor_verify:vnd_1" }), /not configured/);
      assert.equal(writes, 0);
    } finally {
      if (previous === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previous;
    }
  });
  it("failed or queued provider challenges cannot be verified even with the exact code", async () => {
    let writes = 0;
    sqlImpl = async () => { writes++; return []; };
    const phone = "+919842100001";
    const row = { id: "wot_1", phone, purpose: "vendor_verify:vnd_1", code_hash: wa.hashOtp(phone, "123456"),
      expires_at: new Date(Date.now() + 60_000).toISOString(), attempts: 0, max_attempts: 5 };
    for (const delivery_status of ["failed", "queued", "invalidated"]) {
      sqlOneImpl = async () => ({ ...row, delivery_status, provider_message_id: null });
      await assert.rejects(wa.verifyOtp(phone, "123456", { purpose: row.purpose }), /not delivered/);
    }
    assert.equal(writes, 0);
    sqlOneImpl = async (query) => String(query).trim().startsWith("select") ?
      { ...row, delivery_status: "sent", provider_message_id: "wamid.real-test" } : { id: row.id };
    const verified = await wa.verifyOtp(phone, "123456", { purpose: row.purpose });
    assert.equal(verified.delivery_status, "verified");
    assert.equal(verified.provider_message_id, "wamid.real-test");
  });
});

describe("Meta authentication COPY_CODE provider", () => {
  async function withMeta(run) {
    const keys = ["WHATSAPP_PROVIDER", "WHATSAPP_ACCESS_TOKEN", "WHATSAPP_PHONE_NUMBER_ID", "WHATSAPP_OTP_TEMPLATE_NAME"];
    const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
    const nativeFetch = globalThis.fetch;
    process.env.WHATSAPP_PROVIDER = "meta";
    process.env.WHATSAPP_ACCESS_TOKEN = "synthetic-provider-credential";
    process.env.WHATSAPP_PHONE_NUMBER_ID = "123456789";
    delete process.env.WHATSAPP_OTP_TEMPLATE_NAME;
    try { await run(); } finally {
      globalThis.fetch = nativeFetch;
      for (const k of keys) {
        if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k];
      }
    }
  }
  const otp = { name: "otp_verification", language: "en", meta_template_name: "legacy_otp" };
  it("uses the approved authentication template, one body code and matching URL button code", async () => {
    await withMeta(async () => {
      const bodies = [];
      globalThis.fetch = async (_url, opts) => {
        bodies.push(JSON.parse(opts.body));
        return new Response(JSON.stringify({ messages: [{ id: "wamid.real-test" }] }), { status: 200 });
      };
      const provider = wa.getWhatsAppProvider();
      const result = await provider.sendTemplate("+919842100001", otp, ["123456", "10"]);
      assert.equal(result.status, "sent");
      assert.equal(result.messageId, "wamid.real-test");
      assert.equal(bodies[0].template.name, "connect_and_build_phone_otp");
      assert.deepEqual(bodies[0].template.components, [
        { type: "body", parameters: [{ type: "text", text: "123456" }] },
        { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: "123456" }] },
      ]);
      process.env.WHATSAPP_OTP_TEMPLATE_NAME = "custom_approved_otp";
      await provider.sendTemplate("+919842100001", otp, ["123456", "10"]);
      assert.equal(bodies[1].template.name, "custom_approved_otp");
      await provider.sendTemplate("+919842100001", { name: "vendor_rfq_invite", language: "en", meta_template_name: "approved_rfq" }, ["Builder", "RFQ"]);
      assert.equal(bodies[2].template.name, "approved_rfq");
      assert.equal(bodies[2].template.components.length, 1, "utility template format is unchanged");
      assert.equal((await provider.sendTemplate("+911234", otp, ["123456", "10"])).status, "failed");
      assert.equal((await provider.sendTemplate("+919842100001", otp, ["1234", "10"])).status, "failed");
      assert.equal(bodies.length, 3, "invalid requests never send");
    });
  });
  it("does not return provider bodies or secrets and requires an accepted message ID", async () => {
    await withMeta(async () => {
      const provider = wa.getWhatsAppProvider();
      globalThis.fetch = async () => new Response(JSON.stringify({ error: "synthetic-provider-credential 123456" }), { status: 401 });
      const rejected = await provider.sendTemplate("+919842100001", otp, ["123456", "10"]);
      assert.equal(rejected.status, "failed");
      assert.doesNotMatch(JSON.stringify(rejected), /synthetic-provider-credential|123456/);
      globalThis.fetch = async () => { throw new Error("synthetic-provider-credential"); };
      assert.doesNotMatch(JSON.stringify(await provider.sendTemplate("+919842100001", otp, ["123456", "10"])), /synthetic-provider-credential/);
      globalThis.fetch = async () => new Response("{}", { status: 200 });
      assert.equal((await provider.sendTemplate("+919842100001", otp, ["123456", "10"])).status, "failed");
    });
  });
  it("blocks generic notification sending of authentication codes, and rejects invalid Indian mobile before any DB writes", async () => {
    let writes = 0;
    sqlImpl = async () => { writes++; return []; };
    await assert.rejects(wa.sendTemplateMessage({ templateName: "otp_verification", recipient: "+919842100001", parameters: ["123456"] }), /protected verification/);
    await assert.rejects(wa.issueOtp("+91123"), /valid Indian mobile/);
    assert.equal(writes, 0);
  });
});

function b64url(input) {
  return Buffer.from(typeof input === "string" ? input : JSON.stringify(input)).toString("base64url");
}

function signParts(header, payload, secret, alg = "sha256") {
  const segment = `${b64url(header)}.${b64url(payload)}`;
  const sig = crypto.createHmac(alg, secret).update(segment).digest("base64url");
  return `${segment}.${sig}`;
}

// ---------------------------------------------------------------------------
// 5. JWT and role authorization
// ---------------------------------------------------------------------------

describe("TASK 28E JWT and role authorization", () => {
  it("rejects alg=none, wrong algorithms, missing/expired claims, wrong signatures and malformed tokens", () => {
    const now = Math.floor(Date.now() / 1000);
    const claims = {
      sub: "usr_test",
      role: "buyer",
      org_id: "org_test",
      tv: 0,
      iat: now,
      exp: now + 600,
    };
    const good = signParts({ alg: "HS256", typ: "JWT" }, claims, TEST_JWT_SECRET);
    assert.equal(serverAuth.verifyToken(good).sub, "usr_test");

    const bad = [
      `${b64url({ alg: "none", typ: "JWT" })}.${b64url(claims)}.`,
      signParts({ alg: "HS512", typ: "JWT" }, claims, TEST_JWT_SECRET, "sha512"),
      signParts({ alg: "HS256", typ: "JWT" }, claims, "wrong-secret-value-min-32-characters"),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, exp: undefined }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, iat: undefined }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, exp: now - 1 }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, iat: now + 3600 }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, sub: "" }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, tv: -1 }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, tv: "0" }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, role: 123 }, TEST_JWT_SECRET),
      signParts({ alg: "HS256", typ: "JWT" }, { ...claims, org_id: 123 }, TEST_JWT_SECRET),
      "not.a.jwt",
      `${good}tampered`,
      "x".repeat(9000),
    ];
    for (const token of bad) {
      assert.equal(serverAuth.verifyToken(token), null, token.slice(0, 60));
    }
  });

  it("enforces vendor invite token claims and expiry", () => {
    const now = Math.floor(Date.now() / 1000);
    const token = serverAuth.signVendorInviteToken("rfq_1", "vnd_1", "inv_1", "nonce_1", now + 600);
    assert.equal(serverAuth.verifyVendorInviteToken(token, "rfq_1").vendor_id, "vnd_1");
    assert.equal(serverAuth.verifyVendorInviteToken(token, "rfq_2"), null);
    const expired = serverAuth.signVendorInviteToken("rfq_1", "vnd_1", undefined, undefined, now - 5);
    assert.equal(serverAuth.verifyVendorInviteToken(expired), null);
    const wrongKind = signParts(
      { alg: "HS256", typ: "JWT" },
      { kind: "other", rfq_id: "rfq_1", vendor_id: "vnd_1", exp: now + 600 },
      TEST_INVITE_SECRET
    );
    assert.equal(serverAuth.verifyVendorInviteToken(wrongKind), null);
  });

  it("getAuthUser rejects role/org mismatches, inactive org results, org/role claim mismatches and token version drift", async () => {
    const token = serverAuth.signToken({ sub: "usr_1", role: "buyer", org_id: "org_b", tv: 2 });
    const req = (bearer = token) => ({ headers: new Headers({ authorization: `Bearer ${bearer}` }) });

    const okRow = {
      id: "usr_1",
      email: "b@example.com",
      full_name: "Buyer",
      role: "buyer",
      org_id: "org_b",
      token_version: 2,
      org_type: "builder",
      org_name: "Builder",
    };
    sqlOneImpl = async () => okRow;
    const user = await serverAuth.getAuthUser(req());
    assert.equal(user.id, "usr_1");
    assert.equal(serverAuth.isBuilder(user), true);
    assert.equal(serverAuth.isVendor(user), false);
    assert.equal(serverAuth.isPlatformAdmin(user), false);

    // Role does not match organisation type
    for (const [role, org_type] of [
      ["admin", "builder"],
      ["vendor_admin", "builder"],
      ["buyer", "vendor"],
      ["approver", "admin"],
    ]) {
      sqlOneImpl = async () => ({ ...okRow, role, org_type });
      const token2 = serverAuth.signToken({ sub: "usr_1", role, org_id: "org_b", tv: 2 });
      assert.equal(await serverAuth.getAuthUser(req(token2)), null, `${role}/${org_type}`);
    }

    // Token version mismatch
    sqlOneImpl = async () => ({ ...okRow, token_version: 3 });
    assert.equal(await serverAuth.getAuthUser(req()), null);

    // Org/role claim mismatch
    sqlOneImpl = async () => okRow;
    const wrongOrg = serverAuth.signToken({ sub: "usr_1", role: "buyer", org_id: "other", tv: 2 });
    assert.equal(await serverAuth.getAuthUser(req(wrongOrg)), null);
    const wrongRole = serverAuth.signToken({ sub: "usr_1", role: "approver", org_id: "org_b", tv: 2 });
    assert.equal(await serverAuth.getAuthUser(req(wrongRole)), null);

    // Inactive or missing row rejected
    sqlOneImpl = async () => null;
    assert.equal(await serverAuth.getAuthUser(req()), null);
  });

  it("platform admin, builder and vendor role boundaries are explicit", () => {
    assert.equal(serverAuth.isPlatformAdmin({ role: "admin", org_type: "builder" }), false);
    assert.equal(serverAuth.isPlatformAdmin({ role: "admin", org_type: "admin" }), true);
    assert.equal(serverAuth.isBuilder({ role: "admin", org_type: "builder" }), false);
    assert.equal(serverAuth.isBuilder({ role: "admin", org_type: "admin" }), true);
    assert.equal(serverAuth.isBuilder({ role: "buyer", org_type: "builder" }), true);
    assert.equal(serverAuth.isBuilder({ role: "approver", org_type: "builder" }), true);
    assert.equal(serverAuth.isBuilder({ role: "vendor_admin", org_type: "builder" }), false);
    assert.equal(serverAuth.isVendor({ role: "vendor", org_type: "vendor" }), true);
    assert.equal(serverAuth.isVendor({ role: "vendor_admin", org_type: "vendor" }), true);
    assert.equal(serverAuth.isVendor({ role: "buyer", org_type: "vendor" }), false);
    assert.equal(serverAuth.isVendor({ role: "admin", org_type: "admin" }), false);
  });
});

// ---------------------------------------------------------------------------
// 6. Integration API key authorization and storage (Next)
// ---------------------------------------------------------------------------

describe("TASK 28E integration API key authorization (Next)", () => {
  function makeIntegrationDb() {
    const state = {
      orgs: {
        org_a: { id: "org_a", name: "Builder A", org_type: "builder", is_active: true },
        org_b: { id: "org_b", name: "Builder B", org_type: "builder", is_active: true },
      },
      integrations: {
        int_a: { id: "int_a", org_id: "org_a", provider: "generic", display_name: "A Integration", is_enabled: true, comparison_window_minutes: 30, created_at: new Date("2026-01-01T00:00:00Z") },
      },
      creds: [],
      queries: [],
    };
    sqlImpl = async (query, params = []) => {
      state.queries.push(String(query));
      if (/select \* from integration_credentials where org_id/i.test(query)) {
        return state.creds.filter((c) => c.org_id === params[0]);
      }
      if (/update integration_credentials set last_used_at/i.test(query)) {
        const cred = state.creds.find((c) => c.id === params[0]);
        if (cred) cred.last_used_at = new Date();
        return [];
      }
      return [];
    };
    sqlOneImpl = async (query, params = []) => {
      state.queries.push(String(query));
      if (/select \* from organizations where id = \$1/i.test(query)) return state.orgs[params[0]] || null;
      if (/select \* from integrations where org_id = \$1/i.test(query)) {
        return Object.values(state.integrations).find((i) => i.org_id === params[0]) || null;
      }
      if (/insert into integrations/i.test(query)) {
        const row = { id: params[0], org_id: params[1], provider: "generic", display_name: params[2], is_enabled: true, comparison_window_minutes: params[3], created_at: new Date() };
        state.integrations[row.id] = row;
        return row;
      }
      if (/select \* from integrations where id = \$1/i.test(query)) return state.integrations[params[0]] || null;
      if (/insert into integration_credentials/i.test(query)) {
        if (/with revoked/i.test(query)) {
          const old = state.creds.find((c) => c.id === params[10] && c.org_id === params[1] &&
            c.integration_id === params[2] && c.is_active && !c.revoked_at);
          if (!old) return null;
          Object.assign(old, { is_active: false, revoked_at: new Date(), api_key_encrypted: null });
        }
        const row = {
          id: params[0],
          org_id: params[1],
          integration_id: params[2],
          integration_name: params[3],
          client_id: params[4],
          secret_key: "[bearer_hashed_only]",
          key_prefix: params[5],
          api_key_hash: params[6],
          api_key_encrypted: params[7],
          key_label: params[8],
          created_by: params[9],
          is_active: true,
          revoked_at: null,
          created_at: new Date(),
          last_used_at: null,
        };
        state.creds.push(row);
        return row;
      }
      if (/select \* from integration_credentials where api_key_hash/i.test(query)) {
        return state.creds.find((c) => c.api_key_hash === params[0]) || null;
      }
      if (/select \* from integration_credentials where id = \$1 and org_id = \$2/i.test(query)) {
        return state.creds.find((c) => c.id === params[0] && c.org_id === params[1]) || null;
      }
      if (/update integration_credentials\s+set is_active = false/i.test(query)) {
        const requiresActive = /and is_active = true/i.test(query);
        const cred = state.creds.find((c) => c.id === params[0] && c.org_id === params[1]);
        if (!cred || (requiresActive && !cred.is_active)) return null;
        cred.is_active = false;
        cred.revoked_at = new Date();
        cred.api_key_encrypted = null;
        return cred;
      }
      if (/select count\(\*\)::int as c from quotes/i.test(query)) return { c: 0 };
      return null;
    };
    return state;
  }

  const userA = { id: "usr_a", email: "a@example.com", full_name: "A", role: "buyer", org_id: "org_a", org_type: "builder", org_name: "Builder A" };
  const userB = { id: "usr_b", email: "b@example.com", full_name: "B", role: "buyer", org_id: "org_b", org_type: "builder", org_name: "Builder B" };

  function bearerReq(key) {
    const headers = key ? { authorization: `Bearer ${key}` } : {};
    return new Request("https://example.com/api/v1/integrations/requirements", { method: "POST", headers });
  }

  it("stores only hashed keys, returns raw key once, and keeps secrets out of config responses", async () => {
    const db = makeIntegrationDb();
    const created = await integrations.createIntegrationApiKey(userA, { label: "ERP" });
    assert.equal(created.status, 200);
    const body = await created.json();
    assert.match(body.api_key, /^nb_test_[A-Za-z0-9_-]+$/);
    assert.equal(body.key_prefix, body.api_key.slice(0, 16));
    assert.equal(db.creds.length, 1);
    const cred = db.creds[0];
    assert.equal(cred.secret_key, "[bearer_hashed_only]");
    assert.equal(cred.api_key_encrypted, null);
    assert.equal(cred.api_key_hash, crypto.createHash("sha256").update(body.api_key).digest("hex"));
    assert.equal(JSON.stringify(body).includes(cred.api_key_hash), false);
    assert.equal(JSON.stringify(body).includes(cred.secret_key), false);

    const config = await integrations.getIntegrationConfig(userA);
    assert.equal(config.status, 200);
    const cfg = await config.json();
    assert.equal(cfg.api_keys.length, 1);
    assert.equal(cfg.api_keys[0].api_key, null);
    const serialized = JSON.stringify(cfg);
    assert.equal(serialized.includes(body.api_key), false);
    assert.equal(serialized.includes(cred.api_key_hash), false);
    assert.equal(serialized.includes(cred.secret_key), false);
    assert.equal(serialized.includes("api_key_encrypted"), false);
  });

  it("rejects missing/revoked keys, disabled integrations, inactive/vendor orgs and cross-org bindings without creating requirements", async () => {
    const db = makeIntegrationDb();
    const created = await (await integrations.createIntegrationApiKey(userA, { label: "Security Test Key" })).json();
    const rawKey = created.api_key;

    const missing = await integrations.handleInboundRequirement(bearerReq(null), {});
    assert.equal(missing.status, 401);

    // Valid key passes auth and then fails request validation (no requirement created)
    const valid = await integrations.handleInboundRequirement(bearerReq(rawKey), {});
    assert.equal(valid.status, 422);

    const cred = db.creds[0];
    const intg = db.integrations.int_a;
    const org = db.orgs.org_a;

    cred.is_active = false;
    const revoked = await integrations.handleInboundRequirement(bearerReq(rawKey), {});
    assert.equal(revoked.status, 401);
    cred.is_active = true;

    intg.is_enabled = false;
    const disabled = await integrations.handleInboundRequirement(bearerReq(rawKey), {});
    assert.equal(disabled.status, 403);
    intg.is_enabled = true;

    org.is_active = false;
    const inactive = await integrations.handleInboundRequirement(bearerReq(rawKey), {});
    assert.equal(inactive.status, 403);
    org.is_active = true;

    org.org_type = "vendor";
    const vendor = await integrations.handleInboundRequirement(bearerReq(rawKey), {});
    assert.equal(vendor.status, 403);
    org.org_type = "builder";

    intg.org_id = "org_b";
    const crossOrg = await integrations.handleInboundRequirement(bearerReq(rawKey), {});
    assert.equal(crossOrg.status, 403);
    intg.org_id = "org_a";

    for (const res of [missing, revoked, disabled, inactive, vendor, crossOrg]) {
      const text = await res.text();
      assert.equal(text.includes(rawKey), false);
      assert.equal(text.includes(cred.api_key_hash), false);
      assert.equal(/sql|stack|postgres|exception/i.test(text), false);
    }
    assert.equal(db.queries.some((q) => /insert into requirements/i.test(q)), false);
  });

  it("scopes revoke/rotate to the owning organisation and immediately invalidates old keys", async () => {
    const db = makeIntegrationDb();
    const created = await (await integrations.createIntegrationApiKey(userA, { label: "Security Test Key" })).json();
    const keyId = created.id;
    const oldRaw = created.api_key;

    assert.equal((await integrations.revokeIntegrationApiKey(userB, keyId)).status, 404);
    assert.equal(db.creds[0].is_active, true);

    const rotated = await integrations.regenerateIntegrationApiKey(userB, keyId);
    assert.equal(rotated.status, 404);

    const regen = await integrations.regenerateIntegrationApiKey(userA, keyId);
    assert.equal(regen.status, 200);
    const regenBody = await regen.json();
    assert.equal(regenBody.replaced_key_id, keyId);
    assert.equal(regenBody.replaced_key_revoked, true);
    assert.notEqual(regenBody.api_key, oldRaw);
    assert.equal(JSON.stringify(regenBody).includes(db.creds[0].api_key_hash), false);
    assert.equal(db.creds[0].is_active, false);
    assert.ok(db.creds[0].revoked_at);

    assert.equal((await integrations.handleInboundRequirement(bearerReq(oldRaw), {})).status, 401);
    assert.equal((await integrations.handleInboundRequirement(bearerReq(regenBody.api_key), {})).status, 422);

    const revoked = await integrations.revokeIntegrationApiKey(userA, regenBody.id);
    assert.equal(revoked.status, 200);
    assert.equal((await integrations.handleInboundRequirement(bearerReq(regenBody.api_key), {})).status, 401);
    assert.equal((await integrations.revokeIntegrationApiKey(userB, regenBody.id)).status, 404);
  });
});

// ---------------------------------------------------------------------------
// 1. OAuth state and one-time handoff helpers
// ---------------------------------------------------------------------------

describe("TASK 28E OAuth state and opaque handoff", () => {
  it("sanitizes next paths to safe internal paths only", () => {
    assert.equal(oauth.sanitizeGoogleNextPath("/portal/builder?x=1#top"), "/portal/builder?x=1#top");
    assert.equal(oauth.sanitizeGoogleNextPath("/"), "/");
    for (const bad of [
      "https://evil.com",
      "//evil.com",
      "/\\evil.com",
      "javascript:alert(1)",
      "/ok\r\nSet-Cookie: x=y",
      "\\\\evil.com",
      "",
      null,
    ]) {
      assert.equal(oauth.sanitizeGoogleNextPath(bad), "", String(bad));
    }
  });

  it("validates signed state, cookie binding, tampering and expiry", () => {
    const state = oauth.createGoogleOAuthState("builder", "https://evil.com");
    const verified = oauth.verifyGoogleOAuthState(state, state);
    assert.equal(verified.role, "builder");
    assert.equal(verified.next, "");

    assert.equal(oauth.verifyGoogleOAuthState(state, "different-cookie"), null);
    assert.equal(oauth.verifyGoogleOAuthState(state + "x", state + "x"), null);
    const parts = state.split(".");
    const tamperedPayload = Buffer.from(JSON.stringify({ kind: "google_oauth_state", role: "vendor", nonce: "x", iat: 1, exp: 9999999999 })).toString("base64url");
    assert.equal(oauth.verifyGoogleOAuthState(`${tamperedPayload}.${parts[1]}`, state), null);
    assert.equal(oauth.verifyGoogleOAuthState(null, null), null);

    const expiredState = signParts(
      { alg: "HS256" },
      { kind: "google_oauth_state", role: "builder", next: "/", nonce: "n", iat: Math.floor(Date.now() / 1000) - 1000, exp: Math.floor(Date.now() / 1000) - 10 },
      crypto.createHmac("sha256", TEST_JWT_SECRET).update("nanjilbuilds:google_oauth_state:v2").digest()
    );
    assert.equal(oauth.verifyGoogleOAuthState(expiredState, expiredState), null);
  });

  it("creates opaque encrypted, single-use, expiring auth handoffs", async () => {
    const rows = [];
    sqlImpl = async (query, params) => {
      if (/insert into auth_handoffs/i.test(query)) {
        rows.push({ code_hash: params[1], payload_ciphertext: params[2], expires_at_seconds: Number(params[3]), consumed_at: null });
      }
      return [];
    };
    sqlOneImpl = async (query, params) => {
      if (/update auth_handoffs/i.test(query)) {
        const row = rows.find((r) => r.code_hash === params[0] && !r.consumed_at);
        if (!row) return null;
        if (Date.now() + row.expires_at_seconds * 1000 < Date.now()) return null;
        row.consumed_at = Date.now();
        return { payload_ciphertext: row.payload_ciphertext };
      }
      return null;
    };

    const payload = {
      access_token: "secret-access-token-value",
      email: "oauth-user@example.com",
      full_name: "OAuth User",
      role: "buyer",
      org_id: "org_1",
      exp: Math.floor(Date.now() / 1000) + 120,
    };
    const code = await oauth.createAuthHandoff(payload);
    assert.match(code, /^[A-Za-z0-9_-]{32,200}$/);
    assert.equal(code.includes("secret-access-token-value"), false);
    assert.equal(code.includes("oauth-user@example.com"), false);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].payload_ciphertext.includes("secret-access-token-value"), false);
    assert.equal(rows[0].payload_ciphertext.includes("oauth-user@example.com"), false);
    assert.equal(rows[0].payload_ciphertext.split(".").length, 3);
    assert.equal(rows[0].code_hash, crypto.createHash("sha256").update(code).digest("hex"));

    const first = await oauth.consumeAuthHandoff(code);
    assert.equal(first.email, "oauth-user@example.com");
    assert.equal(first.access_token, "secret-access-token-value");
    const second = await oauth.consumeAuthHandoff(code);
    assert.equal(second, null);
    assert.equal(await oauth.consumeAuthHandoff("short"), null);
    assert.equal(await oauth.consumeAuthHandoff("A".repeat(40)), null);

    // Expired payload inside a valid DB row is still rejected
    const expiredCode = await oauth.createAuthHandoff({ ...payload, exp: Math.floor(Date.now() / 1000) - 10 });
    assert.equal(await oauth.consumeAuthHandoff(expiredCode), null);
  });
});

// ---------------------------------------------------------------------------
// 2. OTP (Next runtime local + production fail closed)
// ---------------------------------------------------------------------------

describe("TASK 28E OTP enforcement in Next runtime", () => {
  it("requires verified OTP and consumes proof once in local development store", async () => {
    const phone = `98426${Math.floor(Math.random() * 90000 + 10000)}`;
    const sent = await authOtp.sendAuthOtp({ phoneRaw: phone, purpose: "registration" });
    assert.equal(sent.success, true);
    assert.match(sent.demo_code, /^\d{6}$/);

    // Immediate resend hits cooldown
    await assert.rejects(
      () => authOtp.sendAuthOtp({ phoneRaw: phone, purpose: "registration" }),
      (err) => err.status === 429 && /wait/i.test(err.message)
    );

    await assert.rejects(
      () => authOtp.verifyAuthOtp({ phoneRaw: phone, code: "000000", purpose: "registration" }),
      (err) => err.status === 400 && err.remainingAttempts === 4
    );
    const verified = await authOtp.verifyAuthOtp({ phoneRaw: phone, code: sent.demo_code, purpose: "registration" });
    assert.equal(verified.verified, true);
    assert.ok(verified.otp_proof);
    await assert.rejects(
      () => authOtp.verifyAuthOtp({ phoneRaw: phone, code: sent.demo_code, purpose: "registration" }),
      (err) => err.status === 400
    );

    const identity = await authOtp.consumeAuthOtpProof(verified.otp_proof, authOtp.normalizeAuthPhone(phone));
    assert.equal(identity.purpose, "registration");
    await assert.rejects(
      () => authOtp.consumeAuthOtpProof(verified.otp_proof, authOtp.normalizeAuthPhone(phone)),
      (err) => /verification is required/i.test(err.message)
    );
  });

  it("rejects invalid phone numbers and tampered/expired/forged proofs", async () => {
    await assert.rejects(
      () => authOtp.sendAuthOtp({ phoneRaw: "abc", purpose: "registration" }),
      (err) => err.status === 400
    );
    assert.equal(authOtp.isValidAuthPhone(authOtp.normalizeAuthPhone("9842212345")), true);
    assert.equal(authOtp.isValidAuthPhone(authOtp.normalizeAuthPhone("12345")), false);

    const phone = "+919842612345";
    const proofKey = crypto.createHmac("sha256", TEST_JWT_SECRET).update("nanjilbuilds:registration_otp_proof:v1").digest();
    const makeProof = (payload) => {
      const body = b64url(payload);
      return `${body}.${crypto.createHmac("sha256", proofKey).update(body).digest("base64url")}`;
    };
    const expired = makeProof({
      kind: "registration_otp_proof",
      otp_id: "aot_1",
      phone,
      purpose: "registration",
      iat: 1,
      exp: 2,
    });
    assert.equal(authOtp.verifyAuthOtpProof(expired, phone), null);
    const valid = makeProof({
      kind: "registration_otp_proof",
      otp_id: "aot_1",
      phone,
      purpose: "registration",
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    assert.equal(authOtp.verifyAuthOtpProof(valid, phone).otp_id, "aot_1");
    assert.equal(authOtp.verifyAuthOtpProof(valid + "x", phone), null);
    const wrongKey = makeProof({ kind: "registration_otp_proof", otp_id: "aot_1", phone, purpose: "registration", exp: Math.floor(Date.now() / 1000) + 300 });
    assert.equal(authOtp.verifyAuthOtpProof(wrongKey, "+919842699999"), null);
    await assert.rejects(
      () => authOtp.consumeAuthOtpProof("bad.proof", phone),
      (err) => /verification is required/i.test(err.message)
    );
  });

  it("fails closed in production without database/SMS configuration and never emits demo_code", async () => {
    process.env.ENVIRONMENT = "production";
    mockDbConfigured = false;
    await assert.rejects(
      () => authOtp.sendAuthOtp({ phoneRaw: "9842212345", purpose: "registration" }),
      (err) => err.status === 503
    );
    await assert.rejects(
      () => authOtp.verifyAuthOtp({ phoneRaw: "9842212345", code: "123456", purpose: "registration" }),
      (err) => err.status === 503
    );

    mockDbConfigured = true;
    sqlImpl = async () => [];
    sqlOneImpl = async (query) => (/insert into auth_otp_events/i.test(String(query)) ? { id: "aoe_reserved" } : null);
    let productionSendError = null;
    try {
      await authOtp.sendAuthOtp({ phoneRaw: "9842212345", purpose: "registration" });
    } catch (err) {
      productionSendError = err;
    }
    assert.equal(productionSendError?.status, 503);
    assert.match(productionSendError.message, /not configured/i);
    assert.equal(productionSendError.demo_code, undefined);
    await assert.rejects(
      () => authOtp.verifyAuthOtp({ phoneRaw: "9842212345", code: "123456", purpose: "registration" }),
      (err) => err.status === 400
    );
  });

  it("local otp-store stores hashed codes only and enforces attempts", () => {
    const store = require(path.join(TMP_DIR, "lib", "otp-store.js"));
    const phone = "+919842699991";
    assert.equal(store.canSendOtp(phone), true);
    store.recordOtpSent(phone, "123456");
    assert.equal(store.canSendOtp(phone), false);
    assert.equal(store.verifyLocalOtp(phone, "000000").ok, false);
    assert.equal(store.verifyLocalOtp(phone, "123456").ok, true);
    assert.equal(store.verifyLocalOtp(phone, "123456").ok, false);
  });
});

// ---------------------------------------------------------------------------
// 3. WhatsApp webhook security (Next)
// ---------------------------------------------------------------------------

describe("TASK 28E WhatsApp webhook security (Next)", () => {
  it("fails closed without secret/header and accepts only valid timing-safe HMAC signatures", () => {
    const raw = JSON.stringify({ entry: [] });
    assert.equal(wa.verifyMetaSignature(raw, "sha256=" + "0".repeat(64)), false);
    process.env.WHATSAPP_APP_SECRET = "isolated_webhook_secret";
    const sig = "sha256=" + crypto.createHmac("sha256", "isolated_webhook_secret").update(raw).digest("hex");
    assert.equal(wa.verifyMetaSignature(raw, sig), true);
    assert.equal(wa.verifyMetaSignature(raw + " ", sig), false);
    assert.equal(wa.verifyMetaSignature(raw, null), false);
    assert.equal(wa.verifyMetaSignature("", sig), false);
    delete process.env.WHATSAPP_APP_SECRET;
    assert.equal(wa.verifyMetaSignature(raw, sig), false);
  });

  it("fails closed on challenge verification and validates timestamps/replay", () => {
    assert.equal(wa.verifyMetaChallenge("subscribe", "tok", "challenge"), null);
    process.env.WHATSAPP_VERIFY_TOKEN = "verify-token";
    assert.equal(wa.verifyMetaChallenge("subscribe", "tok", "challenge"), null);
    assert.equal(wa.verifyMetaChallenge("other", "verify-token", "challenge"), null);
    assert.equal(wa.verifyMetaChallenge("subscribe", "verify-token", "challenge"), "challenge");

    const now = Math.floor(Date.now() / 1000);
    assert.equal(wa.validateMetaWebhookTimestamp({ entry: [{ timestamp: now }] }, now), true);
    assert.equal(wa.validateMetaWebhookTimestamp({ entry: [{ timestamp: now - 301 }] }, now), false);
    assert.equal(wa.validateMetaWebhookTimestamp({ entry: [{ timestamp: now + 301 }] }, now), false);
    assert.equal(wa.validateMetaWebhookTimestamp({ entry: [{ timestamp: "bad" }] }, now), false);
    assert.equal(wa.validateMetaWebhookTimestamp({}, now), false);
    assert.equal(wa.validateMetaWebhookTimestamp({ entry: "not-list" }, now), false);

    assert.equal(wa.checkAndRecordWebhookReplay("key-1", 1_000_000), true);
    assert.equal(wa.checkAndRecordWebhookReplay("key-1", 1_000_000), false);
    assert.equal(wa.checkAndRecordWebhookReplay("key-1", 1_000_000 + 301_000), true);
  });
});

// ---------------------------------------------------------------------------
// 4. SSRF protection (Next)
// ---------------------------------------------------------------------------

describe("TASK 28E SSRF protection (Next)", () => {
  const unsafeUrls = [
    "https://localhost/hook",
    "https://127.0.0.1/hook",
    "https://0.0.0.0/hook",
    "https://10.0.0.5/hook",
    "https://172.16.0.4/hook",
    "https://192.168.0.10/hook",
    "https://169.254.169.254/latest/meta-data",
    "https://100.64.0.1/hook",
    "https://224.0.0.1/hook",
    "https://[::1]/hook",
    "https://[fe80::1]/hook",
    "https://[fc00::1]/hook",
    "https://[::ffff:127.0.0.1]/hook",
    "https://metadata.google.internal/hook",
    "https://user:pass@example.com/hook",
    "ftp://example.com/hook",
    "http://example.com/hook\r\nX: 1",
    "https://" + "a".repeat(2100) + ".com/hook",
  ];

  it("rejects localhost, private, link-local, multicast, reserved, metadata and credential URLs", () => {
    for (const url of unsafeUrls) {
      assert.throws(() => ssrf.validateWebhookUrlSyntax(url), ssrf.OutboundUrlError, url);
      assert.equal(ssrf.isValidWebhookUrl(url), false, url);
    }
    const ok = ssrf.validateWebhookUrlSyntax("https://example.com/webhooks/builder");
    assert.equal(ok.scheme, "https");
    assert.equal(ok.hostname, "example.com");
  });

  it("requires HTTPS in production and validates DNS results", async () => {
    process.env.ENVIRONMENT = "production";
    assert.throws(() => ssrf.validateWebhookUrlSyntax("http://example.com/hook"), ssrf.OutboundUrlError);
    assert.doesNotThrow(() => ssrf.validateWebhookUrlSyntax("https://93.184.216.34/hook"));
    process.env.ENVIRONMENT = "test";

    const dns = require("dns");
    const originalLookup = dns.promises.lookup;
    try {
      dns.promises.lookup = async () => [{ address: "10.0.0.8", family: 4 }];
      await assert.rejects(
        () => ssrf.validateOutboundWebhookUrl("https://hooks.builder.test/events"),
        (err) => err instanceof ssrf.OutboundUrlError && /non-public/.test(err.message)
      );

      dns.promises.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
      const resolved = await ssrf.validateOutboundWebhookUrl("https://hooks.builder.test/events");
      assert.deepEqual(resolved.addresses, ["93.184.216.34"]);

      dns.promises.lookup = async () => { throw new Error("dns failure"); };
      await assert.rejects(
        () => ssrf.validateOutboundWebhookUrl("https://hooks.builder.test/events"),
        (err) => err instanceof ssrf.OutboundUrlError
      );
    } finally {
      dns.promises.lookup = originalLookup;
    }
  });

  it("pins DNS, does not follow redirects, enforces response cap and clamps timeouts", async () => {
    const dns = require("dns");
    const http = require("http");
    const originalLookup = dns.promises.lookup;
    const originalRequest = http.request;
    const captured = [];
    try {
      dns.promises.lookup = async () => [{ address: "93.184.216.34", family: 4 }];
      http.request = (options, cb) => {
        captured.push(options);
        const req = new EventEmitter();
        req.write = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 302;
          res.headers = { location: "http://127.0.0.1/internal", "content-length": "0" };
          res.destroy = () => {};
          cb(res);
          res.emit("end");
        };
        req.destroy = () => {};
        return req;
      };
      const res = await ssrf.postWebhookSafely("http://hooks.builder.test/hook", Buffer.from("{}"), { "Content-Type": "application/json" }, 999999);
      assert.equal(res.status, 302);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].timeout, 15000);
      assert.equal(captured[0].hostname, "hooks.builder.test");
      assert.equal(typeof captured[0].lookup, "function");
      let pinned = null;
      captured[0].lookup("hooks.builder.test", {}, (err, address, family) => { pinned = { address, family }; });
      assert.deepEqual(pinned, { address: "93.184.216.34", family: 4 });
      assert.equal(captured[0].servername, undefined);

      captured.length = 0;
      http.request = (options, cb) => {
        captured.push(options);
        const req = new EventEmitter();
        req.write = () => {};
        req.end = () => {
          const res = new EventEmitter();
          res.statusCode = 200;
          res.headers = { "content-length": "999999" };
          res.destroy = () => {};
          cb(res);
        };
        req.destroy = () => {};
        return req;
      };
      const capped = await ssrf.postWebhookSafely("http://hooks.builder.test/hook", Buffer.from("{}"), {}, 100);
      assert.equal(captured[0].timeout, 500);
      assert.equal(capped.body, "");
    } finally {
      dns.promises.lookup = originalLookup;
      http.request = originalRequest;
    }
    assert.equal(ssrf.webhookReplayKey("sig", "body"), ssrf.webhookReplayKey("sig", Buffer.from("body")));
    assert.notEqual(ssrf.webhookReplayKey("sig1", "body"), ssrf.webhookReplayKey("sig2", "body"));
  });
});

// ---------------------------------------------------------------------------
// 7. Spreadsheet upload safety (Next)
// ---------------------------------------------------------------------------

function buildZip(files, { methodFor } = {}) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  for (const [name, rawContent] of Object.entries(files)) {
    const nameBuf = Buffer.from(name, "utf8");
    const content = Buffer.isBuffer(rawContent) ? rawContent : Buffer.from(rawContent, "utf8");
    const method = methodFor ? methodFor(name) : 8;
    const comp = method === 8 ? zlib.deflateRawSync(content) : content;
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(method, 8);
    local.writeUInt32LE(comp.length, 18);
    local.writeUInt32LE(content.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(method, 10);
    cd.writeUInt32LE(comp.length, 20);
    cd.writeUInt32LE(content.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    locals.push(local, comp);
    centrals.push(cd);
    offset += local.length + comp.length;
  }
  const cdBuf = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(Object.keys(files).length, 8);
  eocd.writeUInt16LE(Object.keys(files).length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cdBuf, eocd]);
}

function sheetXml(inner, extra = "") {
  return `<?xml version="1.0" encoding="UTF-8"?>${extra}<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>${inner}</sheetData></worksheet>`;
}

describe("TASK 28E spreadsheet upload safety (Next)", () => {
  it("enforces CSV row/column/cell limits and keeps valid CSV import working", () => {
    assert.throws(
      () => importer.parseUploadedCatalogFile("rows.csv", Buffer.from("product_name\n" + "A\n".repeat(1002))),
      (err) => err instanceof importer.CatalogImportError && err.statusCode === 422
    );
    assert.throws(
      () => importer.parseUploadedCatalogFile("wide.csv", Buffer.from("product_name," + Array.from({ length: 201 }, (_, i) => `c${i}`).join(",") + "\nX\n")),
      (err) => err instanceof importer.CatalogImportError && err.statusCode === 422
    );
    assert.throws(
      () => importer.parseUploadedCatalogFile("long.csv", Buffer.from("product_name\n" + "A".repeat(10001) + "\n")),
      (err) => err instanceof importer.CatalogImportError && err.statusCode === 422
    );
    assert.throws(
      () => importer.parseUploadedCatalogFile("bin.csv", Buffer.from("product_name\x00\nA\n")),
      /NUL/
    );
    const valid = importer.parseUploadedCatalogFile("ok.csv", Buffer.from("product_name,brand,unit,price\nOPC 53 Cement,UltraTech,Bags,395\n"));
    assert.equal(valid.rows[0].product_name, "OPC 53 Cement");
  });

  it("rejects ZIP bombs/too many entries/encrypted/bad method/DTD/bounds and parses valid XLSX", () => {
    const many = {};
    for (let i = 0; i < 257; i++) many[`xl/worksheets/sheet${i}.xml`] = "<x/>";
    assert.throws(
      () => importer.parseUploadedCatalogFile("many.xlsx", buildZip(many)),
      /too many entries/
    );

    const bombSheet = sheetXml(`<row r="1"><c r="A1" t="inlineStr"><is><t>${"0".repeat(200000)}</t></is></c></row>`);
    assert.throws(
      () => importer.parseUploadedCatalogFile("bomb.xlsx", buildZip({ "xl/worksheets/sheet1.xml": bombSheet })),
      (err) => err instanceof importer.CatalogImportError
    );

    const encrypted = buildZip({ "xl/worksheets/sheet1.xml": sheetXml("") });
    const localIdx = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04]));
    const cdIdx = encrypted.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
    encrypted[localIdx + 6] |= 1;
    encrypted[cdIdx + 8] |= 1;
    assert.throws(() => importer.parseUploadedCatalogFile("enc.xlsx", encrypted), /Encrypted/);

    assert.throws(
      () => importer.parseUploadedCatalogFile("badmethod.xlsx", buildZip({ "xl/worksheets/sheet1.xml": sheetXml("") }, { methodFor: () => 99 })),
      /compression method/
    );

    const dtd = sheetXml("<row r=\"1\"/>", '<!DOCTYPE x [<!ENTITY a "b">]>');
    assert.throws(
      () => importer.parseUploadedCatalogFile("dtd.xlsx", buildZip({ "xl/worksheets/sheet1.xml": dtd })),
      /DTD|entity/
    );
    const dtdSst = '<?xml version="1.0"?><!DOCTYPE sst [<!ENTITY x "y">]><sst/>';
    assert.throws(
      () => importer.parseUploadedCatalogFile("dtdsst.xlsx", buildZip({
        "xl/sharedStrings.xml": dtdSst,
        "xl/worksheets/sheet1.xml": sheetXml(""),
      })),
      /DTD|entity/
    );

    const manyRows = Array.from({ length: 2001 }, (_, i) => `<row r="${i + 1}"><c r="A${i + 1}" t="inlineStr"><is><t>A</t></is></c></row>`).join("");
    assert.throws(
      () => importer.parseUploadedCatalogFile("rows.xlsx", buildZip(
        { "xl/worksheets/sheet1.xml": sheetXml(manyRows) },
        { methodFor: () => 0 }
      )),
      (err) => err instanceof importer.CatalogImportError
    );

    const tooWide = '<row r="1">' + Array.from({ length: 201 }, (_, i) => `<c r="A${i + 1}" t="inlineStr"><is><t>x</t></is></c>`).join("") + "</row>";
    assert.throws(
      () => importer.parseUploadedCatalogFile("wide.xlsx", buildZip({ "xl/worksheets/sheet1.xml": sheetXml(tooWide) })),
      (err) => err instanceof importer.CatalogImportError
    );

    assert.throws(
      () => importer.parseUploadedCatalogFile("corrupt.xlsx", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(100)])),
      (err) => err instanceof importer.CatalogImportError
    );

    const validSheet = sheetXml(
      '<row r="1"><c r="A1" t="inlineStr"><is><t>product_name</t></is></c><c r="B1" t="inlineStr"><is><t>brand</t></is></c></row>' +
      '<row r="2"><c r="A2" t="inlineStr"><is><t>TMT Steel 12mm</t></is></c><c r="B2" t="inlineStr"><is><t>JSW</t></is></c></row>'
    );
    const valid = importer.parseUploadedCatalogFile("steel.xlsx", buildZip({ "xl/worksheets/sheet1.xml": validSheet }));
    assert.equal(valid.rows[0].brand, "JSW");
  });

  it("rejects XML XLS DTD/limits and malformed OLE2; preserves valid XML XLS and PDF imports", () => {
    assert.throws(
      () => importer.parseUploadedCatalogFile("dtd.xls", Buffer.from('<?xml version="1.0"?><!DOCTYPE Workbook [<!ENTITY x "y">]><Workbook/>')),
      /DTD|entity/
    );
    const rows = Array.from({ length: 2001 }, () => "<Row><Cell><Data>A</Data></Cell></Row>").join("");
    assert.throws(
      () => importer.parseUploadedCatalogFile("big.xls", Buffer.from(`<?xml version="1.0"?><Workbook><Worksheet><Table>${rows}</Table></Worksheet></Workbook>`)),
      (err) => err instanceof importer.CatalogImportError && err.statusCode === 422
    );

    const badOle = Buffer.alloc(512);
    Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]).copy(badOle, 0);
    badOle.writeUInt16LE(7, 30);
    assert.throws(
      () => importer.parseUploadedCatalogFile("bad.xls", badOle),
      (err) => err instanceof importer.CatalogImportError && /sector size/i.test(err.message)
    );

    const validXml = Buffer.from(
      '<?xml version="1.0"?><Workbook><Worksheet><Table>' +
      '<Row><Cell><Data>product_name</Data></Cell><Cell><Data>price</Data></Cell></Row>' +
      '<Row><Cell><Data>M-Sand</Data></Cell><Cell><Data>55</Data></Cell></Row>' +
      '</Table></Worksheet></Workbook>'
    );
    assert.equal(importer.parseUploadedCatalogFile("valid.xls", validXml).rows[0].product_name, "M-Sand");

    const manyStreams = Buffer.from("%PDF-1.4\n" + "stream\nBT\n(x) Tj\nET\nendstream\n".repeat(201) + "%%EOF");
    assert.throws(
      () => importer.parseUploadedCatalogFile("streams.pdf", manyStreams),
      /too many content streams/
    );
    const validPdf = Buffer.from("%PDF-1.4\nstream\nBT\n(product_name | brand | price) Tj\n(Sand | Local | 55) Tj\nET\nendstream\n%%EOF");
    assert.equal(importer.parseUploadedCatalogFile("valid.pdf", validPdf).rows[0].brand, "Local");

    const bombCompressed = zlib.deflateSync(Buffer.alloc(21 * 1024 * 1024, 0x41));
    const bombPdf = Buffer.concat([
      Buffer.from("%PDF-1.4\nstream\n"),
      bombCompressed,
      Buffer.from("\nendstream\n%%EOF"),
    ]);
    assert.throws(
      () => importer.parseUploadedCatalogFile("bomb.pdf", bombPdf),
      (err) => err instanceof importer.CatalogImportError && /decompressed size/i.test(err.message)
    );
  });
});
