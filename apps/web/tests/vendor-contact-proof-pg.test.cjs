const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { test } = require("node:test");
const { Client } = require("pg");

// Explicitly opt in with an isolated loopback PostgreSQL test server.
// Never fall back to the application's DATABASE_URL or production configuration.
const port = Number(process.env.CB_VENDOR_PROOF_TEST_PORT || 0);
test("shared vendor proof predicates on disposable PostgreSQL", { skip: !port }, async () => {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const client = new Client({ host: "127.0.0.1", port, database: "postgres", user: "cbtest", ssl: false, connectionTimeoutMillis: 3000 });
  await client.connect();
  try {
    await client.query("begin");
    await client.query(`
      create temporary table vendors (id text primary key, phone text, is_verified boolean default false, verification_status text default 'unverified');
      create temporary table vendor_phone_confirmations (
        vendor_id text, phone_normalized text, status text, confirmed_after_call boolean,
        invalidated_at timestamptz, created_at timestamptz default now()
      );
      create temporary table whatsapp_otps (
        purpose text, phone text, delivery_status text, consumed_at timestamptz, provider_message_id text
      );
      insert into vendors (id,phone) values
       ('builder','+91 9842100001'),('owner','9842100002'),('stale','9842100003'),
       ('local_mock','9842100004'),('uncalled','9842100005'),('invalidated','9842100006'),
       ('other_vendor','9842100007'),('short','12345'),('failed','9842100008'),('missing_id','9842100009');
      insert into vendor_phone_confirmations (vendor_id,phone_normalized,status,confirmed_after_call,invalidated_at) values
       ('builder','0091 98421-00001','confirmed',true,null),
       ('stale','9842100999','confirmed',true,null),
       ('uncalled','9842100005','confirmed',false,null),
       ('invalidated','9842100006','confirmed',true,now()),
       ('short','12345','confirmed',true,null);
      insert into whatsapp_otps (purpose,phone,delivery_status,consumed_at,provider_message_id) values
       ('vendor_verify:owner','+919842100002','verified',now(),'wamid.provider-sandbox-test'),
       ('vendor_verify:local_mock','+919842100004','verified',now(),'wamid.mock.sample'),
       ('phone_verification','+919842100007','verified',now(),'wamid.generic'),
       ('vendor_verify:failed','+919842100008','failed',now(),'wamid.failed'),
       ('vendor_verify:missing_id','+919842100009','verified',now(),null);
    `);
    const source = fs.readFileSync(path.join(__dirname, "../src/lib/public-vendor.ts"), "utf8");
    const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } });
    const exports = {};
    const sql = async (query, params) => (await client.query(query, params)).rows;
    new Function("require", "exports", compiled.outputText)((name) => {
      if (name === "@/lib/neon") return { sql };
      throw new Error("Unexpected module " + name);
    }, exports);
    const { loadVendorContactProofs, serializePublicVendorMatch } = exports;
    const all = (await client.query("select id from vendors")).rows.map(r => r.id);
    const proofs = await loadVendorContactProofs(all);
    const verified = proofs.filter(p => serializePublicVendorMatch(p).display_verified).map(p => p.id).sort();
    assert.deepEqual(verified, ["builder", "owner"]);
    // A valid proof is for the current number only.
    await client.query("update vendors set phone='9842111111' where id in ('builder','owner')");
    const changed = await loadVendorContactProofs(["builder", "owner"]);
    assert.ok(changed.every(p => !serializePublicVendorMatch(p).display_verified));
    await client.query("rollback");
  } finally {
    await client.end();
  }
});
