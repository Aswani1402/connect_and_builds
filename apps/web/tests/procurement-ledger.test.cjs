const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Module = require("node:module");
const ts = require("typescript");
const WEB = path.resolve(__dirname, "..");
process.env.JWT_SECRET_KEY = "disposable_ledger_contract_secret_32_chars";

function loadTS(relative) {
  const file = path.join(WEB, relative);
  const source = fs.readFileSync(file, "utf8");
  const code = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText;
  const mod = new Module(file, module);
  mod.filename = file;
  mod.paths = Module._nodeModulePaths(path.dirname(file));
  mod._compile(code, file);
  return mod.exports;
}

let auth, sqlClient, mockResultOverride, failQuery = false;
const calls = [];
const original = Module._load;
const lib = loadTS("src/lib/procurement-ledger.ts");
let queryLib;
const roles = {
  buyer: "builder", viewer: "builder", approver: "builder", vendor: "vendor", admin: "admin",
};
Module._load = function(request, parent, isMain) {
  if (request === "@/lib/procurement-ledger" || request === "./procurement-ledger") return lib;
  if (request === "@/lib/procurement-ledger-query") return queryLib;
  if (request === "@/lib/server-auth") return auth;
  if (request === "@/lib/neon") return {
    sqlOne: async (query, params) => {
      if (sqlClient) return (await sqlClient.query(query, params)).rows[0] || null;
      if (query.includes("from users u join organizations o")) {
        const role = params[0];
        return roles[role] ? { id: role, email: role + "@example.test", role,
          org_type: roles[role], org_id: role === "buyer" || role === "viewer" ? "org_a" : "org_" + role,
          token_version: 0 } : null;
      }
      calls.push({ query, params });
      if (failQuery) throw Error("test db failure");
      if (mockResultOverride) return mockResultOverride;
      return { total: 0, rows: [], projects: [], vendors: [], totals: Object.fromEntries(lib.LEDGER_MONEY_FIELDS.map(key => [key,"0"])) };
    },
  };
  return original(request, parent, isMain);
};
queryLib = loadTS("src/lib/procurement-ledger-query.ts");
auth = loadTS("src/lib/server-auth.ts");
const route = loadTS("src/app/api/v1/procurement/ledger/route.ts");
Module._load = original;

function sign(role = "buyer", overrides = {}) {
  return auth.signToken({ sub: role, role, tv: 0, ...overrides });
}
function get(search = "", token = sign()) {
  return route.GET(new Request("http://localhost/api/v1/procurement/ledger?" + search,
    { headers: token ? { authorization: "Bearer " + token } : {} }));
}

test("entry point refuses absent/stale/foreign sessions and non-builder roles; viewer can read", async () => {
  calls.length = 0;
  assert.equal((await get("", "")).status, 401);
  assert.equal((await get("", sign("buyer", {tv:1}))).status, 401);
  assert.equal((await get("", sign("buyer", {org_id:"org_other"}))).status, 401);
  assert.equal((await get("", sign("vendor"))).status, 403);
  assert.equal((await get("", sign("admin"))).status, 403);
  assert.deepEqual(calls, []);
  const response = await get("org_id=org_other", sign("viewer"));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(calls[0].params[0], "org_a");
});

test("entry point binds all filters and rejects invalid date/status/page", async () => {
  calls.length = 0;
  for (const params of ["date_from=2026-02-30", "date_from=2026-12-31&date_to=2026-01-01", "status=unknown", "page=0", "format=xml"]) {
    assert.equal((await get(params)).status,400,params);
  }
  assert.deepEqual(calls, []);
  const response = await get("project_id=a%27b&vendor_id=v2&date_from=2026-01-01&date_to=2026-12-31&status=issued&page=2&org_id=other");
  assert.equal(response.status, 200);
  assert.deepEqual(calls[0].params, ["org_a", "a'b", "v2", "2026-01-01", "2026-12-31", "issued", 50, 50]);
  assert.match(calls[0].query, /where po.org_id = \$1/);
  assert.ok(!calls[0].query.includes("a'b"));
  assert.equal((await response.json()).page, 2);
});

test("database unavailable is not reported as empty or zero balance", async () => {
  failQuery = true;
  try { assert.equal((await get()).status, 503); } finally { failQuery = false; }
});

test("Neon JSON text fields are normalized, oversized CSV is rejected rather than truncated", async () => {
  mockResultOverride = { total: "1001", rows: "[]", projects: "[]", vendors: "[]",
    totals: JSON.stringify(Object.fromEntries(lib.LEDGER_MONEY_FIELDS.map(key => [key,"0"]))) };
  try {
    const response = await get();
    assert.equal(response.status,200);
    assert.equal((await response.json()).total,1001);
    assert.equal((await get("format=csv")).status,422);
    assert.deepEqual(calls.at(-1).params.slice(-2),[1000,0]);
  } finally { mockResultOverride = null; }
});

test("precise paise formatting and spreadsheet-safe CSV", () => {
  assert.equal(lib.decimalPaise("900719925474099312"), "9007199254740993.12");
  assert.equal(lib.decimalPaise("1"), "0.01");
  assert.equal(lib.displayPaise("123456789"), "₹12,34,567.89");
  const money = Object.fromEntries(lib.LEDGER_MONEY_FIELDS.map(key => [key, "100"]));
  const csv = lib.ledgerCsv([{...money, total_paise:"500", po_number:"PO-1", po_date:"2026-12-31",
    project_name:'=HYPERLINK("https://example.test","click")', vendor_name:"A,B", status:"issued",
    delivery_status:"pending", expected_delivery_date:null, overdue:false, invoice_count:1,
    pending_invoice_count:0,payment_count:1,grn_count:1,pending_grn_count:0,incomplete_grn_count:0}]);
  assert.match(csv, /"'=HYPERLINK/);
  assert.match(csv, /"A,B"/);
  assert.ok(csv.endsWith("1,0,1,1,0,0\r\n"));
});

const testDb = process.env.LEDGER_TEST_DATABASE_URL;
test("disposable PostgreSQL: actual signed-session route, financial aggregation, filters, isolation, CSV and pagination", {skip: !testDb}, async () => {
  const db = new URL(testDb);
  assert.ok(["localhost","127.0.0.1","[::1]"].includes(db.hostname) && /^\/nb_test_ledger(?:_[a-z0-9]+)?$/.test(db.pathname),
    "Refuse production or non-ledger database");
  const {Client} = require("pg");
  const client = new Client({connectionString:testDb});
  await client.connect();
  sqlClient = client;
  try {
    // Session-local temporary tables; no shared schema mutation.
    await client.query(`
      create temp table organizations (id text, org_type text, name text, is_active bool);
      create temp table users (id text, email text, full_name text, role text, org_id text, token_version int, is_active bool);
      create temp table projects (id text, org_id text, name text);
      create temp table vendors (id text, name text);
      create temp table purchase_orders (id text, po_number text, org_id text, project_id text, vendor_id text,
        status text, delivery_status text, created_at timestamp, expected_delivery_date date, delivery_date date,
        vendor_name text, total_paise bigint);
      create temp table purchase_order_deliveries(purchase_order_id text,org_id text,vendor_id text,status text,expected_delivery_date date);
      create temp table purchase_order_items(id text,purchase_order_id text);
      create temp table goods_receipt_notes(id text,purchase_order_id text,org_id text,exception_status text);
      create temp table goods_receipt_items(grn_id text,purchase_order_item_id text);
      create temp table po_invoices(id text,purchase_order_id text,vendor_id text,status text,amount_paise bigint);
      create temp table po_payments(purchase_order_id text,invoice_id text,amount_paise bigint);
      insert into organizations values ('org_a','builder','A',true), ('org_b','builder','B',true), ('org_v','vendor','V',true);
      insert into users values ('buyer','buyer@example.test','Buyer A','buyer','org_a',0,true),
        ('other','other@example.test','Buyer B','buyer','org_b',0,true),
        ('vendor','vendor@example.test','Vendor','vendor','org_v',0,true);
      insert into projects values ('p1','org_a','First project'),('p2','org_a','Second project'),('pb','org_b','Private project');
      insert into vendors values ('v1','Vendor A'),('v2','Vendor B'),('vb','Private vendor');
      insert into purchase_orders values
        ('a','PO-A','org_a','p1','v1','issued','pending','2026-12-24 20:00','2000-01-01',null,'Vendor A',100000),
        ('b','PO-B','org_a','p2','v2','cancelled','pending','2026-12-24 10:00',null,null,null,200000),
        ('foreign','PO-PRIVATE','org_b','pb','vb','issued','pending','2026-12-24 20:00',null,null,null,999999999);
      insert into po_invoices values
        ('i1','a','v1','approved',60000), ('i2','a','v1','submitted',20000),
        ('i3','a','v1','rejected',5000), ('i4','a','v1','paid',10000),
        ('ib','b','v2','approved',100),('ix','foreign','vb','approved',999999999);
      insert into po_payments values
        ('a','i1',20000), ('a',null,10000), ('a','i2',1000), ('a','i4',12000), ('b',null,1000), ('foreign','ix',999999999);
      insert into purchase_order_items values ('line','a'),('foreignline','foreign');
      insert into goods_receipt_notes values ('g1','a','org_a','pending'),('g2','a','org_a','none'),('gf','foreign','org_b','none');
      insert into goods_receipt_items values ('g1','line'),('g2','foreignline'),('gf','foreignline');
    `);
    assert.equal((await get("", sign("vendor"))).status,403);
    const res = await get("org_id=org_b");
    assert.equal(res.status,200);
    const data = await res.json();
    assert.equal(data.total,2);
    assert.deepEqual(data.rows.map(row => row.po_number),["PO-A","PO-B"]);
    assert.equal(data.rows[0].po_date,"2026-12-25");
    assert.equal(data.rows[0].invoiced_paise,"90000");
    assert.equal(data.rows[0].paid_paise,"43000");
    assert.equal(data.rows[0].approved_invoiced_paise,"70000");
    assert.equal(data.rows[0].approved_outstanding_paise,"40000"); // overpayment of i4 cannot reduce i1
    assert.equal(data.rows[0].unallocated_paid_paise,"10000");
    assert.equal(data.rows[0].order_remaining_paise,"57000");
    assert.equal(data.rows[0].grn_count,1);
    assert.equal(data.rows[0].pending_grn_count,1);
    assert.equal(data.rows[0].incomplete_grn_count,1);
    assert.equal(data.rows[0].overdue,true);
    assert.equal(data.totals.ordered_paise,"100000"); // cancelled PO excluded
    assert.equal(data.totals.approved_outstanding_paise,"40100"); // cancelled PO's actual invoice remains
    assert.equal(data.totals.paid_paise,"44000");
    assert.equal(data.totals.unallocated_paid_paise,"11000");
    assert.equal(data.projects.length,2);
    assert.ok(!JSON.stringify(data).includes("Private"));
    const filtered = await (await get("vendor_id=v1&project_id=p1&date_from=2026-12-25&date_to=2026-12-25&status=issued")).json();
    assert.equal(filtered.total,1);
    assert.equal(filtered.totals.paid_paise,"43000");
    const zero = await (await get("project_id=pb")).json();
    assert.equal(zero.total,0);
    assert.equal(zero.totals.paid_paise,"0");
    const csv = await get("format=csv&project_id=p1");
    assert.equal(csv.status,200);
    assert.match(csv.headers.get("content-type"),/text\/csv/);
    const body = await csv.text();
    assert.match(body,/PO-A/);
    assert.doesNotMatch(body,/PO-B|PRIVATE/);
    await client.query(`insert into purchase_orders
      select 'x'||n, 'EXTRA-'||n,'org_a','p1','v1','issued','pending','2026-12-20 01:00',null,null,null,100
      from generate_series(1,51) n`);
    const page2 = await (await get("page=2")).json();
    assert.equal(page2.total,53);
    assert.equal(page2.rows.length,3);
    assert.equal(page2.totals.ordered_paise,"105100");
  } finally { sqlClient = null; await client.end(); }
});

test("builder dashboard links real ledger page and PO detail scoped to loaded order list", () => {
  const dashboard = fs.readFileSync(path.join(WEB, "src/app/portal/builder/page.tsx"),"utf8");
  const page = fs.readFileSync(path.join(WEB, "src/app/portal/builder/ledger/page.tsx"),"utf8");
  assert.match(dashboard,/href="\/portal\/builder\/ledger"/);
  assert.match(dashboard,/pos.some\(\(po\) => po.id === openPo\)/);
  assert.match(page,/Download filtered CSV/);
  assert.match(page,/Approved invoice outstanding/);
  assert.match(page,/AbortController/);
});
