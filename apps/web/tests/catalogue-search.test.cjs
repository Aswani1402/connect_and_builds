const { test, after } = require("node:test");
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const cases = require("../../../tests/catalogue_search_cases.json");
const snapshot = require("../src/data/catalogue.json");

// Run the actual parameterized route query against a disposable database.
// Only columns read by search are needed. Never load deployment configuration.
const db = new DatabaseSync(":memory:");
after(() => db.close());
db.exec(`
  create table material_categories(id primary key, name);
  create table material_subcategories(id primary key, category_id, name);
  create table materials(id primary key, name, category_id, subcategory_id, spec, unit,
                         material_code, grade_variant, is_active default true);
  create table material_aliases(material_id, alias_name);
  create table catalogue_products(id text, material_id, name, product_type, model_name, brand_id text,
                                  manufacturer_id, description, verification_status, is_active);
  create table catalogue_brands(id text, name, manufacturer_id, is_active);
  create table catalogue_manufacturers(id, name, is_active);
  create table catalogue_brand_aliases(brand_id, alias_name);
  create table catalogue_product_aliases(product_id, alias_name);
  create table catalogue_product_specs(product_id text, spec_key, spec_value, unit);
  create table catalogue_product_variants(id, product_id text, variant_name, grade, size_label,
                                          thickness, finish, color, pack_size, is_active);
  create table catalogue_orderable_variants(id, product_id, material_id, variant_id,
                                            display_label, sku_code, is_active);
`);
for (const [table, rows, columns] of [
  ["material_categories", snapshot.categories, ["id", "name"]],
  ["material_subcategories", snapshot.subcategories, ["id", "category_id", "name"]],
  ["materials", snapshot.materials, ["id", "name", "category_id", "subcategory_id", "spec", "unit"]],
]) {
  const insert = db.prepare(`insert into ${table} (${columns}) values (${columns.map(() => "?")})`);
  for (const row of rows) insert.run(...columns.map(c => row[c]));
}

function sql(query, params) {
  const bindings = Object.fromEntries(params.map((value, i) => ["$" + (i + 1), value]));
  return db.prepare(query).all(bindings);
}

const modules = {
  "@/lib/neon": { dbConfigured: () => true, num: Number, sql, sqlOne: (q, p) => sql(q, p)[0] },
  "@/lib/public-vendor": {},
  "next/server": { NextResponse: Response },
};
function load(relative) {
  const file = path.resolve(__dirname, "../src", relative);
  const js = ts.transpileModule(fs.readFileSync(file, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
  }).outputText;
  const exports = {};
  const localRequire = id => modules[id] || (id.endsWith("/catalogue-search") ? scoring :
    require(path.resolve(path.dirname(file), id)));
  new Function("require", "exports", js)(localRequire, exports);
  return exports;
}
const scoring = load("lib/catalogue-search.ts");
const { fallbackMaterials } = load("lib/public-fallback.ts");
modules["@/lib/public-fallback"] = {
  fallbackMaterials: () => assert.fail("A database query failed or unexpectedly used the snapshot"),
};
const { GET } = load("app/api/v1/catalogue/materials/route.ts");
async function search(q, extra = {}) {
  const params = new URLSearchParams({ q, limit: 200, ...extra });
  const result = await (await GET(new Request("http://localhost/api/v1/catalogue/materials?" + params))).json();
  const fallback = fallbackMaterials(params);
  const signature = r => r.items.map(x => [x.id, x.match_score, x.match_reason, x.same_name_different_context]);
  assert.deepEqual(signature(result), signature(fallback));
  assert.equal(result.total, fallback.total);
  return result;
}

for (const example of cases) {
  test(example.q, async () => {
    const { items, total } = await search(example.q);
    const ids = items.map(x => x.id);
    assert.deepEqual(ids.slice(0, example.first.length), example.first);
    assert.equal(new Set(ids).size, total);
    if (example.total) assert.equal(total, example.total);
    if (example.q === "cement") {
      assert.ok(items.slice(0, 28).every(x => x.match_reason === "cement_type"));
      for (const id of ["mat_001224", "mat_002090", "mat_000472"]) {
        assert.ok(ids.indexOf(id) > ids.indexOf("mat_004900"));
      }
      assert.equal(ids.includes("mat_000204"), false);
    }
    if (example.q === "cement tile") {
      assert.ok(ids.includes("mat_001396"));
      assert.ok(!ids.includes("mat_000113"));
    }
    if (example.q === "concrete pavement") {
      assert.ok(items.slice(0, 7).every(x => /concrete pavement/i.test(x.name)));
    }
  });
}

test("context flags are calculated before slicing and distinct IDs survive", async () => {
  const q = "ATHANGUDI-cement  tiles";
  for (const [page, id, cat, sub] of [[1, "mat_001224", "cat_001", "sub_0037"],
                                      [2, "mat_002090", "cat_002", "sub_0054"]]) {
    const result = await search(q, { limit: 1, page });
    assert.equal(result.pages, 2);
    const [row] = result.items;
    assert.ok(row.same_name_different_context);
    assert.deepEqual([row.id, row.category_id, row.subcategory_id], [id, cat, sub]);
    assert.equal((await search(q, { category_id: cat, subcategory_id: sub })).total, 1);
  }
  assert.equal((await search(q, { category_id: "cat_001", subcategory_id: "sub_0054" })).total, 0);
  assert.equal((await search("%_")).total, 0);
});

test("product and variant matches use a single active hierarchy path", async () => {
  // Product Evidence rows 2 and 4. IDs are test-only keys within this database.
  db.exec(`
    insert into catalogue_manufacturers values (1, 'Tata Steel', true);
    insert into catalogue_brands values (1, 'Tata Tiscon', 1, true);
    insert into catalogue_products values
      (2, 'mat_000205', 'Tata Tiscon 550SD TMT Rebar', 'TMT reinforcement', null, 1,
       null, 'official brochure', 'Verified', true),
      (4, 'mat_000205', 'Tata Tiscon CRS550D', 'TMT corrosion-resistant reinforcement',
       null, 1, null, null, 'Needs Verification', true);
    insert into catalogue_product_specs values (2, 'grade', '550SD', null);
    insert into catalogue_product_variants(id, product_id, variant_name, is_active)
      values (1, 2, '16 mm', true), (2, 2, '20 mm', true);
  `);
  async function linked(q, extra = {}) {
    const params = new URLSearchParams({ q, brand_id: 1, ...extra });
    return (await GET(new Request("http://localhost/api/v1/catalogue/materials?" + params))).json();
  }
  for (const [q, reason] of [["Tata Tiscon 550SD TMT Rebar", "exact_product"],
    ["TMT reinforcement", "exact_type"], ["Tata Steel", "brand"], ["grade 550SD", "specification"],
    ["20 mm", "specification"], ["brochure", "keyword"]]) {
    const result = await linked(q, { include_unverified_products: false });
    assert.equal(result.total, 1);
    const [row] = result.items;
    assert.equal(row.match_reason, reason);
    assert.equal(row.product_id, "2");
    assert.equal(row.brand_name, "Tata Tiscon");
    assert.equal(row.variant_name ?? null, q === "20 mm" ? "20 mm" : null);
  }
  assert.equal((await linked("16 20 mm")).total, 0);
  assert.equal((await linked("CRS550D 20 mm")).total, 0);
  assert.equal((await linked("CRS550D")).items[0].product_id, "4");
  assert.equal((await linked("CRS550D", { product_id: 2 })).total, 0);
  assert.equal((await linked("CRS550D", { include_unverified_products: false })).total, 0);
  assert.equal((await linked("Tata")).total, 1);
  assert.equal((await linked("", { product_id: 4 })).total, 1);
  db.exec("update catalogue_products set is_active = false where id = 4");
  assert.equal((await linked("CRS550D")).total, 0);
});
