const { test, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Module = require("node:module");
const ts = require("typescript");
const WEB = path.resolve(__dirname, "..");
const env = process.env;
env.JWT_SECRET_KEY = "disposable_admin_security_test_secret_only";
const fixtures = { id: "usr_test_admin", org_id: "org_test_admin" };
let state, auth;
const current = "CurrentPassword123!";
const replacement = "ReplacementPassword456!";

function loadTS(relative, source) {
  const file = path.join(WEB, relative);
  const code = ts.transpileModule(source ?? fs.readFileSync(file, "utf8"), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(code, file);
  return mod.exports;
}

const original = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "@/lib/neon") return {
    dbConfigured: () => true,
    sqlOne: async (query, args) => {
      if (query.startsWith("select u.id")) {
        assert.match(query, /o\.org_type = 'admin'/);
        return state.active && state.adminOrg && state.role === "admin" &&
          args[0] === fixtures.id && args[1] === fixtures.org_id && args[2] === state.tv
          ? { ...fixtures, hashed_password: state.hash, token_version: state.tv } : null;
      }
      assert.match(query, /coalesce\(u\.token_version, 0\) = \$3 and u\.hashed_password = \$4/);
      assert.match(query, /insert into audit_logs/);
      assert.match(query, /select updated.id from updated cross join logged/);
      if (state.concurrentChange) state.tv++;
      if (args[2] !== state.tv || args[3] !== state.hash || !state.active || !state.adminOrg || state.role !== "admin") return null;
      state.hash = args[5] ?? state.hash;
      state.tv++;
      state.events.push(args[6]);
      return { id: args[0] };
    },
  };
  if (request === "next/server") return {
    NextRequest: Request,
    NextResponse: { json: (body, init) => new Response(JSON.stringify(body), init) },
  };
  if (request === "@/lib/server-auth") return auth;
  return original(request, parent, isMain);
};
auth = loadTS("src/lib/server-auth.ts");
const route = loadTS("src/app/api/v1/admin/security/route.ts");

function reset() {
  state = { active: true, adminOrg: true, role: "admin", tv: 0, hash: auth.hashPassword(current), events: [] };
}
function token(overrides = {}) {
  return auth.signToken({ sub: fixtures.id, org_id: fixtures.org_id, role: "admin", tv: 0, ...overrides });
}
async function call(body, signed = token()) {
  const res = await route.POST(new Request("http://127.0.0.1/api/v1/admin/security", {
    method: "POST", headers: signed ? { authorization: "Bearer " + signed } : {}, body: JSON.stringify(body),
  }));
  return res.status;
}
beforeEach(reset);
test("admin security denies missing/non-admin/foreign or stale session", async () => {
  const body = { action: "revoke_sessions", current_password: current };
  assert.equal(await call(body, ""), 401);
  assert.equal(await call(body, token({ role: "buyer" })), 403);
  assert.equal(await call(body, token({ org_id: "different" })), 401);
  assert.equal(await call(body, token({ tv: 1 })), 401);
  state.adminOrg = false;
  assert.equal(await call(body), 401);
  assert.deepEqual(state.events, []);
});
test("wrong password and weak replacement never mutate", async () => {
  assert.equal(await call({ action: "change_password", current_password: "wrong", new_password: replacement }), 400);
  assert.equal(await call({ action: "change_password", current_password: current, new_password: "admin" }), 400);
  assert.equal(state.tv, 0);
  assert.deepEqual(state.events, []);
});
test("password change hashes new password, invalidates old token and records audit", async () => {
  assert.equal(await call({ action: "change_password", current_password: current, new_password: replacement }), 200);
  assert.ok(auth.verifyPassword(replacement, state.hash));
  assert.equal(auth.verifyPassword(current, state.hash), false);
  assert.equal(state.tv, 1);
  assert.deepEqual(state.events, ["ADMIN_PASSWORD_CHANGED"]);
  assert.equal(await call({ action: "revoke_sessions", current_password: replacement }), 401);
});
test("revoke sessions leaves password intact and logs action", async () => {
  const oldHash = state.hash;
  assert.equal(await call({ action: "revoke_sessions", current_password: current }), 200);
  assert.equal(state.hash, oldHash);
  assert.equal(state.tv, 1);
  assert.deepEqual(state.events, ["ADMIN_SESSIONS_REVOKED"]);
  assert.equal(await call({ action: "revoke_sessions", current_password: current }), 401);
});
test("race with another security mutation cannot overwrite password", async () => {
  const oldHash = state.hash;
  state.concurrentChange = true;
  assert.equal(await call({ action: "change_password", current_password: current, new_password: replacement }), 401);
  assert.equal(state.hash, oldHash);
  assert.deepEqual(state.events, []);
});
