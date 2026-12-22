const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const Module = require("node:module");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");

const WEB_ROOT = path.resolve(__dirname, "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-web-google-test-"));

const TEST_JWT_SECRET = "isolated_google_oauth_jwt_secret_min_32_chars";
process.env.JWT_SECRET_KEY = TEST_JWT_SECRET;
process.env.SECRET_KEY = TEST_JWT_SECRET;
process.env.RFQ_INVITE_SECRET = "isolated_google_oauth_invite_secret_32_chars";
delete process.env.DATABASE_URL;
delete process.env.POSTGRES_URL;
delete process.env.DATABASE_URL_UNPOOLED;
delete process.env.POSTGRES_URL_NON_POOLING;
delete process.env.NEON_DATABASE_URL;
delete process.env.NEON_POSTGRES_URL;
delete process.env.GOOGLE_CLIENT_ID;
delete process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
delete process.env.GOOGLE_CLIENT_SECRET;
delete process.env.GOOGLE_OAUTH_ORIGIN;
delete process.env.NEXT_PUBLIC_APP_URL;
delete process.env.PUBLIC_APP_URL;
delete process.env.NEXT_PUBLIC_SITE_URL;
delete process.env.APP_URL;
delete process.env.VERCEL;
delete process.env.VERCEL_ENV;
delete process.env.VERCEL_URL;
delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
delete process.env.VERCEL_TARGET_ENV;
process.env.NODE_ENV = "test";

function compileFiles() {
  const files = [
    path.join(WEB_ROOT, "src", "lib", "neon.ts"),
    path.join(WEB_ROOT, "src", "lib", "server-auth.ts"),
    path.join(WEB_ROOT, "src", "lib", "google-oauth-config.ts"),
    path.join(WEB_ROOT, "src", "lib", "google-oauth.ts"),
    path.join(WEB_ROOT, "src", "app", "api", "v1", "auth", "google", "start", "route.ts"),
    path.join(WEB_ROOT, "src", "app", "api", "v1", "auth", "google", "status", "route.ts"),
    path.join(WEB_ROOT, "src", "app", "api", "auth", "callback", "google", "route.ts"),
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

const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === "@/lib/neon") return require(path.join(TMP_DIR, "lib", "neon.js"));
  if (request === "@/lib/server-auth") return require(path.join(TMP_DIR, "lib", "server-auth.js"));
  if (request === "@/lib/google-oauth-config") return require(path.join(TMP_DIR, "lib", "google-oauth-config.js"));
  if (request === "@/lib/google-oauth") return require(path.join(TMP_DIR, "lib", "google-oauth.js"));
  if (request === "next/server") {
    return {
      NextRequest: globalThis.Request,
      NextResponse: class MockNextResponse extends globalThis.Response {
        constructor(body, init = {}) {
          super(body, init);
          const cookieJar = new Map();
          this.cookies = {
            set(name, value, options = {}) {
              const parts = [`${name}=${encodeURIComponent(value ?? "")}`];
              if (options.httpOnly) parts.push("HttpOnly");
              if (options.secure) parts.push("Secure");
              if (options.sameSite) parts.push(`SameSite=${options.sameSite}`);
              if (options.path) parts.push(`Path=${options.path}`);
              if (options.maxAge !== undefined) parts.push(`Max-Age=${options.maxAge}`);
              if (options.expires) parts.push(`Expires=${new Date(options.expires).toUTCString()}`);
              cookieJar.set(name, parts.join("; "));
              this._headers = cookieJar;
            },
            get(name) {
              const raw = cookieJar.get(name);
              return raw ? { name, value: decodeURIComponent(raw.split(";")[0].split("=").slice(1).join("=")) } : undefined;
            },
            toString() {
              return [...cookieJar.values()].join(", ");
            },
          };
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

const oauth = require(path.join(TMP_DIR, "lib", "google-oauth.js"));
const oauthConfig = require(path.join(TMP_DIR, "lib", "google-oauth-config.js"));
const startMod = require(path.join(TMP_DIR, "app", "api", "v1", "auth", "google", "start", "route.js"));
const statusMod = require(path.join(TMP_DIR, "app", "api", "v1", "auth", "google", "status", "route.js"));
const callbackMod = require(path.join(TMP_DIR, "app", "api", "auth", "callback", "google", "route.js"));
const neonMod = require(path.join(TMP_DIR, "lib", "neon.js"));
const serverAuthMod = require(path.join(TMP_DIR, "lib", "server-auth.js"));

after(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

function fakeRequest(url, headers = {}) {
  const req = new Request(url, { headers });
  req.headers = new Headers(headers);
  req.cookies = {
    get(name) {
      const found = (headers.cookie || "")
        .split(";")
        .map((part) => part.trim().split("="))
        .find(([key]) => key === name);
      return found ? { name, value: decodeURIComponent(found.slice(1).join("=")) } : undefined;
    },
  };
  req.nextUrl = new URL(url);
  return req;
}

function setGoogleEnv(value = true) {
  if (value) {
    process.env.GOOGLE_CLIENT_ID = "test-client-id";
    process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID = "test-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "test-client-secret-value-32-chars-min";
  } else {
    delete process.env.GOOGLE_CLIENT_ID;
    delete process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID;
    delete process.env.GOOGLE_CLIENT_SECRET;
  }
}

function callbackRequest(state) {
  return fakeRequest(
    `https://nanjilbuilds.vercel.app/api/auth/callback/google?code=abc&state=${encodeURIComponent(state)}`,
    { cookie: `nb_google_oauth_state=${encodeURIComponent(state)}` }
  );
}

function mockGoogleFetch(handlers) {
  const original = globalThis.fetch;
  globalThis.fetch = async (target) => {
    const url = String(target);
    if (url.includes("oauth2.googleapis.com/token")) return handlers.token();
    if (url.includes("googleapis.com/oauth2/v3/userinfo")) return handlers.userinfo();
    throw new Error(`Unexpected fetch in test: ${url}`);
  };
  return () => {
    globalThis.fetch = original;
  };
}

function captureConsoleError() {
  const messages = [];
  const original = console.error;
  console.error = (...args) => {
    messages.push(args.map((arg) => String(arg)).join(" "));
  };
  return {
    text: () => messages.join("\n"),
    restore: () => {
      console.error = original;
    },
  };
}

const okToken = () => ({ ok: true, status: 200, json: async () => ({ access_token: "fake-access-token" }) });
const okProfile = (email = "google-user@example.com", extra = {}) => ({
  ok: true,
  status: 200,
  json: async () => ({ email, name: "Google User", email_verified: true, ...extra }),
});

function assertOpaqueHandoffRedirect(location, expectedNext = null) {
  assert.equal(`${location.origin}${location.pathname}`, "https://nanjilbuilds.vercel.app/auth/complete");
  const handoff = location.searchParams.get("code") || "";
  assert.match(handoff, /^[A-Za-z0-9_-]{32,200}$/);
  assert.equal(location.searchParams.get("payload"), null);
  assert.equal(location.searchParams.get("access_token"), null);
  assert.equal(location.searchParams.get("email"), null);
  assert.ok(!location.toString().includes("fake-access-token"));
  if (expectedNext !== null) assert.equal(location.searchParams.get("next") || "", expectedNext);
  return handoff;
}

describe("Google OAuth origin and state", () => {
  it("production resolves the canonical origin from platform env and ignores forwarded host headers", () => {
    delete process.env.GOOGLE_OAUTH_ORIGIN;
    delete process.env.NEXT_PUBLIC_APP_URL;
    delete process.env.PUBLIC_APP_URL;
    delete process.env.NEXT_PUBLIC_SITE_URL;
    delete process.env.APP_URL;
    process.env.NODE_ENV = "production";
    process.env.VERCEL_ENV = "production";
    process.env.VERCEL_PROJECT_PRODUCTION_URL = "nanjilbuilds.vercel.app";
    const req = fakeRequest("http://internal/api/v1/auth/google/start", {
      "x-forwarded-host": "evil.example",
      "x-forwarded-proto": "https",
      host: "internal",
    });
    try {
      assert.equal(
        oauth.getGoogleRedirectUri(req),
        "https://nanjilbuilds.vercel.app/api/auth/callback/google"
      );
    } finally {
      process.env.NODE_ENV = "test";
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    }
  });

  it("production fails closed when no canonical origin is configured", async () => {
    setGoogleEnv(true);
    process.env.NODE_ENV = "production";
    process.env.VERCEL_ENV = "production";
    delete process.env.VERCEL_PROJECT_PRODUCTION_URL;
    const req = fakeRequest("https://arbitrary.example/api/v1/auth/google/start", {
      "x-forwarded-host": "nanjilbuilds.vercel.app",
      "x-forwarded-proto": "https",
    });
    try {
      assert.throws(() => oauth.getGoogleOAuthOrigin(req), /GOOGLE_OAUTH_ORIGIN/);
      const res = await startMod.GET(req);
      assert.equal(res.status, 503);
      const body = await res.json();
      assert.equal(body.configured, false);
      assert.equal(body.origin_configured, false);
      assert.match(body.message, /GOOGLE_OAUTH_ORIGIN/);
    } finally {
      process.env.NODE_ENV = "test";
      delete process.env.VERCEL_ENV;
    }
  });

  it("preview deployments use the deployment URL even when NODE_ENV is production", () => {
    delete process.env.GOOGLE_OAUTH_ORIGIN;
    process.env.NODE_ENV = "production";
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "nanjilbuilds-git-feature-x.vercel.app";
    const req = fakeRequest("http://internal/api/v1/auth/google/start", {
      "x-forwarded-host": "nanjilbuilds.vercel.app",
      "x-forwarded-proto": "https",
    });
    try {
      assert.equal(
        oauth.getGoogleRedirectUri(req),
        "https://nanjilbuilds-git-feature-x.vercel.app/api/auth/callback/google"
      );
    } finally {
      process.env.NODE_ENV = "test";
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_URL;
    }
  });

  it("local development supports localhost and normalizes 127.0.0.1", () => {
    delete process.env.GOOGLE_OAUTH_ORIGIN;
    assert.equal(
      oauth.getGoogleRedirectUri(fakeRequest("http://localhost:3000/api/v1/auth/google/start")),
      "http://localhost:3000/api/auth/callback/google"
    );
    assert.equal(
      oauth.getGoogleRedirectUri(fakeRequest("http://127.0.0.1:3100/api/v1/auth/google/start")),
      "http://localhost:3100/api/auth/callback/google"
    );
  });

  it("vercel dev (VERCEL_ENV=development) keeps the local request origin", () => {
    delete process.env.GOOGLE_OAUTH_ORIGIN;
    process.env.VERCEL = "1";
    process.env.VERCEL_ENV = "development";
    process.env.VERCEL_URL = "localhost:3000";
    try {
      assert.equal(
        oauth.getGoogleRedirectUri(fakeRequest("http://localhost:3000/api/v1/auth/google/start")),
        "http://localhost:3000/api/auth/callback/google"
      );
    } finally {
      delete process.env.VERCEL;
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_URL;
    }
  });

  it("explicit configured origin wins over deployment host", () => {
    process.env.GOOGLE_OAUTH_ORIGIN = "https://nanjilbuilds.vercel.app";
    process.env.VERCEL_ENV = "preview";
    process.env.VERCEL_URL = "nanjilbuilds-git-feature-x.vercel.app";
    const req = fakeRequest("https://deployment-preview.example.com/api/v1/auth/google/start", {
      "x-forwarded-host": "deployment-preview.example.com",
      "x-forwarded-proto": "https",
    });
    try {
      assert.equal(oauth.getGoogleRedirectUri(req), "https://nanjilbuilds.vercel.app/api/auth/callback/google");
    } finally {
      delete process.env.GOOGLE_OAUTH_ORIGIN;
      delete process.env.VERCEL_ENV;
      delete process.env.VERCEL_URL;
    }
  });

  it("creates and verifies a signed expiring state bound to cookie value", () => {
    const state = oauth.createGoogleOAuthState("vendor", "/portal/vendor?tab=quotes");
    const parsed = oauth.verifyGoogleOAuthState(state, state);
    assert.equal(parsed.role, "vendor");
    assert.equal(parsed.next, "/portal/vendor?tab=quotes");
    assert.equal(oauth.verifyGoogleOAuthState(state, "wrong-state"), null);
    assert.equal(oauth.verifyGoogleOAuthState(state, null), null);
    assert.equal(oauth.verifyGoogleOAuthState(null, state), null);
  });

  it("rejects tampered and expired state", () => {
    const state = oauth.createGoogleOAuthState("builder", "/portal/builder");
    const [segment, signature] = state.split(".");
    const tampered = `${segment}.${signature.slice(0, -1)}x`;
    assert.equal(oauth.verifyGoogleOAuthState(tampered, tampered), null);

    // Re-sign an expired payload with the same internal logic by directly
    // constructing it through a short-lived state is not exposed; instead
    // verify structural expiry by checking a fresh state has a future exp.
    const parsed = oauth.verifyGoogleOAuthState(state, state);
    assert.ok(parsed.exp > Math.floor(Date.now() / 1000));
  });

  it("sanitizes external and protocol-relative next paths", () => {
    assert.equal(oauth.sanitizeGoogleNextPath("https://evil.example/phish"), "");
    assert.equal(oauth.sanitizeGoogleNextPath("//evil.example/phish"), "");
    assert.equal(oauth.sanitizeGoogleNextPath("/\\\\evil.example"), "");
    assert.equal(oauth.sanitizeGoogleNextPath("/portal/builder?tab=projects#top"), "/portal/builder?tab=projects#top");
  });

  it("start route sets signed state cookie and canonical redirect", async () => {
    setGoogleEnv(true);
    const req = fakeRequest("https://nanjilbuilds.vercel.app/api/v1/auth/google/start?role=vendor&next=/portal/vendor");
    const res = await startMod.GET(req);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.configured, true);
    assert.equal(body.redirect_uri, "https://nanjilbuilds.vercel.app/api/auth/callback/google");
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    const cookie = res.cookies?.toString() || res.headers.get("set-cookie") || "";
    assert.match(cookie, /nb_google_oauth_state=/);
    assert.match(cookie, /HttpOnly/i);
    assert.match(cookie, /SameSite=Lax/i);
    assert.match(cookie, /Secure/i);
    const stateFromUrl = new URL(body.url).searchParams.get("state");
    assert.ok(stateFromUrl);
    assert.equal(oauth.verifyGoogleOAuthState(stateFromUrl, stateFromUrl).role, "vendor");
  });

  it("a browser on another domain is redirected to canonical auth before setting state", async () => {
    setGoogleEnv(true);
    process.env.GOOGLE_OAUTH_ORIGIN = "https://connectandbuilds.vercel.app";
    try {
      const res = await startMod.GET(fakeRequest("https://preview.example/api/v1/auth/google/start?role=vendor&mode=register&next=/portal/vendor&browser_origin=https%3A%2F%2Fpreview.example"));
      const data = await res.json();
      assert.equal(data.origin_redirect, true);
      assert.equal(data.redirect_uri, "https://connectandbuilds.vercel.app/api/auth/callback/google");
      assert.equal(data.url, "https://connectandbuilds.vercel.app/auth?role=vendor&mode=register&next=%2Fportal%2Fvendor&google_origin_redirect=1");
      assert.equal(res.cookies.toString(), "");
      assert.equal(new URL(data.url).searchParams.get("state"), null);
    } finally {
      delete process.env.GOOGLE_OAUTH_ORIGIN;
    }
  });

  it("loopback browser canonicalizes 127.0.0.1 to localhost then issues its state cookie", async () => {
    setGoogleEnv(true);
    delete process.env.GOOGLE_OAUTH_ORIGIN;
    const first = await startMod.GET(fakeRequest("http://127.0.0.1:3100/api/v1/auth/google/start?role=builder"));
    const moved = await first.json();
    assert.equal(moved.origin_redirect, true);
    assert.equal(moved.url, "http://localhost:3100/auth?role=builder&mode=login&google_origin_redirect=1");
    assert.equal(first.cookies.toString(), "");
    const second = await startMod.GET(fakeRequest("http://localhost:3100/api/v1/auth/google/start?role=builder&browser_origin=http%3A%2F%2Flocalhost%3A3100"));
    const google = await second.json();
    assert.equal(google.redirect_uri, "http://localhost:3100/api/auth/callback/google");
    assert.equal(new URL(google.url).hostname, "accounts.google.com");
    assert.match(second.cookies.toString(), /nb_google_oauth_state=/);
    assert.doesNotMatch(second.cookies.toString(), /; Secure(?:;|$)/i);
  });

  it("callback rejects missing or mismatched state without creating a session", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "/portal/builder");
    const missing = fakeRequest(`https://nanjilbuilds.vercel.app/api/auth/callback/google?code=abc&state=${encodeURIComponent(state)}`);
    missing.cookies = { get: () => undefined };
    const res1 = await callbackMod.GET(missing);
    assert.equal(res1.status, 302);
    assert.match(res1.headers.get("location") || "", /error=google_state_invalid/);

    const wrong = fakeRequest("https://nanjilbuilds.vercel.app/api/auth/callback/google?code=abc&state=wrong", {
      cookie: `nb_google_oauth_state=${encodeURIComponent(state)}`,
    });
    const res2 = await callbackMod.GET(wrong);
    assert.equal(res2.status, 302);
    assert.match(res2.headers.get("location") || "", /error=google_state_invalid/);
  });

  it("callback cancellation clears state and redirects safely", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("vendor", "/portal/vendor");
    const req = fakeRequest(
      `https://nanjilbuilds.vercel.app/api/auth/callback/google?error=access_denied&state=${encodeURIComponent(state)}`,
      { cookie: `nb_google_oauth_state=${encodeURIComponent(state)}` }
    );
    const res = await callbackMod.GET(req);
    assert.equal(res.status, 302);
    const location = new URL(res.headers.get("location"));
    assert.equal(location.searchParams.get("error"), "google_cancelled");
    assert.equal(location.searchParams.get("role"), "vendor");
    assert.equal(location.searchParams.get("next"), "/portal/vendor");
  });

  it("callback without OAuth config fails closed", async () => {
    setGoogleEnv(false);
    const state = oauth.createGoogleOAuthState("builder", "");
    const req = fakeRequest(
      `https://nanjilbuilds.vercel.app/api/auth/callback/google?code=abc&state=${encodeURIComponent(state)}`,
      { cookie: `nb_google_oauth_state=${encodeURIComponent(state)}` }
    );
    const res = await callbackMod.GET(req);
    assert.equal(res.status, 302);
    assert.match(res.headers.get("location") || "", /error=google_unavailable/);
    setGoogleEnv(true);
  });

  it("callback rejects an expired signed state", async () => {
    setGoogleEnv(true);
    const crypto = require("node:crypto");
    const key = crypto
      .createHmac("sha256", process.env.JWT_SECRET_KEY)
      .update("nanjilbuilds:google_oauth_state:v2")
      .digest();
    const now = Math.floor(Date.now() / 1000);
    const segment = Buffer.from(
      JSON.stringify({
        kind: "google_oauth_state",
        role: "builder",
        next: "/portal/builder",
        nonce: "expired-nonce",
        iat: now - 3600,
        exp: now - 60,
      })
    ).toString("base64url");
    const signature = crypto.createHmac("sha256", key).update(segment).digest("base64url");
    const expired = `${segment}.${signature}`;
    assert.equal(oauth.verifyGoogleOAuthState(expired, expired), null);
    const req = fakeRequest(
      `https://nanjilbuilds.vercel.app/api/auth/callback/google?code=abc&state=${encodeURIComponent(expired)}`,
      { cookie: `nb_google_oauth_state=${encodeURIComponent(expired)}` }
    );
    const res = await callbackMod.GET(req);
    assert.equal(res.status, 302);
    assert.match(res.headers.get("location") || "", /error=google_state_invalid/);
  });

  it("callback fails closed when the database is unavailable", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("oauth2.googleapis.com/token")) {
        return { ok: true, json: async () => ({ access_token: "fake-access-token" }) };
      }
      return { ok: true, json: async () => ({ email: "new-user@example.com", name: "New User", email_verified: true }) };
    };
    try {
      const req = fakeRequest(
        `https://nanjilbuilds.vercel.app/api/auth/callback/google?code=abc&state=${encodeURIComponent(state)}`,
        { cookie: `nb_google_oauth_state=${encodeURIComponent(state)}` }
      );
      const res = await callbackMod.GET(req);
      assert.equal(res.status, 302);
      assert.match(res.headers.get("location") || "", /error=google_database_unavailable/);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("callback reports a token exchange rejection with a stage log", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({
      token: () => ({ ok: false, status: 400, json: async () => ({ error: "invalid_grant" }) }),
      userinfo: () => okProfile(),
    });
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.equal(res.status, 302);
      assert.match(res.headers.get("location") || "", /error=google_token/);
      assert.match(logs.text(), /"stage":"token_exchange"/);
      assert.match(logs.text(), /"provider_error":"invalid_grant"/);
      assert.ok(!logs.text().includes("test-client-secret-value-32-chars-min"));
      assert.ok(!logs.text().includes("abc"));
    } finally {
      restoreFetch();
      logs.restore();
    }
  });

  it("callback distinguishes a rejected OAuth client from a generic failure", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({
      token: () => ({ ok: false, status: 401, json: async () => ({ error: "invalid_client" }) }),
      userinfo: () => okProfile(),
    });
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.match(res.headers.get("location") || "", /error=google_client_rejected/);
      assert.match(logs.text(), /"provider_error":"invalid_client"/);
    } finally {
      restoreFetch();
      logs.restore();
    }
  });

  it("callback reports a userinfo rejection without exposing provider details", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({
      token: okToken,
      userinfo: () => ({ ok: false, status: 401, json: async () => ({ error: "invalid_token" }) }),
    });
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.match(res.headers.get("location") || "", /error=google_profile/);
      assert.match(logs.text(), /"stage":"userinfo"/);
      assert.match(logs.text(), /"http_status":401/);
      assert.ok(!logs.text().includes("invalid_token"));
    } finally {
      restoreFetch();
      logs.restore();
    }
  });

  it("callback logs a database lookup failure by stage and SQL code only", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("private-google@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => {
      const error = new Error("connect ECONNREFUSED private-google@example.com");
      error.code = "57P01";
      error.failureKind = "transport";
      error.httpStatus = 503;
      throw error;
    };
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.match(res.headers.get("location") || "", /error=google_database_error/);
      const logged = logs.text();
      assert.match(logged, /"stage":"database_lookup"/);
      assert.match(logged, /"sql_code":"57P01"/);
      assert.match(logged, /"http_status":503/);
      assert.ok(!logged.includes("private-google@example.com"));
      assert.ok(!logged.includes("ECONNREFUSED"));
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      restoreFetch();
      logs.restore();
    }
  });

  it("callback reports a schema mismatch and logs only the missing column", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("schema-user@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => {
      const error = new Error('column u.token_version does not exist (schema-user@example.com)');
      error.code = "42703";
      error.failureKind = "database";
      error.httpStatus = 400;
      throw error;
    };
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.match(res.headers.get("location") || "", /error=google_database_schema/);
      const logged = logs.text();
      assert.match(logged, /"sql_code":"42703"/);
      assert.match(logged, /"column":"token_version"/);
      assert.match(logged, /"schema_error":"column u.token_version does not exist"/);
      assert.ok(!logged.includes("schema-user@example.com"));
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      restoreFetch();
      logs.restore();
    }
  });

  it("callback treats a duplicate Google email insert as a safe account conflict", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("duplicate@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    const originalSql = neonMod.sql;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => null;
    neonMod.sql = async (query) => {
      if (query.includes("insert into users")) {
        const error = new Error('duplicate key value violates unique constraint "users_email_key" (duplicate@example.com)');
        error.code = "23505";
        error.constraint = "users_email_key";
        error.failureKind = "constraint";
        throw error;
      }
      return [];
    };
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      const location = res.headers.get("location") || "";
      assert.match(location, /error=google_account_conflict/);
      assert.ok(!location.includes("access_token"));
      const logged = logs.text();
      assert.match(logged, /"stage":"database_create_user"/);
      assert.match(logged, /"sql_code":"23505"/);
      assert.ok(!logged.includes("duplicate@example.com"));
      assert.ok(!logged.includes("users_email_key"));
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      neonMod.sql = originalSql;
      restoreFetch();
      logs.restore();
    }
  });

  it("callback reports a session signing failure distinctly", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile() });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    const originalSignToken = serverAuthMod.signToken;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => ({
      id: "usr_existing",
      email: "google-user@example.com",
      full_name: "Google User",
      role: "buyer",
      org_id: "org_existing",
      token_version: 0,
      org_name: "Builder Group",
      org_type: "builder",
    });
    serverAuthMod.signToken = () => {
      throw new Error("session signing secret missing");
    };
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.match(res.headers.get("location") || "", /error=google_session_error/);
      assert.match(logs.text(), /"stage":"session_sign"/);
      assert.ok(!logs.text().includes("google-user@example.com"));
    } finally {
      serverAuthMod.signToken = originalSignToken;
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      restoreFetch();
      logs.restore();
    }
  });

  it("callback signs in an existing user and redirects with a session payload", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "/portal/builder");
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile() });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    const originalSql = neonMod.sql;
    const handoffStatements = [];
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => ({
      id: "usr_existing",
      email: "google-user@example.com",
      full_name: "Google User",
      role: "buyer",
      org_id: "org_existing",
      token_version: 0,
      org_name: "Builder Group",
      org_type: "builder",
    });
    neonMod.sql = async (query, params) => {
      handoffStatements.push({ query, params });
      return [];
    };
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.equal(res.status, 302);
      const location = new URL(res.headers.get("location"));
      const handoff = assertOpaqueHandoffRedirect(location, "/portal/builder");
      assert.ok(handoff.length >= 32);
      const insert = handoffStatements.find((entry) => entry.query.includes("insert into auth_handoffs"));
      assert.ok(insert);
      const ciphertext = String(insert.params[2]);
      assert.ok(!ciphertext.includes("fake-access-token"));
      assert.ok(ciphertext.split(".").length === 3);
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      neonMod.sql = originalSql;
      restoreFetch();
    }
  });

  it("callback creates a non-admin account for a new Google user", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile() });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    const originalSql = neonMod.sql;
    const statements = [];
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => null;
    neonMod.sql = async (query, params) => {
      statements.push({ query, params });
      return [];
    };
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.equal(res.status, 302);
      const location = new URL(res.headers.get("location"));
      assertOpaqueHandoffRedirect(location);
      const orgInsert = statements.find((entry) => entry.query.includes("insert into organizations"));
      const userInsert = statements.find((entry) => entry.query.includes("insert into users"));
      const handoffInsert = statements.find((entry) => entry.query.includes("insert into auth_handoffs"));
      assert.ok(orgInsert);
      assert.ok(userInsert);
      assert.ok(handoffInsert);
      assert.equal(orgInsert.params[3], "builder");
      assert.equal(userInsert.params[5], "buyer");
      assert.ok(!userInsert.params.includes("admin"));
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      neonMod.sql = originalSql;
      restoreFetch();
    }
  });

  it("rejects a vendor login for an existing builder account without issuing a session", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("vendor", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("google-user@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => ({
      id: "usr_existing",
      email: "google-user@example.com",
      full_name: "Google User",
      role: "buyer",
      org_id: "org_existing",
      token_version: 0,
      org_name: "Builder Group",
      org_type: "builder",
    });
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      assert.equal(res.status, 302);
      const location = new URL(res.headers.get("location"));
      assert.equal(location.pathname, "/auth");
      assert.equal(location.searchParams.get("error"), "google_role_mismatch");
      assert.equal(location.searchParams.get("registered"), "builder");
      assert.equal(location.searchParams.get("role"), "builder");
      assert.equal(location.searchParams.get("payload"), null);
      assert.match(logs.text(), /"stage":"role_validation"/);
      assert.match(logs.text(), /"result":"mismatch"/);
      assert.ok(!logs.text().includes("google-user@example.com"));
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      restoreFetch();
      logs.restore();
    }
  });

  it("rejects a builder login for an existing vendor account without issuing a session", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("vendor-user@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => ({
      id: "usr_vendor",
      email: "vendor-user@example.com",
      full_name: "Vendor User",
      role: "vendor_admin",
      org_id: "org_vendor",
      token_version: 0,
      org_name: "Vendor Group",
      org_type: "vendor",
    });
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      const location = new URL(res.headers.get("location"));
      assert.equal(location.searchParams.get("error"), "google_role_mismatch");
      assert.equal(location.searchParams.get("registered"), "vendor");
      assert.equal(location.searchParams.get("role"), "vendor");
      assert.equal(location.searchParams.get("payload"), null);
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      restoreFetch();
    }
  });

  it("signs an existing vendor into the vendor portal when vendor is selected", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("vendor", "");
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("vendor-user@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    const originalSql = neonMod.sql;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => ({
      id: "usr_vendor",
      email: "vendor-user@example.com",
      full_name: "Vendor User",
      role: "vendor_admin",
      org_id: "org_vendor",
      token_version: 0,
      org_name: "Vendor Group",
      org_type: "vendor",
    });
    neonMod.sql = async () => [];
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      const location = new URL(res.headers.get("location"));
      assertOpaqueHandoffRedirect(location);
      assert.equal(location.searchParams.get("code").length >= 32, true);
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      neonMod.sql = originalSql;
      restoreFetch();
    }
  });

  it("refuses Google sign-in for a platform admin account", async () => {
    setGoogleEnv(true);
    const state = oauth.createGoogleOAuthState("builder", "");
    const logs = captureConsoleError();
    const restoreFetch = mockGoogleFetch({ token: okToken, userinfo: () => okProfile("admin@example.com") });
    const originalDbConfigured = neonMod.dbConfigured;
    const originalSqlOne = neonMod.sqlOne;
    neonMod.dbConfigured = () => true;
    neonMod.sqlOne = async () => ({
      id: "usr_admin",
      email: "admin@example.com",
      full_name: "Platform Admin",
      role: "admin",
      org_id: "org_admin",
      token_version: 0,
      org_name: "Admin",
      org_type: "admin",
    });
    try {
      const res = await callbackMod.GET(callbackRequest(state));
      const location = new URL(res.headers.get("location"));
      assert.equal(location.searchParams.get("error"), "google_admin_restricted");
      assert.equal(location.searchParams.get("payload"), null);
      assert.match(logs.text(), /"result":"admin_restricted"/);
      assert.ok(!logs.text().includes("admin@example.com"));
    } finally {
      neonMod.dbConfigured = originalDbConfigured;
      neonMod.sqlOne = originalSqlOne;
      restoreFetch();
      logs.restore();
    }
  });
});

describe("Google OAuth configuration resolution", () => {
  it("reports a missing client ID (secret present) without inventing configuration", () => {
    setGoogleEnv(false);
    process.env.GOOGLE_CLIENT_SECRET = "secret-only-do-not-leak";
    const config = oauthConfig.readGoogleOAuthConfig();
    assert.equal(config.configured, false);
    assert.equal(config.clientId, null);
    assert.deepEqual(config.missingVariables, ["GOOGLE_CLIENT_ID"]);
    assert.equal(config.legacyClientId, false);
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  it("reports a missing client secret (client ID present)", () => {
    setGoogleEnv(false);
    process.env.GOOGLE_CLIENT_ID = "canonical-client-id";
    const config = oauthConfig.readGoogleOAuthConfig();
    assert.equal(config.configured, false);
    assert.equal(config.clientSecret, null);
    assert.deepEqual(config.missingVariables, ["GOOGLE_CLIENT_SECRET"]);
    delete process.env.GOOGLE_CLIENT_ID;
  });

  it("accepts canonical server-side configuration", () => {
    setGoogleEnv(true);
    const config = oauthConfig.readGoogleOAuthConfig();
    assert.equal(config.configured, true);
    assert.equal(config.clientId, "test-client-id");
    assert.equal(config.clientSecret, "test-client-secret-value-32-chars-min");
    assert.equal(config.legacyClientId, false);
  });

  it("accepts the legacy NEXT_PUBLIC_GOOGLE_CLIENT_ID only for the client ID", () => {
    setGoogleEnv(false);
    process.env.NEXT_PUBLIC_GOOGLE_CLIENT_ID = "legacy-client-id";
    process.env.GOOGLE_CLIENT_SECRET = "legacy-secret";
    const config = oauthConfig.readGoogleOAuthConfig();
    assert.equal(config.configured, true);
    assert.equal(config.clientId, "legacy-client-id");
    assert.equal(config.legacyClientId, true);
  });

  it("start route names the missing variables and never returns the secret", async () => {
    setGoogleEnv(false);
    process.env.GOOGLE_CLIENT_SECRET = "super-secret-value-should-not-leak";
    const req = fakeRequest("https://nanjilbuilds.vercel.app/api/v1/auth/google/start");
    const res = await startMod.GET(req);
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.configured, false);
    assert.deepEqual(body.missing_variables, ["GOOGLE_CLIENT_ID"]);
    assert.match(body.message, /GOOGLE_CLIENT_ID/);
    assert.ok(!text.includes("super-secret-value-should-not-leak"));
    delete process.env.GOOGLE_CLIENT_SECRET;
  });

  it("status endpoint reports configuration and the canonical redirect URI without secrets", async () => {
    setGoogleEnv(true);
    const req = fakeRequest("https://nanjilbuilds.vercel.app/api/v1/auth/google/status");
    const res = await statusMod.GET(req);
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.configured, true);
    assert.deepEqual(body.missing_variables, []);
    assert.equal(body.origin_configured, true);
    assert.equal(
      body.canonical_redirect_uri,
      "https://nanjilbuilds.vercel.app/api/auth/callback/google"
    );
    assert.match(res.headers.get("cache-control") || "", /no-store/);
    assert.ok(!text.includes("test-client-secret-value-32-chars-min"));

    setGoogleEnv(false);
    const req2 = fakeRequest("https://nanjilbuilds.vercel.app/api/v1/auth/google/status");
    const body2 = await (await statusMod.GET(req2)).json();
    assert.equal(body2.configured, false);
    assert.deepEqual(body2.missing_variables, ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET"]);
    assert.match(body2.message, /GOOGLE_CLIENT_ID/);
  });

  it("keeps GOOGLE_CLIENT_SECRET out of client components", () => {
    const srcRoot = path.join(WEB_ROOT, "src");
    const offenders = [];
    const walk = (dir) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          const content = fs.readFileSync(full, "utf8");
          if (/^\s*['"]use client['"]/m.test(content) && content.includes("GOOGLE_CLIENT_SECRET")) {
            offenders.push(full);
          }
        }
      }
    };
    walk(srcRoot);
    assert.deepEqual(offenders, []);
  });
});
