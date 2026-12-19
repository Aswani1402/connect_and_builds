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
    assert.match(postPage, /sp\.get\("vendor_name"\)/);
    assert.ok(
      postPage.includes("setPrefillVendors([{ id: vendorId, name: vendorName || vendorId }]);")
    );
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
    assert.ok(
      postPage.includes("setPrefillVendors([{ id: vendorId, name: vendorName || vendorId }]);")
    );
    assert.ok(postPage.includes("initialVendorIds={prefillVendors}"));

    assert.ok(form.includes("const directVendorIds = selectedVendors.map((v) => v.id);"));
    assert.ok(form.includes("vendor_ids: vendorIds"));
    assert.ok(form.includes("auto_match: false"));
    assert.ok(
      form.includes("`/procurement/rfqs/${encodeURIComponent(rfqId)}/invite-links`")
    );
  });
});
