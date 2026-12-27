// Run against a disposable, migrated local PostgreSQL database:
// LOCAL_SQL_ADAPTER=postgres CATALOGUE_TEST_DATABASE_URL=postgresql://...@127.0.0.1:.../nb_test_catalogue... node --test tests/catalogue-import-atomic.test.cjs
// No database is opened unless the explicit loopback + disposable-name guard passes.
const { describe, it, after, before } = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const ts = require("typescript");
const { Pool } = require("pg");

const WEB = path.resolve(__dirname, "..");
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "cb-catalogue-test-"));
const libRoot = path.join(WEB, "src", "lib");
const cache = new Map();
function compiled(name) {
  if (cache.has(name)) return cache.get(name);
  const file = path.join(libRoot, name + ".ts");
  const mod = { exports: {} };
  cache.set(name, mod.exports);
  const code = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    fileName: file,
  }).outputText;
  const localRequire = (id) => {
    if (id.startsWith("@/lib/")) return compiled(id.slice(6));
    if (id.startsWith("./")) return compiled(id.slice(2));
    return require(id);
  };
  new Function("require", "module", "exports", code)(localRequire, mod, mod.exports);
  cache.set(name, mod.exports);
  return mod.exports;
}
const limits = compiled("catalogue-upload-limits");
const parser = compiled("vendor-catalog-import");
it("keeps file, Base64 and JSON envelopes under the hosted payload cap", () => {
  assert.equal(limits.MAX_IMPORT_BYTES, 3 * 1024 * 1024);
  const bytes = Buffer.alloc(limits.MAX_IMPORT_BYTES);
  const encoded = bytes.toString("base64");
  assert.equal(encoded.length, limits.MAX_IMPORT_BASE64_CHARS);
  const envelope = JSON.stringify({ filename: "test.csv", content_type: "text/csv", content_base64: encoded });
  assert.ok(Buffer.byteLength(envelope) <= limits.MAX_IMPORT_REQUEST_BYTES);
  assert.ok(limits.MAX_IMPORT_REQUEST_BYTES < 4_500_000);
  assert.ok(limits.MAX_IMPORT_RESPONSE_BYTES < 4_500_000);
  assert.throws(() => parser.parseUploadedCatalogFile("oversize.csv", Buffer.alloc(limits.MAX_IMPORT_BYTES + 1)), /maximum allowed size/i);
});
it("keeps omitted/oversized row values correctable without breaking PG column limits", () => {
  const raw = { product_name: "P".repeat(256), min_order_qty: "2147483648", brand: "B".repeat(151) };
  const { normalized, errors } = parser.validateAndNormalizeImportRow(raw);
  assert.equal(normalized.product_name.length, 255);
  assert.equal(normalized.brand.length, 150);
  assert.equal(normalized.min_order_qty, null);
  assert.equal(raw.product_name.length, 256);
  assert.equal(raw.brand.length, 151);
  assert.ok(errors.some((e) => e.includes("product_name exceeds")));
  assert.ok(errors.some((e) => e.includes("min_order_qty exceeds")));
});
const url = process.env.CATALOGUE_TEST_DATABASE_URL;
if (url) {
  const db = new URL(url);
  assert.ok(["localhost", "127.0.0.1", "[::1]"].includes(db.hostname));
  assert.match(db.pathname, /^\/(nb_test_|cb_test_)[A-Za-z0-9_-]+$/);
  // All app SQL targets the same explicit disposable database.
  process.env.DATABASE_URL = url;
  process.env.LOCAL_SQL_ADAPTER = "postgres";
  process.env.JWT_SECRET_KEY = "isolated-catalogue-test-key-not-production";
  const pool = new Pool({ connectionString: url });
  const suffix = crypto.randomBytes(4).toString("hex");
  const org = "org_cat_" + suffix;
  const vnd = "vnd_cat_" + suffix;
  const vendor = { id: "usr_cat_" + suffix, org_id: org, org_type: "vendor", role: "vendor_admin" };
  const admin = { id: "usr_admin_" + suffix, org_id: "org_admin_" + suffix, org_type: "admin", role: "admin" };
  const cat = "cat_" + suffix;
  const sub = "sub_" + suffix;
  const mats = ["mat_a_" + suffix, "mat_b_" + suffix];
  const wf = compiled("catalogue-workflow");
  const q = (sql, params = []) => pool.query(sql, params);
  const count = async (t) => Number((await q(`select count(*) as n from ${t} where vendor_id=$1`, [vnd])).rows[0].n);
  const rows = "product_name,brand,unit,price\nFirst Product,Test Brand,Bag,12\nSecond Product,Test Brand,Bag,15";
  const req = (key, csv = rows) => new Request("http://localhost/api/v1/vendors/me/imports/upload", {
    method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": key },
    body: JSON.stringify({ filename: "catalogue.csv", content_type: "text/csv", content_base64: Buffer.from(csv).toString("base64") }),
  });
  describe("Catalogue import against actual disposable PostgreSQL", () => {
    before(async () => {
      await q("insert into organizations(id,name,slug,org_type,is_active,created_at,updated_at) values($1,$2,$1,'vendor',true,now(),now())", [org, "Catalogue QA " + suffix]);
      await q("insert into vendors(id,org_id,name,phone,town,pincode,district,state,verification_status,whatsapp_opt_in,is_active,is_verified,created_at,updated_at) values($1,$2,$3,'9999900000','Test town','629001','Test district','Test state','unverified',false,true,false,now(),now())", [vnd, org, "Catalogue QA " + suffix]);
      await q("insert into material_categories(id,name,slug,created_at,updated_at) values($1,$2,$1,now(),now())", [cat, "QA category " + suffix]);
      await q("insert into material_subcategories(id,category_id,name,slug,created_at,updated_at) values($1,$2,$3,$1,now(),now())", [sub, cat, "QA subcategory " + suffix]);
      for (const [i, id] of mats.entries()) {
        await q("insert into materials(id,category_id,subcategory_id,name,unit,is_active,created_at,updated_at) values($1,$2,$3,$4,'Bag',true,now(),now())", [id,cat,sub,["First Product","Second Product"][i]]);
      }
    });
    after(async () => {
      await q("drop trigger if exists cb_test_catalogue_insert_failure on catalogue_submission_rows");
      await q("drop function if exists cb_test_catalogue_insert_failure()");
      await q("drop trigger if exists cb_test_catalogue_confirm_failure on vendor_product_listings");
      await q("drop function if exists cb_test_catalogue_confirm_failure()");
      await q("drop trigger if exists cb_test_catalogue_publish_failure on catalogue_publication_records");
      await q("drop function if exists cb_test_catalogue_publish_failure()");
      await q("delete from vendors where id=$1", [vnd]);
      await q("delete from audit_logs where org_id=$1", [org]);
      await q("delete from audit_logs where org_id=$1", [admin.org_id]);
      await q("delete from organizations where id=$1", [org]);
      await q("delete from catalogue_products where material_id=any($1)", [mats]);
      await q("delete from materials where id=any($1)", [mats]);
      await q("delete from material_subcategories where id=$1", [sub]);
      await q("delete from material_categories where id=$1", [cat]);
      await pool.end();
    });
    it("rejects invalid Base64 and excessive request lengths without writes", async () => {
      const malformed = new Request("http://localhost/api/v1/vendors/me/imports/upload", {
        method:"POST", headers:{"Content-Type":"application/json"},
        body:JSON.stringify({ filename:"catalogue.csv", content_base64:"####" }),
      });
      await assert.rejects(() => wf.wfVendorUpload(malformed, vendor), (e) => e.status === 400);
      const tooLarge = new Request("http://localhost/api/v1/vendors/me/imports/upload", {
        method:"POST", headers:{"Content-Length": String(limits.MAX_IMPORT_REQUEST_BYTES+1)},
        body:"{}",
      });
      await assert.rejects(() => wf.wfVendorUpload(tooLarge, vendor), (e) => e.status === 413);
      assert.equal(await count("vendor_import_batches"),0);
    });
    it("rolls back header, originals, legacy rows and history on injected row-two failure", async () => {
      await q(`create function cb_test_catalogue_insert_failure() returns trigger language plpgsql as $$ begin
        if NEW.row_number = 2 and NEW.vendor_id = '${vnd}' then raise exception 'injected catalogue row failure'; end if;
        return NEW; end $$`);
      await q("create trigger cb_test_catalogue_insert_failure before insert on catalogue_submission_rows for each row execute function cb_test_catalogue_insert_failure()");
      try {
        await assert.rejects(() => wf.wfVendorUpload(req("rollback"),vendor), /injected catalogue row failure/);
        assert.equal(await count("vendor_import_batches"),0);
        assert.equal(await count("catalogue_submissions"),0);
        assert.equal(await count("catalogue_submission_rows"),0);
        assert.equal(Number((await q("select count(*) as n from audit_logs where org_id=$1",[org])).rows[0].n),0);
      } finally {
        await q("drop trigger cb_test_catalogue_insert_failure on catalogue_submission_rows");
        await q("drop function cb_test_catalogue_insert_failure()");
      }
    });
    it("retry commits one complete import and same-key parallel replay remains exact", async () => {
      const a = await (await wf.wfVendorUpload(req("rollback"), vendor)).json();
      assert.equal(a.total_rows,2);
      assert.equal(a.rows.length,2);
      const [b,c] = await Promise.all([
        wf.wfVendorUpload(req("rollback"), vendor).then((r)=>r.json()),
        wf.wfVendorUpload(req("rollback"), vendor).then((r)=>r.json()),
      ]);
      assert.equal(b.id,a.id);
      assert.equal(c.id,a.id);
      assert.equal(await count("vendor_import_batches"),1);
      assert.equal(await count("catalogue_submission_rows"),2);
      await assert.rejects(() => wf.wfVendorUpload(req("rollback", rows.replace("Second Product","Changed Product")),vendor),(e)=>e.status===409);
      assert.equal(await count("vendor_import_batches"),1);
    });
    it("confirm and publish failures leave no partially approved or public records", async () => {
      const batch = (await q("select * from vendor_import_batches where vendor_id=$1", [vnd])).rows[0];
      assert.ok(batch);
      const submission = (await q("select * from catalogue_submissions where batch_id=$1", [batch.id])).rows[0];
      const confirmedBody = { idempotency_key: "confirm-" + suffix };
      await q(`create function cb_test_catalogue_confirm_failure() returns trigger language plpgsql as $$ begin
        if NEW.product_name = 'Second Product' and NEW.vendor_id = '${vnd}' then raise exception 'injected confirm failure'; end if;
        return NEW; end $$`);
      await q("create trigger cb_test_catalogue_confirm_failure before insert on vendor_product_listings for each row execute function cb_test_catalogue_confirm_failure()");
      try {
        await assert.rejects(() => wf.wfConfirmImport(vendor,batch.id,confirmedBody), /injected confirm failure/);
        assert.equal(await count("vendor_product_listings"),0);
        assert.equal((await q("select status from catalogue_submissions where id=$1",[submission.id])).rows[0].status,"draft");
        assert.equal(Number((await q("select count(*) as n from catalogue_submission_rows where submission_id=$1 and approval_status='draft'",[submission.id])).rows[0].n),2);
      } finally {
        await q("drop trigger cb_test_catalogue_confirm_failure on vendor_product_listings");
        await q("drop function cb_test_catalogue_confirm_failure()");
      }
      const confirmation = await (await wf.wfConfirmImport(vendor,batch.id,confirmedBody)).json();
      assert.equal(confirmation.confirmed_rows,2);
      const replay = await (await wf.wfConfirmImport(vendor,batch.id,confirmedBody)).json();
      assert.equal(replay.idempotent_replay,true);
      assert.equal(await count("vendor_product_listings"),2);
      const approved = await (await wf.wfAdminReviewSubmission(admin,submission.id,{decision:"approved"})).json();
      assert.equal(approved.submission_status,"approved");
      const workflowRows = (await q("select * from catalogue_submission_rows where submission_id=$1 order by row_number",[submission.id])).rows;
      for (const [i, row] of workflowRows.entries()) {
        // Seed exact approved catalogue identity when the matching algorithm
        // doesn't pick the synthetic fixture automatically. No live data.
        if (!row.matched_material_id) await wf.wfAdminMapRow(admin,submission.id,row.id,{material_id:mats[i]});
      }
      await q(`create function cb_test_catalogue_publish_failure() returns trigger language plpgsql as $$ begin
        if NEW.row_id = '${workflowRows[1].id}' then raise exception 'injected publish failure'; end if;
        return NEW; end $$`);
      await q("create trigger cb_test_catalogue_publish_failure before insert on catalogue_publication_records for each row execute function cb_test_catalogue_publish_failure()");
      try {
        await assert.rejects(() => wf.wfAdminPublishSubmission(admin,submission.id,{}), /injected publish failure/);
        assert.equal(Number((await q("select count(*) as n from vendor_product_listings where vendor_id=$1 and listing_status='approved'",[vnd])).rows[0].n),0);
        assert.equal(Number((await q("select count(*) as n from catalogue_publication_records where submission_id=$1",[submission.id])).rows[0].n),0);
        assert.equal((await q("select status from catalogue_submissions where id=$1",[submission.id])).rows[0].status,"approved");
      } finally {
        await q("drop trigger cb_test_catalogue_publish_failure on catalogue_publication_records");
        await q("drop function cb_test_catalogue_publish_failure()");
      }
      const publication=await (await wf.wfAdminPublishSubmission(admin,submission.id,{})).json();
      assert.equal(publication.published_rows,2);
      assert.equal(Number((await q("select count(*) as n from vendor_product_listings where vendor_id=$1 and listing_status='approved'",[vnd])).rows[0].n),2);
      const pubReplay=await (await wf.wfAdminPublishSubmission(admin,submission.id,{})).json();
      assert.equal(pubReplay.already_published,true);
    });
    it("refuses to display or confirm legacy incomplete batches as successful", async () => {
      const a = await (await wf.wfVendorUpload(req("legacy-incomplete"),vendor)).json();
      await q("delete from catalogue_submission_rows where submission_id=$1 and row_number=2", [a.submission_id]);
      await assert.rejects(() => wf.wfVendorImportDetail(vendor,a.id),(e)=>e.status===409);
      await assert.rejects(() => wf.wfConfirmImport(vendor,a.id,{idempotency_key:"legacy-"+suffix}),(e)=>e.status===409);
      assert.equal((await q("select status from catalogue_submissions where id=$1",[a.submission_id])).rows[0].status,"draft");
    });
  });
} else {
  it("database-backed import rollback/retry test requires explicit disposable PostgreSQL", { skip: true }, () => {});
}
after(() => fs.rmSync(TMP, { recursive: true, force: true }));
