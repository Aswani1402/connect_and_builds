/**
 * Step 3.9 isolated source-contract test: the authorized admin requirement
 * view surfaces the per-requirement builder contact snapshot. The node:test
 * harness has no jsdom/React renderer, so this verifies the runnable wiring
 * (admin-only FastAPI route + admin console fetch/render contract) rather than
 * faking a DOM render. Server authorization/403/401/404 are covered by the
 * FastAPI pytest suite test_admin_requirement_contact_39.py.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const adminPage = fs.readFileSync(
  path.join(WEB_ROOT, "src", "app", "portal", "admin", "page.tsx"),
  "utf8"
);
const adminApi = fs.readFileSync(
  path.join(WEB_ROOT, "..", "..", "apps", "api", "src", "modules", "admin.py"),
  "utf8"
);

describe("admin requirement builder identification (Step 3.9)", () => {
  it("fetches the admin requirements endpoint with the admin token", () => {
    assert.match(adminPage, /\/admin\/requirements/);
    assert.match(adminPage, /setAdminRequirements/);
    assert.match(adminPage, /Authorization/);
  });

  it("renders a labelled Posted By builder-contact section with name and phone", () => {
    assert.match(adminPage, /Posted By/);
    assert.match(adminPage, /Builder Contact/);
    assert.match(adminPage, /contact_name/);
    assert.match(adminPage, /contact_phone/);
    assert.match(adminPage, /tel:/);
    // Missing historical snapshots must show an explicit fallback, not account data.
    assert.match(adminPage, /Not provided/);
  });

  it("renders the requirement id, description and date posted", () => {
    for (const token of ["requirement_code", "created_at", "description"]) {
      assert.ok(adminPage.includes(token), `admin UI missing ${token}`);
    }
  });

  it("FastAPI admin routes are admin-role protected and return snapshot fields only to admins", () => {
    assert.match(adminApi, /@router\.get\("\/requirements"\)/);
    assert.match(adminApi, /@router\.get\("\/requirements\/\{requirement_id\}"\)/);
    // Both routes depend on the platform-admin role guard.
    const listIdx = adminApi.indexOf('@router.get("/requirements")');
    const detailIdx = adminApi.indexOf('@router.get("/requirements/{requirement_id}")');
    assert.ok(listIdx > 0 && detailIdx > listIdx);
    const listBlock = adminApi.slice(listIdx, listIdx + 700);
    const detailBlock = adminApi.slice(detailIdx, detailIdx + 700);
    assert.match(listBlock, /require_roles\("admin"\)/);
    assert.match(detailBlock, /require_roles\("admin"\)/);
    // Explicit allowlist serialization of the snapshot, no credential keys.
    assert.match(adminApi, /"contact_name":\s*r\.contact_name/);
    assert.match(adminApi, /"contact_phone":\s*r\.contact_phone/);
    assert.ok(!/hashed_password|otp_proof|access_token/.test(adminApi.slice(listIdx, detailIdx + 900)));
  });
});
