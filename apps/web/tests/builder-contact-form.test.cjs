/**
 * Isolated source-contract test for the Post Requirement builder
 * identification fields (name + phone snapshot). The node:test harness has no
 * jsdom/React renderer, so this verifies the runnable wiring/defaults/payload
 * contract rather than faking a DOM render. Backend persistence/auth/isolation
 * are covered by the FastAPI pytest suites.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const formPath = path.join(WEB_ROOT, "src", "components", "procurement", "RequirementFormView.tsx");
const postPagePath = path.join(WEB_ROOT, "src", "app", "post-requirement", "page.tsx");

const form = fs.readFileSync(formPath, "utf8");
const postPage = fs.readFileSync(postPagePath, "utf8");

describe("post-requirement builder identification fields", () => {
  it("renders editable Builder Name and Builder Phone inputs in create mode", () => {
    assert.match(form, /Builder Name/);
    assert.match(form, /Builder Phone Number/);
    assert.match(form, /value=\{builderContactName\}/);
    assert.match(form, /value=\{builderContactPhone\}/);
    assert.match(form, /setBuilderContactName\(e\.target\.value\)/);
    assert.match(form, /setBuilderContactPhone\(e\.target\.value\)/);
    // create-only block; existing view mode is not redesigned
    assert.match(form, /\{!isView && \(/);
  });

  it("defaults both fields from the logged-in builder account (nb_user)", () => {
    assert.match(form, /localStorage\.getItem\("nb_user"\)/);
    assert.match(form, /u\.full_name/);
    assert.match(form, /u\.phone/);
    assert.match(form, /setBuilderContactName/);
    assert.match(form, /setBuilderContactPhone/);
  });

  it("submits the snapshot with the requirement payload to the existing endpoint", () => {
    assert.match(form, /contact_name:\s*builderContactName\.trim\(\)/);
    assert.match(form, /contact_phone:\s*builderContactPhone\.trim\(\)/);
    assert.match(form, /fetchApi\("\/procurement\/requirements"/);
    assert.match(form, /method:\s*"POST"/);
  });

  it("keeps the snapshot distinct from auth identity and states no account write-back", () => {
    // Separate editable business-contact state from the OTP login mobile `phone`.
    assert.match(form, /builderContactPhone/);
    assert.ok(!/otp_proof/.test(form));
    assert.ok(!/type="password"/.test(form));
    assert.match(form, /do not change your account or business profile/i);
    assert.match(form, /snapshot for this\s+requirement/i);
  });

  it("preserves the existing Post Requirement page and form integration", () => {
    assert.match(postPage, /<RequirementFormView/);
    assert.match(postPage, /mode="create"/);
    assert.match(postPage, /\/auth\?role=builder&mode=login/);
    // Existing procurement submission/RFQ flow markers remain in the form.
    for (const marker of [
      "/procurement/requirements",
      "selectedVendors",
      "eligibility_mode",
      "delivery_address",
      "Confirm & Submit Requirement",
    ]) {
      assert.ok(form.includes(marker), `existing flow marker missing: ${marker}`);
    }
  });
});
