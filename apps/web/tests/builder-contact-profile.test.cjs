const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const formPath = path.join(WEB_ROOT, "src", "components", "procurement", "RequirementFormView.tsx");
const publicVendorPath = path.join(WEB_ROOT, "src", "lib", "public-vendor.ts");
const routePath = path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts");

const form = fs.readFileSync(formPath, "utf8");
const publicVendor = fs.readFileSync(publicVendorPath, "utf8");
const route = fs.readFileSync(routePath, "utf8");

describe("builder profile contact defaults in RFQ form", () => {
  it("fetches the authenticated builder profile only in create mode", () => {
    assert.match(form, /if \(isView \|\| !token\) return/);
    assert.match(form, /fetchApi<any>\("\/builders\/me",\s*\{\s*headers:\s*\{\s*Authorization:\s*`Bearer \$\{token\}`\s*,?\s*\}\s*,?\s*\}\)/);

    const callStart = form.indexOf('fetchApi<any>("/builders/me"');
    assert.ok(callStart >= 0);
    const callSnippet = form.slice(callStart, callStart + 220);
    assert.ok(!/method\s*:/.test(callSnippet), "profile contact lookup must be GET only");
    assert.equal((form.match(/\/builders\/me/g) || []).length, 1);
  });

  it("uses profile contact person and business phone, falling back to account defaults", () => {
    assert.match(form, /profile\.contact_person/);
    assert.match(form, /profile\.business_phone/);
    assert.match(form, /const profileName = String\(profile\.contact_person \|\| ""\)\.trim\(\)/);
    assert.match(form, /const profilePhone = String\(profile\.business_phone \|\| ""\)\.trim\(\)/);
    assert.match(form, /return profileName \|\| current/);
    assert.match(form, /return profilePhone \|\| current/);

    assert.match(form, /localStorage\.getItem\("nb_user"\)/);
    assert.match(form, /u\.full_name \|\| u\.name \|\| u\.org_name/);
    assert.match(form, /u\.phone/);
  });

  it("keeps both contact fields editable and records manual edits", () => {
    assert.match(form, /value=\{builderContactName\}/);
    assert.match(form, /value=\{builderContactPhone\}/);
    assert.match(form, /setBuilderContactName\(e\.target\.value\)/);
    assert.match(form, /setBuilderContactPhone\(e\.target\.value\)/);
    assert.match(form, /contactTouchedRef\.current\.name = true/);
    assert.match(form, /contactTouchedRef\.current\.phone = true/);
  });

  it("does not let a late profile response overwrite manually edited fields", () => {
    assert.match(form, /setBuilderContactName\(\(current\) =>/);
    assert.match(form, /setBuilderContactPhone\(\(current\) =>/);
    assert.match(form, /if \(contactTouchedRef\.current\.name\) return current/);
    assert.match(form, /if \(contactTouchedRef\.current\.phone\) return current/);
  });

  it("keeps account defaults and does not block the form when profile loading fails", () => {
    assert.match(form, /\.catch\(\(\) => undefined\)/);
    assert.match(form, /contact_name:\s*builderContactName\.trim\(\)/);
    assert.match(form, /contact_phone:\s*builderContactPhone\.trim\(\)/);
    assert.match(form, /fetchApi\("\/procurement\/requirements"/);
    assert.match(form, /method:\s*"POST"/);
  });

  it("never writes RFQ contact snapshot back to the builder profile", () => {
    assert.ok(!/PATCH[\s\S]{0,160}\/builders\/me/.test(form));
    assert.ok(!/PUT[\s\S]{0,160}\/builders\/me/.test(form));
    assert.ok(!/POST[\s\S]{0,160}\/builders\/me/.test(form));
    assert.match(form, /do not change your account or business profile/i);
  });

  it("keeps public vendor and vendor-facing quote payloads free of builder contact snapshots", () => {
    assert.ok(!/contact_name/.test(publicVendor));
    assert.ok(!/contact_phone/.test(publicVendor));
    assert.match(publicVendor, /phone: maskVendorPhone\(row\.phone\)/);

    const publicFormStart = route.indexOf("async function publicQuoteForm");
    assert.ok(publicFormStart >= 0);
    const nextFunctionStart = route.indexOf(
      "\nasync function ",
      publicFormStart + "async function publicQuoteForm".length
    );
    const publicFormSource = route.slice(
      publicFormStart,
      nextFunctionStart === -1 ? route.length : nextFunctionStart
    );
    assert.equal(publicFormSource.includes("contact_name"), false);
    assert.equal(publicFormSource.includes("contact_phone"), false);
  });
});
