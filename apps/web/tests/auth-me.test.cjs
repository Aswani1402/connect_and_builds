/**
 * auth-me.test.cjs
 * Route-level tests for GET/POST /api/v1/auth/me.
 *
 * Loads the real Next.js route module with the Neon data layer and
 * next/server response helper stubbed, and exercises:
 *   - valid token           -> 200 with the full profile
 *   - missing token         -> 401
 *   - malformed token       -> 401
 *   - inactive user         -> 404
 *   - stale token_version   -> 401 (logout invalidation)
 *   - logout bumps version  -> subsequent GET is rejected
 */
const { describe, it, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const ts = require("typescript");
const Module = require("module");

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-auth-me-"));

process.env.JWT_SECRET_KEY = "auth_me_test_secret_key_minimum_32_chars!";
process.env.SECRET_KEY = process.env.JWT_SECRET_KEY;
process.env.RFQ_INVITE_SECRET = "auth_me_test_rfq_invite_secret_32ch";

function compile(files) {
  const options = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    esModuleInterop: true,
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
    const msg = ts.formatDiagnosticsWithColorAndContext(diags, {
      getCurrentDirectory: () => WEB_ROOT,
      getCanonicalFileName: (f) => f,
      getNewLine: () => "\n",
    });
    throw new Error(`TypeScript compilation failed:\n${msg}`);
  }
}

compile([
  path.join(WEB_ROOT, "src", "lib", "server-auth.ts"),
  path.join(WEB_ROOT, "src", "app", "api", "v1", "auth", "me", "route.ts"),
]);

const ACTIVE_USER = {
  id: "usr_001",
  email: "active@builder.in",
  full_name: "Active Builder",
  role: "buyer",
  org_id: "org_builder_01",
  is_active: true,
  org_name: "KBuilders",
  org_type: "builder",
};

const state = {
  configured: true,
  user: null,
  tokenVersion: 0,
};

function resetState(overrides = {}) {
  state.configured = true;
  state.user = { ...ACTIVE_USER };
  state.tokenVersion = 0;
  Object.assign(state, overrides);
}

const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  if (request === "next/server") {
    return {
      NextRequest: globalThis.Request,
      NextResponse: {
        json(body, init = {}) {
          return new Response(JSON.stringify(body), {
            status: init.status || 200,
            headers: { "content-type": "application/json" },
          });
        },
      },
    };
  }
  if (request === "@/lib/neon") {
    return {
      dbConfigured: () => state.configured,
      sqlOne: async (query, params) => {
        const q = String(query).toLowerCase();
        if (q.includes("update users set token_version")) {
          if (!state.user || !state.user.is_active || state.user.id !== params[0] ||
              state.tokenVersion !== params[1] || state.user.role !== params[2] || state.user.org_id !== params[3]) return null;
          state.tokenVersion = Number(state.tokenVersion || 0) + 1;
          return { id: params[0], token_version: state.tokenVersion };
        }
        if (q.includes("from users") && q.includes("organizations")) {
          if (!state.user || !state.user.is_active || state.user.id !== params[0]) {
            return null;
          }
          return { ...state.user, token_version: state.tokenVersion };
        }
        return null;
      },
    };
  }
  if (request === "@/lib/server-auth") {
    return require(path.join(TMP_DIR, "lib", "server-auth.js"));
  }
  return originalLoad(request, parent, isMain);
};

const { signToken } = require(path.join(TMP_DIR, "lib", "server-auth.js"));
const route = require(path.join(TMP_DIR, "app", "api", "v1", "auth", "me", "route.js"));

function request(method, token, body) {
  const headers = {};
  if (token) headers.authorization = `Bearer ${token}`;
  return new Request("http://localhost:3000/api/v1/auth/me", {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

async function call(method, token, body) {
  const res = await route[method](request(method, token, body));
  const raw = await res.text();
  let json;
  try {
    json = JSON.parse(raw);
  } catch {
    json = raw;
  }
  return { status: res.status, body: json };
}

describe("GET /api/v1/auth/me", () => {
  beforeEach(() => resetState());

  it("returns 200 with the full profile for a valid active token", async () => {
    const token = signToken({ sub: "usr_001", tv: 0, role: "buyer" });
    const res = await call("GET", token);
    assert.equal(res.status, 200);
    assert.equal(res.body.id, "usr_001");
    assert.equal(res.body.email, "active@builder.in");
    assert.equal(res.body.full_name, "Active Builder");
    assert.equal(res.body.role, "buyer");
    assert.equal(res.body.org_id, "org_builder_01");
    assert.equal(res.body.org_name, "KBuilders");
    assert.equal(res.body.org_type, "builder");
    assert.equal(res.body.token_version, 0);
  });

  it("returns 401 when the Authorization header is missing", async () => {
    const res = await call("GET", "");
    assert.equal(res.status, 401);
    assert.match(res.body.detail, /authentication required/i);
  });

  it("returns 401 when the token is malformed", async () => {
    const res = await call("GET", "not.a.valid.jwt");
    assert.equal(res.status, 401);
    assert.match(res.body.detail, /invalid or expired/i);
  });

  it("returns 401 when signed with the wrong secret", async () => {
    const crypto = require("crypto");
    const now = Math.floor(Date.now() / 1000);
    const header = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const payload = Buffer.from(
      JSON.stringify({ sub: "usr_001", tv: 0, role: "buyer", iat: now, exp: now + 3600 })
    ).toString("base64url");
    const segment = `${header}.${payload}`;
    const signature = crypto
      .createHmac("sha256", "attacker_secret_32_characters_minimum")
      .update(segment)
      .digest("base64url");
    const res = await call("GET", `${segment}.${signature}`);
    assert.equal(res.status, 401);
  });

  it("returns 404 for an inactive (deactivated) user", async () => {
    resetState({ user: { ...ACTIVE_USER, is_active: false } });
    const token = signToken({ sub: "usr_001", tv: 0, role: "buyer" });
    const res = await call("GET", token);
    assert.equal(res.status, 404);
    assert.match(res.body.detail, /deactivated/i);
  });

  it("returns 404 for a token whose user no longer exists", async () => {
    resetState({ user: null });
    const token = signToken({ sub: "usr_ghost", tv: 0, role: "buyer" });
    const res = await call("GET", token);
    assert.equal(res.status, 404);
  });

  it("returns 401 when token_version is stale", async () => {
    state.tokenVersion = 5;
    const token = signToken({ sub: "usr_001", tv: 2, role: "buyer" });
    const res = await call("GET", token);
    assert.equal(res.status, 401);
    assert.match(res.body.detail, /invalidated/i);
  });

  it("returns 503 when the database is not configured", async () => {
    resetState({ configured: false });
    const token = signToken({ sub: "usr_001", tv: 0, role: "buyer" });
    const res = await call("GET", token);
    assert.equal(res.status, 503);
  });
});

describe("POST /api/v1/auth/logout", () => {
  beforeEach(() => resetState());

  it("bumps token_version and rejects the previous token afterwards", async () => {
    const token = signToken({ sub: "usr_001", tv: 0, role: "buyer" });
    const logout = await call("POST", token);
    assert.equal(logout.status, 200);
    assert.equal(state.tokenVersion, 1);

    const after = await call("GET", token);
    assert.equal(after.status, 401);
  });

  it("rejects replayed logout tokens without revoking newly issued sessions", async () => {
    const old = signToken({ sub: "usr_001", tv: 0, role: "buyer" });
    assert.equal((await call("POST", old)).status, 200);
    const fresh = signToken({ sub: "usr_001", tv: 1, role: "buyer" });
    assert.equal((await call("POST", old)).status, 401);
    assert.equal(state.tokenVersion, 1);
    assert.equal((await call("GET", fresh)).status, 200);
  });
  it("requires a token", async () => {
    const res = await call("POST", "");
    assert.equal(res.status, 401);
  });
});
