const { test, beforeEach, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");
const crypto = require("node:crypto");

const root = path.resolve(__dirname, "..");
const compiled = fs.mkdtempSync(path.join(os.tmpdir(), "nb-admin-routes-"));
process.env.JWT_SECRET_KEY = "admin_routes_isolated_test_secret_minimum_32";
process.env.SECRET_KEY = process.env.JWT_SECRET_KEY;

const options = {
  target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
  moduleResolution: ts.ModuleResolutionKind.NodeJs, esModuleInterop: true,
  resolveJsonModule: true, skipLibCheck: true, strict: false,
  baseUrl: root, rootDir: path.join(root, "src"), outDir: compiled,
  paths: { "@/*": ["src/*"] },
};
const program = ts.createProgram([path.join(root, "src/app/api/v1/[...path]/route.ts")], options);
const emitted = program.emit();
assert.deepEqual(ts.getPreEmitDiagnostics(program).concat(emitted.diagnostics).map(d => ts.flattenDiagnosticMessageText(d.messageText, "\n")), []);

const users = [
  { id: "admin_test", role: "admin", org_type: "admin", org_id: "org_admin", token_version: 0 },
  { id: "buyer_test", role: "buyer", org_type: "builder", org_id: "org_builder", token_version: 0 },
  { id: "vendor_test", role: "vendor_admin", org_type: "vendor", org_id: "org_vendor", token_version: 0 },
  { id: "forged_admin", role: "admin", org_type: "builder", org_id: "org_builder", token_version: 0 },
];

const reqRecord = {
  id: "req_test", requirement_code: "REQ-20261201-001", title: "Test requirement", description: "Cement",
  status: "submitted", org_id: "org_builder", org_name: "Test Builder", project_id: "prj_test",
  delivery_address: "Test Street", delivery_date: "2026-12-31", created_at: "2026-12-01T10:00:00Z",
  contact_name: "Test Contact", contact_phone: "0000000000",
};
const reviewable = ["needs_verification", "candidate"];
let state;
let actualPg;
beforeEach(() => {
  state = {
    calls: [], events: [], aliases: [], race: false, failAudit: false,
    mappings: [
      { id: "source_alias", source_record_type: "material_alias_candidate", source_record_key: "family1", canonical_entity_type: "material", canonical_entity_id: "mat_test", mapping_status: "candidate", notes: JSON.stringify({ alias_name: "OPC cement", locale: "en", source_url: "https://example.invalid/evidence" }), updated_at: "2026-12-01T10:00:00.123456", updated_at_version: "2026-12-01 10:00:00.123456" },
      { id: "source_brand", source_record_type: "brand_candidate", source_record_key: "brand1", canonical_entity_type: "brand", canonical_entity_id: "brd_test", mapping_status: "candidate", notes: "unstructured evidence", updated_at: "2026-12-01T10:00:00Z", updated_at_version: "2026-12-01 10:00:00" },
      { id: "source_mapped", source_record_type: "material", canonical_entity_id: "mat_test", mapping_status: "mapped" },
      { id: "source_approved", source_record_type: "material_alias_candidate", canonical_entity_id: "mat_test", mapping_status: "approved" },
    ],
    submissions: [
      { id: "submission_1", batch_id: "batch_1", source_content_base64: Buffer.from("test source data").toString("base64") },
      { id: "submission_2", batch_id: "batch_2", source_content_base64: Buffer.from("different source data").toString("base64") },
    ],
    batches: [
      { id: "batch_1", filename: "vendor.csv", storage_key: "private-test", storage_content_type: "text/csv" },
      { id: "batch_2", filename: "other.csv", storage_key: "private-test2", storage_content_type: "text/csv" },
    ],
  };
});
const eligible = () => state.mappings.filter(m => reviewable.includes(m.mapping_status));

async function query(raw, params = []) {
  if (actualPg) return (await actualPg.query(raw, params)).rows;
  const q = raw.toLowerCase().replace(/\s+/g, " ").trim();
  state.calls.push([q, params]);
  if (q.includes("from users u join organizations o")) return users.filter(u => u.id === params[0]);
  if (q.includes("from requirements r left join organizations o")) {
    assert.doesNotMatch(q, /select \*|r\.\*|o\.\*/);
    assert.match(q, /contact_name, r\.contact_phone/);
    if (q.includes("where r.id")) return [reqRecord.id, reqRecord.requirement_code].includes(params[0]) ? [reqRecord] : [];
    assert.match(q, /limit \$1/);
    return [reqRecord];
  }
  if (q.startsWith("select (select count")) {
    return [{ materials: 1, source_mappings_total: state.mappings.length, review_queue_total: eligible().length, approved_review_mappings: state.mappings.filter(m => m.mapping_status === "approved").length }];
  }
  if (q.includes("group by source_record_type")) {
    assert.match(q, /mapping_status not in/);
    return eligible().map(m => ({ key: m.source_record_type, count: "1" }));
  }
  if (q.includes("group by mapping_status")) return [{ key: "candidate", count: String(eligible().length) }];
  if (q.includes("from catalogue_source_mappings where mapping_status not in") && q.includes("limit $1")) {
    return eligible().slice(0, params[0]).map(m => ({ ...m }));
  }
  if (q.startsWith("select id, source_record_type, canonical_entity_id")) return state.mappings.filter(m => m.id === params[0]).map(m => ({ ...m }));
  if (q === "select id from materials where id = $1") return params[0] === "mat_test" ? [{ id: params[0] }] : [];
  if (q.startsWith("with updated as ( update catalogue_source_mappings")) {
    assert.match(q, /mapping_status = \$4::text and notes is not distinct from \$5::text/);
    assert.match(q, /updated_at::text = \$6::text/);
    assert.match(q, /from updated u where u.mapping_status = 'approved'/);
    assert.match(q, /on conflict \(material_id, alias_name\) do nothing/);
    assert.match(q, /insert into audit_logs/);
    assert.match(q, /from updated u returning id/);
    assert.match(q, /from updated u cross join logged/);
    const mapping = state.mappings.find(m => m.id === params[0]);
    if (!mapping || state.race || mapping.mapping_status !== params[3] || mapping.notes !== params[4] || mapping.updated_at_version !== params[5]) return [];
    if (state.failAudit) throw new Error("injected failed statement");
    mapping.mapping_status = params[1]; mapping.notes = params[2];
    if (params[1] === "approved" && !state.aliases.some(a => a.name.toLowerCase() === params[9].toLowerCase())) {
      state.aliases.push({ material: params[6], name: params[9], locale: params[10] });
    }
    state.events.push({ action: params[14], by: params[13], details: JSON.parse(params[15]) });
    return [{ ...mapping }];
  }
  if (q.includes("from catalogue_submissions where id = $1")) return state.submissions.filter(s => s.id === params[0]);
  if (q.includes("from catalogue_submissions where batch_id = $1")) return state.submissions.filter(s => s.batch_id === params[0]);
  if (q.includes("from vendor_import_batches where id = $1")) return state.batches.filter(b => b.id === params[0]);
  throw new Error("Unexpected SQL in admin routes test: " + q.slice(0, 280));
}

const realNeon = require(path.join(compiled, "lib/neon.js"));
const mockNeon = { ...realNeon, dbConfigured: () => true, sql: query, sqlOne: async (...args) => (await query(...args))[0] || null };
const original = Module._load;
Module._load = function(request, parent, isMain) {
  if (request === "@/lib/neon") return mockNeon;
  if (request.startsWith("@/lib/")) {
    const compiledFile = path.join(compiled, request.slice(2) + ".js");
    if (fs.existsSync(compiledFile)) return require(compiledFile);
  }
  if (request === "next/server") return { NextRequest: Request, NextResponse: { json: (body, init) => Response.json(body, init) } };
  return original.apply(this, arguments);
};
const auth = require(path.join(compiled, "lib/server-auth.js"));
const route = require(path.join(compiled, "app/api/v1/[...path]/route.js"));
after(() => { Module._load = original; fs.rmSync(compiled, { recursive: true, force: true }); });
const token = (user) => auth.signToken({ sub: user.id, org_id: user.org_id, role: user.role, tv: 0 });
async function call(method, url, { user = users[0], body } = {}) {
  const u = new URL(url, "http://localhost/");
  const headers = user ? { Authorization: "Bearer " + token(user), "content-type": "application/json" } : {};
  return route[method](new Request(u, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) }), {
    params: Promise.resolve({ path: u.pathname.split("/").slice(3) }),
  });
}
const transition = (id, body, user = users[0]) => call("POST", "/api/v1/admin/catalogue/review/source-mappings/" + id + "/transition", { body, user });

test("admin catchall requirements list and detail use admin-only explicit record contract", async () => {
  for (const user of [null, users[1], users[2], users[3]]) {
    const expected = user && user !== users[3] ? 403 : 401;
    assert.equal((await call("GET", "/api/v1/admin/requirements", { user })).status, expected);
    assert.equal((await call("GET", "/api/v1/admin/requirements/req_test", { user })).status, expected);
  }
  assert.ok(state.calls.every(([q]) => q.includes("from users")));
  const list = await call("GET", "/api/v1/admin/requirements?limit=10");
  assert.equal(list.status, 200);
  assert.deepEqual(await list.json(), { requirements: [reqRecord] });
  for (const id of [reqRecord.id, reqRecord.requirement_code]) assert.deepEqual(await (await call("GET", "/api/v1/admin/requirements/" + id)).json(), reqRecord);
  assert.equal((await call("GET", "/api/v1/admin/requirements/missing")).status, 404);
  assert.equal((await call("GET", "/api/v1/admin/requirements?limit=501")).status, 422);
});

test("review queue filters terminal records and is not visible to builders", async () => {
  assert.equal((await call("GET", "/api/v1/admin/catalogue/review", { user: users[1] })).status, 403);
  const r = await call("GET", "/api/v1/admin/catalogue/review?limit=1");
  assert.equal(r.status, 200);
  const data = await r.json();
  assert.equal(data.counts.review_queue_total, 2);
  assert.equal(data.review_items.length, 1);
  assert.equal(data.review_items[0].id, "source_alias");
  assert.equal(data.review_counts_by_status.candidate, 2);
  assert.equal((await call("GET", "/api/v1/admin/catalogue/review?limit=0")).status, 422);
});

test("alias approval is atomic with audit, preserves evidence, rejects repeat and invalid actions", async () => {
  assert.equal((await transition("source_alias", { action: "approve" }, users[1])).status, 403);
  assert.equal((await transition("source_alias", { action: "invent" })).status, 400);
  assert.equal((await transition("source_alias", { action: "reject", reason: "  " })).status, 400);
  assert.equal((await transition("source_brand", { action: "approve" })).status, 400);
  assert.equal((await transition("source_mapped", { action: "approve" })).status, 400);
  assert.equal((await transition("source_approved", { action: "approve" })).status, 409);
  assert.equal((await transition("missing", { action: "approve" })).status, 404);
  assert.deepEqual(state.events, []);
  const res = await transition("source_alias", { action: "approve", reason: "Catalogue evidence reviewed" });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).mapping_status, "approved");
  assert.deepEqual(state.aliases, [{ material: "mat_test", name: "OPC cement", locale: "en" }]);
  assert.equal(state.events[0].action, "CATALOGUE_REVIEW_APPROVED");
  assert.equal(state.events[0].by, "admin_test");
  const notes = JSON.parse(state.mappings[0].notes);
  assert.equal(notes.source_url, "https://example.invalid/evidence");
  assert.equal(notes.admin_review.by, "admin_test");
  assert.equal((await transition("source_alias", { action: "approve" })).status, 409);
  assert.equal(state.events.length, 1);
});

test("request information and rejection do not create aliases, and stale or failed writes do not report success", async () => {
  const req = await transition("source_brand", { action: "request_verification", reason: "Primary source required" });
  assert.equal(req.status, 200);
  assert.equal((await req.json()).mapping_status, "needs_verification");
  assert.equal(JSON.parse(state.mappings[1].notes).raw_notes, "unstructured evidence");
  assert.equal(state.events[0].action, "CATALOGUE_REVIEW_REQUESTED_VERIFICATION");
  const reject = await transition("source_brand", { action: "reject", reason: "Insufficient evidence" });
  assert.equal(reject.status, 200);
  assert.equal((await reject.json()).mapping_status, "rejected");
  assert.deepEqual(state.aliases, []);
  state.race = true;
  assert.equal((await transition("source_alias", { action: "approve" })).status, 409);
  state.race = false;
  state.failAudit = true;
  assert.equal((await transition("source_alias", { action: "approve" })).status, 500);
  assert.equal(state.mappings[0].mapping_status, "candidate");
  assert.deepEqual(state.aliases, []);
  assert.equal(state.events.length, 2);
});

test("admin source downloads resolve submission ID into batch, validate signature, expiry and scope", async () => {
  const base = "/api/v1/admin/catalogue/submissions/submission_1";
  const linkR = await call("GET", base + "/source-download-url");
  assert.equal(linkR.status, 200);
  const { url } = await linkR.json();
  assert.ok(url.startsWith(base + "/source-file?t="));
  const signedToken = new URL(url, "http://localhost").searchParams.get("t");
  const payload = JSON.parse(Buffer.from(signedToken.split(".")[0], "base64url").toString());
  assert.equal(payload.bid, "batch_1");
  const dl = await call("GET", url);
  assert.equal(dl.status, 200);
  assert.equal(await dl.text(), "test source data");
  assert.match(dl.headers.get("content-disposition"), /vendor\.csv/);
  assert.equal(dl.headers.get("cache-control"), "private, no-store");
  assert.equal((await call("GET", base + "/source-file")).status, 200);
  for (const user of [users[1], users[2], null]) assert.equal((await call("GET", url, { user })).status, user ? 403 : 401);
  const bad = (value) => call("GET", base + "/source-file?t=" + encodeURIComponent(value));
  const tampered = signedToken.slice(0, -1) + (signedToken.endsWith("A") ? "B" : "A");
  assert.equal((await bad(tampered)).status, 403);
  assert.equal((await call("GET", url.replace("submission_1", "submission_2"))).status, 403);
  assert.equal((await call("GET", url.replace("submission_1", "missing"))).status, 404);
  function reSign(overrides) {
    const data = Buffer.from(JSON.stringify({ ...payload, ...overrides })).toString("base64url");
    return data + "." + crypto.createHmac("sha256", auth.getJwtSigningSecret()).update("catalogue-source:" + data).digest("base64url");
  }
  assert.equal((await bad(reSign({ exp: 1 }))).status, 403);
  assert.equal((await bad(reSign({ sc: "vendor" }))).status, 403);
});

test("builder login links use the existing auth route and fixed same-site return paths", () => {
  const detail = fs.readFileSync(path.join(root, "src/app/portal/builder/rfqs/[id]/page.tsx"), "utf8");
  const favourites = fs.readFileSync(path.join(root, "src/app/portal/builder/favourites/page.tsx"), "utf8");
  assert.ok(detail.includes("/auth?role=builder&mode=login&next="));
  assert.ok(detail.includes("encodeURIComponent(rfqId)"));
  assert.ok(favourites.includes("/auth?role=builder&mode=login&next=%2Fportal%2Fbuilder%2Ffavourites"));
  assert.ok(fs.existsSync(path.join(root, "src/app/auth/page.tsx")));
  assert.doesNotMatch(detail + favourites, /["']\/login\?/);
});

// Optional real PostgreSQL proof, restricted to disposable loopback test databases.
const pgUrl = process.env.ADMIN_ROUTES_TEST_DATABASE_URL;
test("PostgreSQL routes: real atomic transition, rollback, concurrent stale review, and downloads", { skip: !pgUrl }, async () => {
  const url = new URL(pgUrl);
  assert.ok(["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname), "Only loopback PostgreSQL is allowed");
  assert.match(decodeURIComponent(url.pathname), /^\/(?:nb_test_|cb_test_)[a-zA-Z0-9_]+$/, "Use a named disposable test database");
  const { Client } = require("pg");
  const client = new Client({ connectionString: pgUrl });
  await client.connect();
  const schema = "stage6_test_" + crypto.randomBytes(6).toString("hex");
  try {
    await client.query(`create schema ${schema}; set search_path to ${schema}`);
    await client.query(`
      create table organizations (id varchar(32) primary key, name text, org_type text, is_active boolean default true);
      create table users (id varchar(32) primary key, org_id varchar(32), email text, full_name text, role text, token_version int default 0, is_active boolean default true);
      create table requirements (id varchar(32) primary key, requirement_code varchar(64), title text, instructions text, status text, org_id varchar(32),
        project_id varchar(32), delivery_address text, delivery_date date, created_at timestamp, contact_name text, contact_phone text);
      create table materials (id varchar(32) primary key, is_active boolean);
      create table material_categories (id varchar(32) primary key);
      create table material_subcategories (id varchar(32) primary key);
      create table catalogue_brands (id varchar(32) primary key, verification_status text);
      create table catalogue_products (id varchar(32) primary key, verification_status text);
      create table catalogue_product_variants (id varchar(32) primary key);
      create table catalogue_orderable_variants (id varchar(32) primary key, is_orderable boolean);
      create table catalogue_source_mappings (id varchar(32) primary key, source_record_type varchar(100), source_record_key varchar(255),
        canonical_entity_type varchar(100), canonical_entity_id varchar(32), mapping_status varchar(50), notes text, updated_at timestamp not null default now());
      create table material_aliases (id varchar(32) primary key, material_id varchar(32) references materials(id), alias_name varchar(255), locale varchar(16), created_at timestamp, updated_at timestamp, unique(material_id, alias_name));
      create table audit_logs (id varchar(32) primary key, org_id varchar(32), user_id varchar(32), action varchar(100), entity_type varchar(100), entity_id varchar(64), details text, ip_address varchar(50), created_at timestamp);
      create table vendor_import_batches (id varchar(32) primary key, filename text, storage_key text, storage_content_type text);
      create table catalogue_submissions (id varchar(32) primary key, batch_id varchar(32) unique references vendor_import_batches(id), source_content_base64 text);
      insert into organizations(id,name,org_type) values ('org_admin','Test Admin','admin'), ('org_builder','Test Builder','builder');
      insert into users(id,org_id,role) values ('admin_test','org_admin','admin'), ('buyer_test','org_builder','buyer');
      insert into requirements values ('req_test','REQ-20261201-001','Test requirement','Cement','submitted','org_builder','prj_test','Test Street','2026-12-31','2026-12-01 10:00:00','Test Contact','0000000000');
      insert into materials values ('mat_test',true);
      insert into catalogue_source_mappings(id,source_record_type,source_record_key,canonical_entity_type,canonical_entity_id,mapping_status,notes,updated_at) values
        ('source_alias','material_alias_candidate','alias1','material','mat_test','candidate','{"alias_name":"OPC cement","locale":"en"}','2026-12-01 10:00:00.123456'),
        ('source_rollback','material_alias_candidate','alias2','material','mat_test','candidate','{"alias_name":"Rollback alias"}','2026-12-01 10:00:00.654321'),
        ('source_dup','material_alias_candidate','alias3','material','mat_test','candidate','{"alias_name":"opc CEMENT"}','2026-12-01 10:00:00.234567'),
        ('source_race','material_alias_candidate','alias4','material','mat_test','candidate','{"alias_name":"Race alias"}','2026-12-01 10:00:00.234567');
      insert into vendor_import_batches values ('batch_1','vendor.csv','private-test','text/csv');
      insert into catalogue_submissions values ('submission_1','batch_1','dGVzdCBzb3VyY2UgZGF0YQ==');
    `);
    actualPg = client;
    const list = await call("GET", "/api/v1/admin/requirements?limit=1");
    assert.equal(list.status, 200);
    assert.equal((await list.json()).requirements[0].delivery_date, "2026-12-31");
    const queue = await call("GET", "/api/v1/admin/catalogue/review?limit=2");
    assert.equal(queue.status, 200);
    assert.equal((await queue.json()).counts.review_queue_total, 4);
    const approved = await transition("source_alias", { action: "approve" });
    assert.equal(approved.status, 200);
    assert.equal((await approved.json()).mapping_status, "approved");
    assert.equal((await transition("source_dup", { action: "approve" })).status, 200);
    assert.equal((await client.query("select count(*)::int c from material_aliases")).rows[0].c, 1);
    assert.equal((await client.query("select count(*)::int c from audit_logs")).rows[0].c, 2);

    await client.query(`alter table audit_logs add constraint inject_failure check (entity_id <> 'source_rollback')`);
    assert.equal((await transition("source_rollback", { action: "approve" })).status, 500);
    assert.equal((await client.query("select mapping_status from catalogue_source_mappings where id = 'source_rollback'")).rows[0].mapping_status, "candidate");
    assert.equal((await client.query("select count(*)::int c from material_aliases")).rows[0].c, 1);

    const simultaneous = await Promise.all([
      transition("source_race", { action: "approve" }),
      transition("source_race", { action: "reject", reason: "Test" }),
    ]);
    assert.deepEqual(simultaneous.map(r => r.status).sort(), [200, 409]);
    assert.equal((await client.query("select count(*)::int c from audit_logs where entity_id = 'source_race'")).rows[0].c, 1);

    const link = await call("GET", "/api/v1/admin/catalogue/submissions/submission_1/source-download-url");
    assert.equal(link.status, 200);
    const file = await call("GET", (await link.json()).url);
    assert.equal(file.status, 200);
    assert.equal(await file.text(), "test source data");
  } finally {
    actualPg = undefined;
    await client.query(`drop schema if exists ${schema} cascade`);
    await client.end();
  }
});
