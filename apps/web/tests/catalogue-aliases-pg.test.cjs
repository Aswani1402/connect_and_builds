// Run against the isolated PostgreSQL preview with C21_LOCAL_PORT set.
const { test } = require("node:test");
const assert = require("node:assert/strict");
const port = process.env.C21_LOCAL_PORT;

async function search(q) {
  assert.match(port, /^\d{4,5}$/);
  const url = new URL(`http://127.0.0.1:${port}/api/v1/catalogue/materials`);
  url.searchParams.set("q", q);
  url.searchParams.set("limit", "200");
  const res = await fetch(url, { redirect: "error" });
  assert.equal(res.status, 200);
  return res.json();
}

for (const [q, ids] of [
  ["PPC Cement", [114, 4889]], ["OPC 53 Cement", [113, 4888]],
  ["Simintu", [113, 114, 115, 4888, 4889, 4890]],
  ["MCB", [3912]], ["RMC", [127, 4917]], ["Chengaal", [165]],
  ["Plastic Paint", [1298, 5294]], ["Kambi", [205]],
]) {
  test(`PostgreSQL alias scope for ${q}`, { skip: !port }, async () => {
    const { items, total } = await search(q);
    assert.equal(total, ids.length);
    assert.deepEqual(items.map(r => r.id).sort(), ids.map(id => "mat_" + String(id).padStart(6, "0")));
    for (const item of items) {
      // The bundled snapshot cannot satisfy this check.
      assert.ok(item.aliases.includes(q));
      assert.equal(new Set(item.aliases.map(a => a.trim().toLowerCase())).size, item.aliases.length);
    }
  });
}

test("Athangudi retains five tile placements and no binder aliases", { skip: !port }, async () => {
  const { items, total } = await search("Athangudi");
  assert.equal(total, 5);
  assert.deepEqual(items.map(r => r.id).sort(),
    ["mat_001224", "mat_001373", "mat_002060", "mat_002090", "mat_002167"]);
  for (const item of items) {
    assert.ok(item.aliases.length);
    assert.ok(item.aliases.every(a => a.toLowerCase().startsWith("athangudi ")));
  }
});

test("CPVC and AAC acronyms only label the reviewed pipe and block groups", { skip: !port }, async () => {
  for (const [q, name, count] of [["CPVC", "CPVC pipe", 3], ["AAC", "AAC block", 2]]) {
    const { items } = await search(q);
    const matches = items.filter(item => item.aliases.includes(q));
    assert.equal(matches.length, count);
    assert.ok(matches.every(item => item.name === name));
  }
});
