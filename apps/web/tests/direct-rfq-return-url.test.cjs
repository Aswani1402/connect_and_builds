const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");

const WEB_ROOT = path.resolve(__dirname, "..");
const postPagePath = path.join(WEB_ROOT, "src", "app", "post-requirement", "page.tsx");
const authPagePath = path.join(WEB_ROOT, "src", "app", "auth", "page.tsx");
const formPath = path.join(WEB_ROOT, "src", "components", "procurement", "RequirementFormView.tsx");

const postPage = fs.readFileSync(postPagePath, "utf8");
const authPage = fs.readFileSync(authPagePath, "utf8");
const form = fs.readFileSync(formPath, "utf8");

function loadSafeAuthNextPath() {
  const match = authPage.match(/function safeAuthNextPath\([\s\S]*?\n}/);
  assert.ok(match, "safeAuthNextPath function not found");

  const compiled = ts.transpileModule(match[0], {
    compilerOptions: {
      target: ts.ScriptTarget.ES2022,
      module: ts.ModuleKind.CommonJS,
    },
  });

  const factory = new Function(`${compiled.outputText}; return safeAuthNextPath;`);
  return factory();
}

const safeAuthNextPath = loadSafeAuthNextPath();

describe("Direct RFQ return URL through authentication", () => {
  it("preserves the complete current local URL for logged-out login and registration", () => {
    assert.ok(postPage.includes('const [authNextPath, setAuthNextPath] = useState<string>("/post-requirement");'));
    assert.ok(postPage.includes("const currentPath = window.location.pathname + window.location.search;"));
    assert.ok(postPage.includes('setAuthNextPath(currentPath || "/post-requirement");'));
    assert.ok(
      postPage.includes(
        "href={`/auth?role=builder&mode=login&next=${encodeURIComponent(authNextPath)}`}"
      )
    );
    assert.ok(
      postPage.includes(
        "href={`/auth?role=builder&mode=register&next=${encodeURIComponent(authNextPath)}`}"
      )
    );
    assert.ok(!postPage.includes('href="/auth?role=builder&mode=login&next=/post-requirement"'));
    assert.ok(!postPage.includes('href="/auth?role=builder&mode=register&next=/post-requirement"'));
  });

  it("round-trips the real vendor database ID and vendor name through both auth modes", () => {
    const currentPath = "/post-requirement?vendor_id=vnd_01J9ABC&vendor_name=Bharat%20Traders";
    const nextParam = encodeURIComponent(currentPath);

    for (const mode of ["login", "register"]) {
      const authUrl = new URL(`https://app.example/auth?role=builder&mode=${mode}&next=${nextParam}`);
      const decodedNext = authUrl.searchParams.get("next");

      assert.equal(decodedNext, currentPath);

      const returnUrl = new URL(`https://app.example${decodedNext}`);
      assert.equal(returnUrl.pathname, "/post-requirement");
      assert.equal(returnUrl.searchParams.get("vendor_id"), "vnd_01J9ABC");
      assert.equal(returnUrl.searchParams.get("vendor_name"), "Bharat Traders");
    }

    assert.match(postPage, /sp\.get\("vendor_id"\)/);
    assert.ok(postPage.includes("const confirmedVendor = await fetchDirectVendor(vendorId, storedToken);"));
    assert.ok(postPage.includes("setPrefillVendors([confirmedVendor]);"));
    assert.ok(!postPage.includes('sp.get("vendor_name")'));
  });

  it("rejects unsafe external redirect values and accepts the local Direct RFQ URL", () => {
    for (const unsafeNext of [
      "https://evil.example/post-requirement",
      "//evil.example/post-requirement",
      "/\\evil.example/post-requirement",
      "/post-requirement\r\nX-Inject: 1",
      "javascript:alert(1)",
    ]) {
      assert.equal(safeAuthNextPath(unsafeNext), "", `expected ${unsafeNext} to be rejected`);
    }

    const localNext = "/post-requirement?vendor_id=vnd_1&vendor_name=Bharat%20Traders";
    assert.equal(safeAuthNextPath(localNext), localNext);
  });

  it("leaves authenticated vendor prefill and ID-only invitation behavior unchanged", () => {
    assert.ok(postPage.includes("if (vendorId) {"));
    assert.ok(postPage.includes("setPrefillVendors([confirmedVendor]);"));
    assert.ok(postPage.includes("initialVendorIds={prefillVendors}"));

    assert.ok(form.includes("const directVendorIds = selectedVendors.map((v) => v.id);"));
    assert.ok(form.includes("vendor_ids: vendorIds"));
    assert.ok(form.includes("auto_match: false"));
    assert.ok(
      form.includes("`/procurement/rfqs/${encodeURIComponent(rfqId)}/invite-links`")
    );
  });
});

describe("Direct RFQ supplier confirmation and review", () => {
  function loadDirectVendor(fetchApi) {
    const match = postPage.match(/async function fetchDirectVendor\([\s\S]*?\n}/);
    assert.ok(match, "fetchDirectVendor function not found");
    const compiled = ts.transpileModule(match[0], { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } });
    return new Function("fetchApi", `${compiled.outputText}; return fetchDirectVendor;`)(fetchApi);
  }

  it("uses the authoritative selected supplier name and ID instead of untrusted URL text", async () => {
    let observed;
    const resolve = loadDirectVendor(async (url, options) => {
      observed = { url, options };
      return {id: "vendor/123", name: " Actual Vendor ", is_active: true};
    });
    assert.deepEqual(await resolve("vendor/123", "session"), {id: "vendor/123", name: "Actual Vendor"});
    assert.equal(observed.url, "/vendors/vendor%2F123");
    assert.equal(observed.options.headers.Authorization, "Bearer session");
  });

  it("rejects mismatched, inactive and missing vendor records", async () => {
    for (const record of [null, {id:"different",name:"Wrong"}, {id:"v",name:""}, {id:"v",name:"Inactive",is_active:false}]) {
      const resolve = loadDirectVendor(async () => record);
      await assert.rejects(resolve("v", "session"), /could not be confirmed/);
    }
    assert.ok(postPage.includes("if (directVendorError)"));
    assert.ok(postPage.includes('setPrefillEligibilityMode("invite_only")'));
  });

  it("shows selected recipients and product choices before submission and clears the next draft", () => {
    const review = form.slice(form.indexOf("Review Your Requirement"), form.indexOf("Fields marked", form.indexOf("Review Your Requirement")) === -1 ? form.indexOf("Check the details above.") : form.indexOf("Fields marked", form.indexOf("Review Your Requirement")));
    assert.ok(review.includes("Selected suppliers to invite"));
    assert.ok(review.includes("selectedVendors.map"));
    assert.ok(review.includes("Selected catalogue product"));
    assert.ok(review.includes("No supplier selected yet"));
    assert.ok(postPage.includes("setPrefillVendors([]);"));
    assert.ok(postPage.includes('window.history.replaceState(window.history.state, "", "/post-requirement");'));
    assert.ok(!form.includes("budget_paise: 250000000"));
  });

  it("does not send anonymous signed-link suppliers back to an authenticated portal", () => {
    const quote = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "quote", "[id]", "page.tsx"), "utf8");
    const success = quote.slice(quote.indexOf("Submit Revised Quotation"), quote.indexOf("View My Submitted Quotations"));
    assert.ok(success.includes('submissionMode === "signed_link" ? ('));
    assert.ok(success.includes("Go to Home"));
  });
});

it("keeps the signed-invitation default stable across renders so fetched links remain visible", () => {
  const panel = fs.readFileSync(path.join(WEB_ROOT, "src", "components", "procurement", "VendorInviteLinksPanel.tsx"), "utf8");
  assert.match(panel, /const EMPTY_INVITATIONS: InvitedVendorLink\[\] = \[\];/);
  assert.match(panel, /initialInvitations = EMPTY_INVITATIONS/);
  assert.doesNotMatch(panel, /initialInvitations = \[\]/);
});