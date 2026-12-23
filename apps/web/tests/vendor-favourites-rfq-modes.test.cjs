const fs = require("fs");
const path = require("path");
const test = require("node:test");
const assert = require("node:assert/strict");

const form = fs.readFileSync(path.join(__dirname, "..", "src", "components", "procurement", "RequirementFormView.tsx"), "utf8");
const route = fs.readFileSync(path.join(__dirname, "..", "src", "app", "api", "v1", "[...path]", "route.ts"), "utf8");

test("RFQ recipient modes: all-vendors requires confirmation before POST and matching does not auto-send", () => {
  const postIdx = form.indexOf("const payload = {");
  const confirmIdx = form.indexOf("Please confirm sending this RFQ to all eligible vendors before creating the requirement.");
  const matchIdx = form.indexOf("Select at least one vendor recipient before creating the requirement. No vendors were auto-sent.");
  assert.ok(confirmIdx >= 0 && confirmIdx < postIdx, "all-vendors confirmation must happen before POST");
  assert.ok(matchIdx >= 0 && matchIdx < postIdx, "recipient selection must happen before POST");
  assert.ok(!form.includes("inviteSelectedVendors(res.rfq_id, directVendorIds, true)"), "must not silently auto-match/send");
  assert.ok(form.includes("setSelectedVendors([]);"), "switching modes clears stale recipients");
});

test("phone confirmation BFF invalidates prior confirmed row and checks vendor availability", () => {
  assert.ok(route.includes("update vendor_phone_confirmations") && route.includes("status='invalid'"), "invalid report must invalidate prior confirmed row");
  assert.ok(route.includes("Vendor is not available for favourites."), "must block inactive/non-public vendors");
  assert.ok(route.includes("v.is_active = true and v.is_public_directory = true"), "favourites list must return only active public vendors");
  assert.ok(route.includes("normalizePhone10"), "uses phone normalization");
});

test("phone badge SQL normalizes formatted numbers without JavaScript escape loss", () => {
  assert.ok(!route.includes("'\\D'"), "single backslash regex in a template literal loses its escape");
  assert.match(route, /regexp_replace\(coalesce\(vpc\.phone_normalized,''\), '\[\^0-9\]','',\s*'g'\)/);
  assert.match(route, /regexp_replace\(coalesce\(v\.phone,''\), '\[\^0-9\]','',\s*'g'\)/);
});