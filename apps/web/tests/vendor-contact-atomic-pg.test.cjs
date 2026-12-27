const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");
const ts = require("typescript");
const { test } = require("node:test");
const { Client } = require("pg");

const port = Number(process.env.CB_VENDOR_PROOF_TEST_PORT || 0);
const root = path.join(__dirname, "../src");
function compile(source) {
  return ts.transpileModule(source, { compilerOptions: {
    module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true,
  }}).outputText;
}

test("real PostgreSQL atomically saves and invalidates vendor contact proof", { skip: !port }, async () => {
  assert.ok(Number.isInteger(port) && port >= 1024 && port <= 65535);
  const schema = "cb_contact_test_" + crypto.randomBytes(5).toString("hex");
  const client = new Client({ host: "127.0.0.1", port, database: "postgres", user: "cbtest", ssl: false, connectionTimeoutMillis: 3000 });
  await client.connect();
  const previous = process.env.DATABASE_URL;
  process.env.DATABASE_URL = `postgresql://cbtest@127.0.0.1:${port}/postgres?sslmode=disable&options=-csearch_path%3D${schema}`;
  try {
    await client.query(`create schema ${schema}; set search_path=${schema}`);
    await client.query(`
      create table vendors (
        id text primary key, name text, org_id text, contact_person text, phone text,
        is_verified boolean not null default false, verification_status text not null default 'unverified',
        is_active boolean not null default true, is_public_directory boolean not null default true,
        whatsapp_opt_in boolean not null default false, gstin text, claimed_by_user_id text,
        claimed_at timestamptz, updated_at timestamptz default now()
      );
      create table builder_vendor_favourites (
        id text primary key, org_id text, builder_user_id text, vendor_id text,
        is_favourite boolean, phone_confirmed_status text, confirmed_phone text, confirmed_phone_normalized text,
        phone_confirmed_at timestamptz, reported_material_ids_json text, reported_material_names_json text,
        notes text, created_at timestamptz, updated_at timestamptz, unique(org_id,builder_user_id,vendor_id)
      );
      create table vendor_phone_confirmations (
        id text primary key, vendor_id text, builder_user_id text, org_id text, phone_number text, phone_normalized text,
        status text, confirmed_after_call boolean, materials_confirmed_json text, notes text,
        invalidated_at timestamptz, invalidation_reason text, created_at timestamptz, updated_at timestamptz
      );
      create unique index active_proof on vendor_phone_confirmations(builder_user_id,vendor_id,phone_normalized) where status='confirmed';
      create table whatsapp_otps (purpose text, phone text, provider_message_id text,
        delivery_status text, consumed_at timestamptz, updated_at timestamptz default now());
      create table whatsapp_consents (vendor_id text, status text, revoked_at timestamptz, updated_at timestamptz);
      create table vendor_verifications (id text, vendor_id text, status text, document_type text, document_url text,
        requested_by text, reviewer_notes text, created_at timestamptz, updated_at timestamptz);
      insert into vendors (id,name,org_id,phone,whatsapp_opt_in) values
        ('v','Test vendor','vendor_org','9842100001',true),
        ('claim','Unclaimed',null,'9842100001',false),
        ('quote','Quote vendor',null,'9842100001',false);
      insert into whatsapp_otps (purpose,phone,provider_message_id,delivery_status,consumed_at)
        values ('vendor_verify:v','+919842100001','wamid.test-accepted','verified',now());
      insert into whatsapp_consents (vendor_id,status) values ('v','granted');
    `);
    // Execute the production transaction adapter and exact route operation bodies.
    // Only authentication, audit and response serialization are replaced here.
    const neon = {};
    new Function("require", "exports", compile(fs.readFileSync(path.join(root,"lib/neon.ts"), "utf8")))(require, neon);
    const proof = {};
    new Function("require", "exports", compile(fs.readFileSync(path.join(root,"lib/public-vendor.ts"), "utf8")))(
      name => name === "@/lib/neon" ? neon : require(name), proof);
    const route = fs.readFileSync(path.join(root,"app/api/v1/[...path]/route.ts"),"utf8");
    const cut = (from,to) => route.slice(route.indexOf(from),route.indexOf(to,route.indexOf(from)));
    const pieces = [
      cut("function normalizePhone10(", "async function getBuilderFavouriteForVendor"),
      cut("async function upsertBuilderFavourite(", "async function deleteBuilderFavourite"),
      cut("const VENDOR_EDITABLE_COLUMNS", "async function submitVendorVerification"),
      "async function captureQuoteIdentity(vendor,isExternalVendor,submitterBusinessName,submitterContactName,submitterPhone,submitterGstin) { const rfq={org_id:'builder_org'}; const authUser={id:'builder'};\n" +
        cut("  // Identity capture / update happens", "  const priorQuote = await sqlOne<any>(") + "\nreturn vendor; }",
    ].join("\n");
    const deps = {
      ...neon, VENDOR_PHONE_OTP_PREFIX:"vendor_verify:",
      fail: (status,message) => { throw Object.assign(new Error(message),{status}); },
      json: data => data, audit: async () => {},
      getVendor: async () => null, isVendor: u => u.role === "vendor",
      findLinkedVendorForUser: u => neon.sqlOne("select * from vendors where org_id=$1",[u.org_id]),
    };
    const f = new Function(...Object.keys(deps), compile(pieces) +
      "\nreturn {upsertBuilderFavourite,updateVendor,claimVendor,captureQuoteIdentity};")(...Object.values(deps));
    const builder = {id:"builder",org_id:"builder_org",role:"buyer"};
    const builder2 = {id:"builder2",org_id:"builder2_org",role:"buyer"};
    const owner = {id:"owner",org_id:"vendor_org",role:"vendor"};
    const A="9842100001", B="9842100002";
    const body = (vendor_id,phone_snapshot,notes) => ({vendor_id,phone_snapshot,confirm_phone:true,
      phone_valid:true,phone_confirmation_submitted:true,reported_material_names:["Cement"],notes});
    const one = async (query,params=[]) => (await client.query(query,params)).rows[0];

    await f.upsertBuilderFavourite(builder,body("v",A,"private note"));
    assert.equal((await one("select phone_confirmed_status from builder_vendor_favourites where vendor_id='v'")).phone_confirmed_status,"confirmed");
    assert.equal((await one("select status from vendor_phone_confirmations where vendor_id='v'")).status,"confirmed");
    await client.query(`
      create function fail_contact_insert() returns trigger language plpgsql as $$ begin
        if new.notes='FAIL' then raise exception 'synthetic proof insert failure'; end if; return new; end $$;
      create trigger fail_contact_before_insert before insert on vendor_phone_confirmations for each row execute function fail_contact_insert();
      create function fail_contact_update() returns trigger language plpgsql as $$ begin
        if new.status='reported_incorrect' then raise exception 'synthetic invalidation failure'; end if; return new; end $$;
      create trigger fail_contact_before_update before update on vendor_phone_confirmations for each row execute function fail_contact_update();
    `);
    await assert.rejects(f.upsertBuilderFavourite(builder2,body("v",A,"FAIL")), /synthetic proof insert failure/);
    assert.equal((await one("select count(*)::int c from builder_vendor_favourites where builder_user_id='builder2'")).c,0);
    await assert.rejects(f.updateVendor(owner,"v",{phone:B}), /synthetic invalidation failure/);
    assert.equal((await one("select phone from vendors where id='v'")).phone,A);
    assert.equal((await one("select delivery_status from whatsapp_otps where purpose='vendor_verify:v'")).delivery_status,"verified");
    assert.equal((await one("select status from whatsapp_consents where vendor_id='v'")).status,"granted");
    await client.query("drop trigger fail_contact_before_update on vendor_phone_confirmations");
    await f.updateVendor(owner,"v",{phone:B});
    await assert.rejects(f.upsertBuilderFavourite(builder2,body("v",A,"stale")), e=>e.status===409);
    await f.updateVendor(owner,"v",{phone:A});
    const saved=await one("select phone_confirmed_status,notes from builder_vendor_favourites where vendor_id='v'");
    assert.deepEqual(saved,{phone_confirmed_status:"invalid",notes:"private note"});
    assert.equal((await one("select delivery_status from whatsapp_otps where purpose='vendor_verify:v'")).delivery_status,"invalidated");
    assert.equal((await one("select status from whatsapp_consents where vendor_id='v'")).status,"revoked");
    assert.equal(proof.serializePublicVendorMatch((await neon.withSqlTransaction(()=>proof.loadVendorContactProofs(["v"])))[0]).display_verified,false);

    // Concurrent stale confirmation vs phone update: either confirmation arrives
    // first and is invalidated, or waits on the lock and is rejected as stale.
    const concurrent=await Promise.allSettled([
      f.upsertBuilderFavourite(builder2,body("v",A,"racing")),
      f.updateVendor(owner,"v",{phone:B}),
    ]);
    assert.equal(concurrent[1].status,"fulfilled");
    if(concurrent[0].status==="rejected") assert.equal(concurrent[0].reason.status,409);
    assert.equal((await one("select count(*)::int c from vendor_phone_confirmations where vendor_id='v' and status='confirmed'")).c,0);

    await f.upsertBuilderFavourite(builder,body("claim",A,"claim note"));
    await f.claimVendor({id:"claimant",org_id:"claim_org",role:"vendor"},"claim",{contact_person:"Test",phone:B});
    assert.equal((await one("select status from vendor_phone_confirmations where vendor_id='claim'")).status,"reported_incorrect");
    await f.upsertBuilderFavourite(builder,body("quote",A,"quote note"));
    const quote=await one("select * from vendors where id='quote'");
    await f.captureQuoteIdentity(quote,true,"Quote vendor","Test",B,"");
    assert.equal((await one("select status from vendor_phone_confirmations where vendor_id='quote'")).status,"reported_incorrect");
    await f.upsertBuilderFavourite(builder,body("quote",B,"new number"));
    await f.captureQuoteIdentity(await one("select * from vendors where id='quote'"),false,"","",A,"");
    assert.equal((await one("select count(*)::int c from vendor_phone_confirmations where vendor_id='quote' and status='confirmed'")).c,0);
    await client.query("update vendors set is_verified=true,verification_status='verified' where id='quote'");
    await assert.rejects(f.captureQuoteIdentity(await one("select * from vendors where id='quote'"),false,"","",B,""),e=>e.status===409);
    assert.equal((await one("select phone from vendors where id='quote'")).phone,A);
  } finally {
    if(previous===undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL=previous;
    await client.query(`drop schema ${schema} cascade`);
    await client.end();
  }
});
