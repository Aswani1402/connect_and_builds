const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { getPathMatch } = require("next/dist/shared/lib/router/utils/path-match");

const WEB_ROOT = path.resolve(__dirname, "..");
const CONFIG_PATH = path.join(WEB_ROOT, "next.config.js");

const WARNED_NEXT_OWNED_ENDPOINTS = [
  "/api/v1/auth/google/status",
  "/api/v1/notifications/whatsapp/provider-status",
  "/api/v1/vendors/me",
  "/api/v1/vendors/me/quotes",
  "/api/v1/notifications/whatsapp/consent",
  "/api/v1/admin/integrations",
];

function listConcreteV1Routes(dir = path.join(WEB_ROOT, "src", "app", "api", "v1"), segments = []) {
  if (!fs.existsSync(dir)) return [];
  const found = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (entry.name.startsWith("[") && entry.name.endsWith("]")) continue;
      found.push(...listConcreteV1Routes(path.join(dir, entry.name), [...segments, entry.name]));
    } else if (entry.isFile() && entry.name === "route.ts") {
      found.push(`/api/v1/${segments.join("/")}`);
    }
  }
  return found;
}

function loadConfig(target) {
  delete require.cache[require.resolve(CONFIG_PATH)];
  const previous = process.env.LOCAL_API_PROXY_TARGET;
  if (target === undefined) delete process.env.LOCAL_API_PROXY_TARGET;
  else process.env.LOCAL_API_PROXY_TARGET = target;
  try {
    return require(CONFIG_PATH);
  } finally {
    if (previous === undefined) delete process.env.LOCAL_API_PROXY_TARGET;
    else process.env.LOCAL_API_PROXY_TARGET = previous;
    delete require.cache[require.resolve(CONFIG_PATH)];
  }
}

describe("local API proxy route parity", () => {
  it("stays disabled when LOCAL_API_PROXY_TARGET is unset", () => {
    const config = loadConfig(undefined);
    assert.equal(config.rewrites, undefined);
  });

  it("never shadows Next-owned endpoints while proxying non-Next paths", async () => {
    const config = loadConfig("http://127.0.0.1:8001/");
    assert.equal(typeof config.rewrites, "function");
    const rewrites = await config.rewrites();
    assert.equal(rewrites.beforeFiles.length, 1);
    const rule = rewrites.beforeFiles[0];
    assert.equal(rule.destination, "http://127.0.0.1:8001/api/v1/:path");

    const match = getPathMatch(rule.source);
    const concreteRoutes = listConcreteV1Routes();
    assert.ok(concreteRoutes.includes("/api/v1/auth/google/status"));
    assert.ok(concreteRoutes.includes("/api/v1/auth/login"));
    assert.ok(concreteRoutes.includes("/api/v1/catalogue/materials"));

    for (const endpoint of [...WARNED_NEXT_OWNED_ENDPOINTS, ...concreteRoutes]) {
      assert.equal(match(endpoint), false, `${endpoint} must be served by Next, not proxied`);
    }
    assert.equal(match("/api/v1/vendors/me/listings"), false);
    assert.equal(match("/api/v1/notifications/whatsapp/consent/revoke"), false);

    for (const proxied of [
      "/api/v1/rfqs",
      "/api/v1/rfqs/rfq_1",
      "/api/v1/vendors/vnd_1",
      "/api/v1/builders/me",
      "/api/v1/procurement/public-form",
    ]) {
      const result = match(proxied);
      assert.ok(result && result.path, `${proxied} should still proxy to the local API target`);
    }
  });
});
