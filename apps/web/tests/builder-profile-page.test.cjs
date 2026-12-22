/**
 * Step 3.5 isolated source-contract test for the Builder Profile page.
 * The repo's node:test harness has no jsdom/React renderer, so this verifies the
 * runnable wiring/contract (route file, authenticated API integration, status
 * handling, required fields, consent, nav entry) rather than faking a DOM render.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const pagePath = path.join(WEB_ROOT, "src", "app", "portal", "builder", "profile", "page.tsx");
const dashboardPath = path.join(WEB_ROOT, "src", "app", "portal", "builder", "page.tsx");

const page = fs.readFileSync(pagePath, "utf8");
const dashboard = fs.readFileSync(dashboardPath, "utf8");

describe("builder profile page (Step 3.5)", () => {
  it("is a client page at /portal/builder/profile", () => {
    assert.ok(fs.existsSync(pagePath));
    assert.match(page, /"use client"/);
  });

  it("loads and saves via the authenticated /builders/me API", () => {
    assert.match(page, /builders\/me/);
    assert.match(page, /API_BASE_URL/);
    assert.match(page, /getStoredToken/);
    assert.match(page, /Authorization/);
    assert.match(page, /Bearer/);
    assert.match(page, /method:\s*creating\s*\?\s*"POST"\s*:\s*"PATCH"/);
    assert.match(page, /request\("\/builders\/me", authToken, \{ method: "GET" \}\)/);
  });

  it("covers all profile sections and persisted fields", () => {
    for (const field of [
      "legal_name", "contact_person", "business_phone", "business_email",
      "whatsapp_number", "whatsapp_opt_in", "address", "town", "district",
      "state", "pincode", "gstin",
    ]) {
      assert.ok(page.includes(field), `missing field ${field}`);
    }
    assert.match(page, /Business Information/);
    assert.match(page, /Business Address/);
    assert.match(page, /Tax Information/);
    assert.match(page, /WhatsApp Preferences/);
  });

  it("validates GSTIN, PIN and email and keeps WhatsApp opt-in explicit/default-off", () => {
    assert.match(page, /GSTIN_RE/);
    assert.match(page, /PIN_RE/);
    assert.match(page, /EMAIL_RE/);
    assert.match(page, /set\("whatsapp_opt_in", e\.target\.checked\)/);
    assert.match(page, /consent to receive WhatsApp/i);
    // No OTP/proof/password collection on the business profile page.
    assert.ok(!page.includes("otp_proof"));
    assert.ok(!page.includes('type="password"'));
  });

  it("handles loading, success, error-preservation, 401/403/404 and missing profile", () => {
    for (const token of ["401", "403", "404", "session-expired", "forbidden", "not-found", "saving", "saved", "saveError"]) {
      assert.ok(page.includes(token), `missing state/handling token: ${token}`);
    }
    // Error path must not reset the form (values preserved): the catch sets an
    // error only; assert there is no setForm(EMPTY_FORM) in the save catch.
    assert.ok(!/catch[\s\S]{0,400}setForm\(EMPTY_FORM\)/.test(page));
  });

  it("does not auto-create a missing profile and offers dashboard back-navigation", () => {
    assert.match(page, /Create Business Profile/);
    assert.match(page, /state === "ready" \|\| state === "not-found"/);
    assert.match(page, /href="\/portal\/builder"/);
  });

  it("adds a working Profile entry to the builder dashboard navigation", () => {
    assert.match(dashboard, /href="\/portal\/builder\/profile"/);
    assert.match(dashboard, />\s*👤 Profile\s*</);
  });
});
