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

test("favourite confirmation carries the displayed phone and shares the profile row lock", () => {
  const detail = fs.readFileSync(path.join(__dirname, "..", "src", "app", "vendors", "[id]", "page.tsx"), "utf8");
  assert.match(detail, /phone_snapshot: needsPhoneConfirmation \? vendor.phone/);
  const favourite = route.slice(route.indexOf("async function upsertBuilderFavourite"), route.indexOf("async function deleteBuilderFavourite"));
  assert.match(favourite, /withSqlTransaction/);
  assert.match(favourite, /from vendors where id = \$1 for update/);
  assert.match(favourite, /body.phone_snapshot/);
  assert.doesNotMatch(favourite, /sql\(`(?:begin|commit|rollback)`\)/i);
});

test("phone badge SQL normalizes formatted numbers without JavaScript escape loss", () => {
  const proofSql = fs.readFileSync(path.join(__dirname, "..", "src", "lib", "public-vendor.ts"), "utf8");
  const source = route + proofSql;
  assert.ok(!source.includes("'\\D'"), "single backslash regex in a template literal loses its escape");
  assert.match(proofSql, /regexp_replace\(coalesce\(vpc\.phone_normalized,''\), '\[\^0-9\]','',\s*'g'\)/);
  assert.match(proofSql, /regexp_replace\(coalesce\(v\.phone,''\), '\[\^0-9\]','',\s*'g'\)/);
});
test("RFQ dropdown has four choices, including link-only, and preserves direct vendor flow", () => {
  assert.match(form, /type RecipientMode = "matching" \| "favourites" \| "all";/);
  assert.doesNotMatch(form, /\["select", "Select Vendors"/);
  assert.ok(form.includes("directVendorFlow"));
  assert.ok(form.includes('id="rfq-recipient-mode"'));
  assert.equal((form.match(/<option value="(matching|favourites|all|link)">/g) || []).length,4);
  assert.ok(form.includes("Copy RFQ Link Only"));
  assert.ok(form.includes('if (value === "link")'));
  assert.ok(form.includes("directVendorIds.length = 0"));
  assert.ok(form.includes("loadedMappingKey !== mappingKey"));
  assert.ok(form.includes("request !== recipientRequest.current"));
});

function recipientHelpers(fetchApi) {
  const ts = require("typescript");
  const start = form.indexOf("async function fetchRecipientPages(");
  const end = form.indexOf("interface ProjectOption", start);
  assert.ok(start >= 0 && end > start);
  const compiled = ts.transpileModule(form.slice(start, end), {compilerOptions: {target:ts.ScriptTarget.ES2022}});
  return new Function("fetchApi", compiled.outputText + "; return {fetchRecipientPages,fetchMatchingRecipients};")(fetchApi);
}

test("matching scans every mapped material/service and page, skips custom lines, and deduplicates IDs", async () => {
  const calls = [];
  const fake = async url => {
    calls.push(url);
    const query = new URL("https://test.invalid" + url).searchParams;
    const page = Number(query.get("page"));
    if (query.get("material_id") === "m/1") {
      return {page, pages: 2, items: page === 1 ? [{id:"v1",name:"Vendor 1"}] : [{id:"v2",name:"Vendor 2"}]};
    }
    if (query.get("material_id") === "m2") return {page, pages:1, items:[{id:"v2",name:"Vendor 2"},{id:"v3",name:"Vendor 3"}]};
    if (query.get("service_id") === "s1") return {page,pages:1,items:[{id:"v4",name:"Supplier 4"}]};
    throw new Error("Unexpected unfiltered/text lookup");
  };
  const {fetchMatchingRecipients} = recipientHelpers(fake);
  const out = await fetchMatchingRecipients(fake, [
    {material_id:"m/1"},{material_id:"m2"},{material_id:"m/1"},
    {service_id:"s1"},{material_name:"Custom item"}
  ]);
  assert.equal(out.unmapped,1);
  assert.deepEqual(out.vendors.map(v=>v.id),["v1","v2","v3","v4"]);
  assert.equal(calls.length,4);
  assert.ok(calls.every(url=>!url.includes("&q=")));
});

test("All paginates the active public directory and fails closed on an incomplete page", async () => {
  let calls = 0;
  const fake = async url => {
    calls++;
    assert.doesNotMatch(url,/material_id|service_id|&q=/);
    const page = Number(new URL("https://test.invalid"+url).searchParams.get("page"));
    return {page,pages:3,items:[{id:"v"+page, name:"Vendor "+page}]};
  };
  const {fetchRecipientPages} = recipientHelpers(fake);
  assert.deepEqual((await fetchRecipientPages(fake)).map(x=>x.id),["v1","v2","v3"]);
  assert.equal(calls,3);
  await assert.rejects(fetchRecipientPages(async()=>({items:[]})),/incomplete page/);
});

test("parallel recipients retain growing pagination and deterministic order", async () => {
  let active = 0, maxActive = 0;
  const calls = [];
  const fake = async url => {
    const page = Number(new URL("https://test.invalid"+url).searchParams.get("page"));
    calls.push(page); active++; maxActive=Math.max(active,maxActive);
    await new Promise(resolve=>setTimeout(resolve,10)); active--;
    return {page,pages:page===1?2:7,items:[{id:"v"+page,name:"Vendor "+page}]};
  };
  const {fetchRecipientPages} = recipientHelpers(fake);
  const rows = await fetchRecipientPages(fake);
  assert.deepEqual(rows.map(v=>v.id),Array.from({length:7},(_,i)=>"v"+(i+1)));
  assert.deepEqual(calls,[1,2,3,4,5,6,7]);
  assert.ok(maxActive>1&&maxActive<=4);
});

test("favourite heart stays distinct from the verification tick and green verification wins card tone", () => {
  const ts = require("typescript");
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const source = fs.readFileSync(path.join(__dirname, "..", "src", "components", "vendors", "VendorFavouriteHeart.tsx"), "utf8");
  const compiled = ts.transpileModule(source, {compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}});
  const exports = {};
  new Function("require","exports",compiled.outputText)(require,exports);
  const {vendorCardTone,VendorFavouriteHeart} = exports;
  assert.match(vendorCardTone(false,false),/bg-white/);
  assert.match(vendorCardTone(false,true),/bg-rose-50/);
  assert.match(vendorCardTone(true,false),/F2FAF2/);
  assert.equal(vendorCardTone(true,true),vendorCardTone(true,false));
  const selected = renderToStaticMarkup(React.createElement(VendorFavouriteHeart,{saved:true}));
  const plain = renderToStaticMarkup(React.createElement(VendorFavouriteHeart,{saved:false}));
  assert.match(selected,/fill="currentColor"/);
  assert.match(selected,/text-rose-600/);
  assert.match(plain,/fill="none"/);
  const directory = fs.readFileSync(path.join(__dirname,"..","src","app","vendors","page.tsx"),"utf8");
  assert.ok(directory.includes("<VendorFavouriteHeart saved={saved} />"));
  assert.ok(!directory.includes('"??"'));
});

test("RFQ share uses a distinct capability and explicit private guest claim, not unsigned quote access", () => {
  const auth = fs.readFileSync(path.join(__dirname,"..","src","lib","server-auth.ts"),"utf8");
  assert.ok(auth.includes('kind: "rfq_share"'));
  assert.ok(auth.includes('p.kind !== "rfq_share"'));
  assert.ok(auth.includes('payload.kind !== "vendor_invite"'));
  assert.ok(route.includes("verifyRfqShareToken(String(body?.share_token"));
  assert.ok(route.includes("crypto.createHash"));
  assert.ok(route.includes("false,false,true,false,'rfq_share'"));
  assert.match(route, /requireBuilder\(user\);\s+return createRfqShareLink/);
  const panel = fs.readFileSync(path.join(__dirname,"..","src","components","procurement","SharedRfqLinkPanel.tsx"),"utf8");
  assert.ok(panel.includes("Copy RFQ Link"));
  const guest = fs.readFileSync(path.join(__dirname,"..","src","app","quote","[id]","page.tsx"),"utf8");
  assert.ok(guest.includes("crypto.getRandomValues(new Uint8Array(32))"));
  assert.ok(guest.includes("claim-share"));
  const dashboard = fs.readFileSync(path.join(__dirname,"..","src","app","portal","builder","page.tsx"),"utf8");
  assert.ok(dashboard.includes("setCreatedRfqForShare(res.rfq_id)"));
});

test("service and vendor views render the same small green tick, without deriving verification from notification consent", () => {
  const ts = require("typescript");
  const React = require("react");
  const { renderToStaticMarkup } = require("react-dom/server");
  const src = path.join(__dirname, "..", "src");
  const tickSource = fs.readFileSync(path.join(src, "components/vendors/VendorVerificationTick.tsx"), "utf8");
  const compiled = ts.transpileModule(tickSource, {compilerOptions:{module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX,esModuleInterop:true}});
  const exports = {};
  new Function("require","exports",compiled.outputText)(require,exports);
  const { VendorVerificationTick, isVendorDisplayVerified } = exports;
  assert.equal(isVendorDisplayVerified({ whatsapp_opt_in: true, granted: true }), false);
  assert.equal(isVendorDisplayVerified({ display_verified: false, is_verified: true }), false);
  assert.equal(isVendorDisplayVerified({ display_verified: true, phone_confirmed_by_builder: true }), true);
  assert.equal(renderToStaticMarkup(React.createElement(VendorVerificationTick,{verified:false})), "");
  assert.match(renderToStaticMarkup(React.createElement(VendorVerificationTick,{verified:true})), /bg-green-700/);
  const service = fs.readFileSync(path.join(src, "app/services/[id]/page.tsx"),"utf8");
  assert.match(service, /VendorVerificationTick verified=\{isVendorDisplayVerified\(v\)\}/);
  const portal = fs.readFileSync(path.join(src,"app/portal/vendor/page.tsx"),"utf8");
  assert.match(portal, /VendorVerificationTick verified=\{storeData.display_verified\}/);
  assert.match(portal, /\/vendors\/me\/phone-verification\//);
  assert.doesNotMatch(portal, /Granted & phone verified|setWaVerified|\/notifications\/whatsapp\/otp\/verify/);
});
