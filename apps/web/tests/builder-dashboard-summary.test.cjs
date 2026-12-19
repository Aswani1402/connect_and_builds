/**
 * Step 3.6 isolated source-contract test for the builder dashboard profile
 * summary. The node:test harness has no jsdom/React renderer, so this verifies
 * the runnable wiring/contract (self-contained read-only summary, API
 * integration, states, nav/procurement intact) rather than faking a DOM render.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const summaryPath = path.join(WEB_ROOT, "src", "app", "portal", "builder", "BuilderProfileSummary.tsx");
const dashboardPath = path.join(WEB_ROOT, "src", "app", "portal", "builder", "page.tsx");

const summary = fs.readFileSync(summaryPath, "utf8");
const dashboard = fs.readFileSync(dashboardPath, "utf8");

describe("builder dashboard profile summary (Step 3.6)", () => {
  it("is a client component and is mounted in the builder dashboard overview", () => {
    assert.match(summary, /"use client"/);
    assert.match(dashboard, /import BuilderProfileSummary from "\.\/BuilderProfileSummary"/);
    assert.match(dashboard, /<BuilderProfileSummary\s*\/>/);
    assert.match(dashboard, /activeTab === "overview"/);
  });

  it("loads only the authenticated /builders/me profile via GET", () => {
    assert.match(summary, /builders\/me/);
    assert.match(summary, /API_BASE_URL/);
    assert.match(summary, /getStoredToken/);
    assert.match(summary, /Authorization/);
    assert.match(summary, /Bearer/);
    // Read-only summary: no writes / no client-supplied org id.
    assert.ok(!/method:\s*["'](?:PATCH|POST|PUT|DELETE)/.test(summary));
    assert.ok(!summary.includes("otp_proof"));
    assert.ok(!/type="password"/.test(summary));
  });

  it("renders the required summary fields and GSTIN/WhatsApp status", () => {
    for (const token of [
      "legal_name", "contact_person", "business_phone", "business_email",
      "town", "pincode", "gstin", "whatsapp_opt_in",
      "GSTIN:", "WhatsApp:", "Provided", "Not provided", "Enabled", "Not enabled",
    ]) {
      assert.ok(summary.includes(token), `missing summary token: ${token}`);
    }
  });

  it("links to the profile page and never pressures WhatsApp consent", () => {
    assert.match(summary, /href="\/portal\/builder\/profile"/);
    assert.match(summary, /Manage Profile/);
    assert.match(summary, /optional/i);
    assert.match(summary, /consent is never required|not required to use the portal/i);
    // Opt-in must not be auto-enabled by the summary (it is read-only display).
    assert.ok(!/set\("whatsapp_opt_in",\s*true\)/.test(summary));
  });

  it("handles loading, missing profile, expired session, forbidden and error+retry", () => {
    for (const token of ["loading", "missing", "expired", "forbidden", "error", "401", "403", "404", "Retry", "will not create one automatically"]) {
      assert.ok(summary.includes(token), `missing state/handling: ${token}`);
    }
  });

  it("refreshes on return to the tab (focus / visibilitychange)", () => {
    assert.match(summary, /addEventListener\("focus"/);
    assert.match(summary, /visibilitychange/);
  });

  it("leaves existing procurement navigation and sections intact", () => {
    for (const marker of [
      'setActiveTab("overview")',
      'setActiveTab("projects")',
      'setActiveTab("requests")',
      'setActiveTab("rfqs")',
      'setActiveTab("pos")',
      "/portal/builder/integrations",
      "/portal/builder/profile",
    ]) {
      assert.ok(dashboard.includes(marker), `dashboard nav/section changed: ${marker}`);
    }
  });
});
