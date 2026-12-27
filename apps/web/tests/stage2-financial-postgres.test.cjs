/*
 * Opt-in real PostgreSQL regression suite. Supply an EMPTY disposable local
 * DB named nb_test_stage2_*; never run against a deployed database.
 * Exercises the actual Next catchall POST handlers, auth and pg transaction
 * helper (not a simulated lock or SQL mock). Run:
 * CB_FINANCIAL_TEST_DATABASE_URL=postgresql://...@127.0.0.1:15432/nb_test_stage2_atomic node --test tests/stage2-financial-postgres.test.cjs
 */
const { test } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const path = require("node:path");
const ts = require("typescript");
const { Pool } = require("pg");

const url = process.env.CB_FINANCIAL_TEST_DATABASE_URL;
if (!url) {
  test.skip("Stage 2 PostgreSQL transaction regressions (requires disposable CB_FINANCIAL_TEST_DATABASE_URL)", () => {});
} else {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, "127.0.0.1", "Refusing non-loopback transaction test database");
  assert.match(parsed.pathname, /^\/nb_test_stage2_[a-z0-9_]+$/, "Refusing non-disposable transaction test database");
  assert.ok(["postgresql:", "postgres:"].includes(parsed.protocol));
  process.env.DATABASE_URL = url;
  process.env.LOCAL_SQL_ADAPTER = "postgres";
  process.env.JWT_SECRET_KEY = "stage2_disposable_integration_secret_not_for_production";
  process.env.RFQ_INVITE_SECRET = "stage2_disposable_rfq_secret_not_for_production";

  const sourceRoot = path.resolve(__dirname, "../src");
  const origLoad = Module._load;
  Module._load = function(request, parent, isMain) {
    if (request.startsWith("@/")) request = path.join(sourceRoot, request.slice(2));
    return origLoad.call(this, request, parent, isMain);
  };
  const oldTs = Module._extensions[".ts"];
  Module._extensions[".ts"] = (module, filename) => {
    const output = ts.transpileModule(fs.readFileSync(filename, "utf8"), {
      fileName: filename,
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true },
    }).outputText;
    module._compile(output, filename);
  };
  const auth = require("../src/lib/server-auth.ts");
  const neon = require("../src/lib/neon.ts");
  const route = require("../src/app/api/v1/[...path]/route.ts");
  const pool = new Pool({ connectionString: url, max: 3 });

  const schema = `
    create table organizations (id varchar(32) primary key, name text, org_type text, is_active boolean default true);
    create table users (id varchar(32) primary key, email text, full_name text, role text, org_id varchar(32) references organizations, token_version integer default 0, is_active boolean default true);
    create table purchase_orders (id varchar(32) primary key, org_id varchar(32) not null references organizations, vendor_id varchar(32) not null,
      po_number varchar(100) not null unique, status varchar(50) not null, total_paise bigint not null, delivery_status varchar(50) not null default 'pending',
      subtotal_paise bigint not null default 0, tax_paise bigint not null default 0, delivery_paise bigint not null default 0, other_charges_paise bigint not null default 0, revision integer not null default 1,
      delivery_status_updated_at timestamptz, expected_delivery_date date, delivery_date date, delivery_schedule_notes text, notes text,
      acknowledged_at timestamptz, acknowledged_by varchar(32), vendor_accepted_at timestamptz, vendor_rejected_at timestamptz, vendor_rejected_by varchar(32),
      vendor_rejection_reason text, cancelled_at timestamptz, cancellation_reason text,
      updated_at timestamptz default now());
    create table purchase_order_items (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders,
      material_name text not null, quantity bigint not null, unit_price_paise bigint default 10, tax_basis_paise bigint default 0,
      tax_rate_bps integer default 0, tax_paise bigint default 0, total_paise bigint default 0);
    create table purchase_order_revisions (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders, revision_number integer not null,
      status text not null, reason text, snapshot_json text, created_by varchar(32), approved_by varchar(32), approved_at timestamptz,
      created_at timestamptz, updated_at timestamptz, unique(purchase_order_id,revision_number));
    create table goods_receipt_notes (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders,
      org_id varchar(32) not null references organizations, grn_number varchar(100) not null, delivery_challan_no varchar(100), received_date date,
      received_by varchar(32) not null references users, received_at timestamptz not null, notes text, idempotency_key varchar(128),
      exception_status varchar(24) not null default 'none', exception_reason text, exception_reviewed_by varchar(32),
      exception_reviewed_at timestamptz, exception_review_notes text, created_at timestamptz not null, updated_at timestamptz not null);
    create unique index uq_grn_po_number on goods_receipt_notes(purchase_order_id,grn_number);
    create unique index uq_grn_po_idempotency on goods_receipt_notes(purchase_order_id,idempotency_key) where idempotency_key is not null;
    create table goods_receipt_items (id varchar(32) primary key, grn_id varchar(32) not null references goods_receipt_notes,
      purchase_order_item_id varchar(32) not null references purchase_order_items, received_qty bigint not null, accepted_qty bigint not null,
      rejected_qty bigint not null, damaged_qty bigint not null, shortage_qty bigint not null default 0, excess_qty bigint not null default 0, remarks text);
    create table purchase_order_deliveries (id varchar(32) primary key, purchase_order_id varchar(32) not null unique references purchase_orders,
      org_id varchar(32) not null references organizations, vendor_id varchar(32) not null, status text not null, expected_delivery_date date,
      delivered_at timestamptz, dispatched_at timestamptz, tracking_ref text, carrier text, vehicle_notes text,
      last_delivered_quantities_json text, updated_by varchar(32), status_updated_at timestamptz not null, created_at timestamptz not null, updated_at timestamptz not null);
    create table purchase_order_delivery_events (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders,
      delivery_id varchar(32) not null references purchase_order_deliveries, org_id varchar(32) not null, vendor_id varchar(32) not null,
      status text not null, tracking_ref text, carrier text, note text, delivered_quantities_json text, actor_user_id varchar(32), actor_role text, created_at timestamptz not null);
    create table purchase_order_events (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders,
      org_id varchar(32) not null, vendor_id varchar(32) not null, event_type text not null, from_status text, to_status text,
      reason text, payload_json text, actor_user_id varchar(32), actor_role text, created_at timestamptz not null);
    create table document_counters (counter_key text primary key, last_value bigint not null, created_at timestamptz not null, updated_at timestamptz not null);
    create table audit_logs (id varchar(32) primary key, org_id varchar(32), user_id varchar(32), action text, entity_type text, entity_id text,
      details text, ip_address text, created_at timestamptz not null);
    create table integrations (id varchar(32) primary key, org_id varchar(32), is_enabled boolean);
    create table po_invoices (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders,
      vendor_id varchar(32) not null, invoice_number varchar(100) not null, invoice_date date, amount_paise bigint not null, status text not null,
      submitted_by varchar(32), reviewed_by varchar(32), reviewed_at timestamptz, notes text, created_at timestamptz default now(), updated_at timestamptz default now(),
      unique(purchase_order_id,invoice_number));
    create table po_payments (id varchar(32) primary key, purchase_order_id varchar(32) not null references purchase_orders,
      invoice_id varchar(32) references po_invoices, payment_reference varchar(150) not null, payment_mode varchar(50) not null,
      amount_paise bigint not null, paid_at timestamptz not null, recorded_by varchar(32) not null references users, notes text,
      created_at timestamptz not null, updated_at timestamptz not null, constraint uq_po_payment_ref unique(purchase_order_id,payment_reference));
    insert into organizations(id,name,org_type) values ('builder','Test builder','builder'),('other','Other builder','builder'),('vendor_org','Vendor','vendor');
    insert into users(id,email,full_name,role,org_id) values
      ('buyer','buyer@test.invalid','Test buyer','buyer','builder'),('otherbuyer','other@test.invalid','Other','buyer','other'),
      ('approver','approver@test.invalid','Approver','approver','builder'),('vendor_user','vendor@test.invalid','Vendor','vendor_admin','vendor_org');
    create table vendors (id varchar(32) primary key, org_id varchar(32) references organizations, created_at timestamptz default now());
    insert into vendors(id,org_id) values ('vendor','vendor_org');
  `;
  async function seedPo(po, total = 1000, items = [[po + "_1", 100]]) {
    await pool.query("insert into purchase_orders(id,org_id,vendor_id,po_number,status,total_paise) values($1,'builder','vendor',$2,'issued',$3)", [po,po,total]);
    for (const [id, quantity] of items) {
      await pool.query("insert into purchase_order_items(id,purchase_order_id,material_name,quantity) values($1,$2,$3,$4)", [id, po, id, quantity]);
    }
  }
  async function seedInvoice(po, id, amount, status = "submitted") {
    await pool.query("insert into po_invoices(id,purchase_order_id,vendor_id,invoice_number,amount_paise,status,submitted_by) values($1,$2,'vendor',$1,$3,$4,'buyer')", [id, po, amount, status]);
  }
  async function post(po, suffix, body, user = "buyer") {
    const segments = ["procurement", "purchase-orders", po, ...suffix.split("/")];
    const token = auth.signToken({ sub: user,
      role: user === "approver" ? "approver" : user === "vendor_user" ? "vendor_admin" : "buyer",
      org_id: user === "otherbuyer" ? "other" : user === "vendor_user" ? "vendor_org" : "builder" });
    const req = new Request("http://localhost/api/v1/" + segments.join("/"), {
      method: "POST", body: JSON.stringify(body), headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    });
    const res = await route.POST(req, { params: Promise.resolve({ path: segments }) });
    return { status: res.status, body: await res.json() };
  }
  const line = (id, amount) => ({ purchase_order_item_id: id, received_qty: amount, accepted_qty: amount });
  const grn = (key, ...items) => ({ idempotency_key: key, received_date: "2026-12-27", items });
  async function value(query, args = []) { return Object.values((await pool.query(query, args)).rows[0])[0]; }
  async function count(table, po) { return Number(await value("select count(*) from " + table + " where purchase_order_id=$1", [po])); }

  test("Stage 2 PostgreSQL: real route rollback, same-key replay, concurrent receipts/payments and invoice limits", async (t) => {
    try {
      assert.equal(await value("select inet_server_addr()::text"), "127.0.0.1/32");
      assert.equal(await value("select current_database()"), parsed.pathname.slice(1));
      assert.equal(Number(await value("select count(*) from information_schema.tables where table_schema='public'")), 0, "Fixture requires an EMPTY dedicated DB");
      await pool.query(schema);

      await t.test("failed second receipt line rolls back header, first line, event, audit and status; same key succeeds on retry", async () => {
        await seedPo("po_fail", 1000, [["poi_first", 20], ["poi_second", 20]]);
        await pool.query(`
          create function fail_second_line() returns trigger language plpgsql as $$ begin
            if new.purchase_order_item_id='poi_second' then raise exception 'injected second line failure'; end if;
            return new;
          end $$;
          create trigger fail_second_line before insert on goods_receipt_items for each row execute function fail_second_line();
        `);
        const body = grn("same-receipt-key", line("poi_first", 20), line("poi_second", 20));
        const failed = await post("po_fail", "grn", body);
        assert.equal(failed.status, 500);
        assert.equal(await count("goods_receipt_notes", "po_fail"), 0);
        assert.equal(Number(await value("select count(*) from goods_receipt_items")), 0);
        assert.equal(await count("purchase_order_events", "po_fail"), 0);
        assert.equal(await count("purchase_order_delivery_events", "po_fail"), 0);
        assert.equal(await count("purchase_order_deliveries", "po_fail"), 0);
        assert.equal(Number(await value("select count(*) from audit_logs where entity_id='po_fail'")), 0);
        assert.equal(await value("select status from purchase_orders where id='po_fail'"), "issued");
        assert.equal(Number(await value("select count(*) from document_counters")), 0);
        await pool.query("drop trigger fail_second_line on goods_receipt_items");
        const ok = await post("po_fail", "grn", body);
        assert.equal(ok.status, 200, JSON.stringify(ok.body));
        assert.equal(ok.body.po_status, "delivered");
        assert.equal(ok.body.received_date, "2026-12-27");
        assert.equal(ok.body.items.length, 2);
        const retry = await post("po_fail", "grn", body);
        assert.equal(retry.status, 200, JSON.stringify(retry.body));
        assert.equal(retry.body.idempotent_replay, true);
        assert.equal(retry.body.grn_id, ok.body.grn_id);
        assert.equal(await count("goods_receipt_notes", "po_fail"), 1);
        assert.equal(Number(await value("select count(*) from goods_receipt_items")), 2);
        assert.equal((await post("po_fail", "grn", { ...body, items: [line("poi_first", 20)] })).status, 409);
        assert.equal((await post("po_fail", "grn", body, "otherbuyer")).status, 403);
      });

      await t.test("overlapping distinct and identical receipt keys serialize on a real PO lock", async () => {
        await seedPo("po_race", 1000);
        await pool.query(`
          create function slow_receipt() returns trigger language plpgsql as $$ begin perform pg_sleep(0.15); return new; end $$;
          create trigger slow_receipt before insert on goods_receipt_notes for each row execute function slow_receipt();
        `);
        const distinct = await Promise.all([
          post("po_race", "grn", grn("r1", line("po_race_1", 60))),
          post("po_race", "grn", grn("r2", line("po_race_1", 60))),
        ]);
        assert.deepEqual(distinct.map(r => r.status).sort(), [200, 400], JSON.stringify(distinct));
        assert.equal(await count("goods_receipt_notes", "po_race"), 1);
        const sameBody = grn("r3", line("po_race_1", 40));
        const same = await Promise.all([post("po_race","grn",sameBody), post("po_race","grn",sameBody)]);
        assert.deepEqual(same.map(r => r.status), [200, 200], JSON.stringify(same));
        assert.equal(same[0].body.grn_id, same[1].body.grn_id);
        assert.equal(same.filter(r => r.body.idempotent_replay).length, 1);
        assert.equal(await count("goods_receipt_notes", "po_race"), 2);
        assert.equal(Number(await value("select sum(accepted_qty) from goods_receipt_items where purchase_order_item_id='po_race_1'")), 100);
        assert.equal(await value("select status from purchase_orders where id='po_race'"), "delivered");
        await pool.query("drop trigger slow_receipt on goods_receipt_notes");
      });

      await t.test("explicit over-receipt exceptions retain review workflow and idempotence", async () => {
        await seedPo("po_exception", 1000);
        assert.equal((await post("po_exception","grn",grn("normal",line("po_exception_1",90)))).status,200);
        const exceptionBody = { ...grn("exception1",line("po_exception_1",20)), request_over_receipt_exception: true, over_receipt_reason: "Approved excess discussed with supplier" };
        const pending = await post("po_exception","grn",exceptionBody);
        assert.equal(pending.status,200,JSON.stringify(pending.body));
        assert.equal(pending.body.exception_status,"pending");
        assert.equal(pending.body.po_status,"part_delivered");
        const rejected = await post("po_exception","grns/"+pending.body.grn_id+"/exception",{decision:"rejected"});
        assert.equal(rejected.status,200,JSON.stringify(rejected.body));
        assert.equal(rejected.body.po_status,"part_delivered");
        const more = { ...exceptionBody,idempotency_key:"exception2" };
        const pending2 = await post("po_exception","grn",more);
        assert.equal(pending2.status,200,JSON.stringify(pending2.body));
        const approved = await post("po_exception","grns/"+pending2.body.grn_id+"/exception",{decision:"approved"});
        assert.equal(approved.status,200,JSON.stringify(approved.body));
        assert.equal(approved.body.po_status,"delivered");
        const replay = await post("po_exception","grn",more);
        assert.equal(replay.status,200,JSON.stringify(replay.body));
        assert.equal(replay.body.grn_id,pending2.body.grn_id);
        assert.equal(replay.body.exception_status,"approved");
        assert.equal(await count("goods_receipt_notes","po_exception"),3);
      });

      await t.test("approved invoice limits, concurrent payment refs, exact retry, and rollback when invoice update fails", async () => {
        await seedPo("po_pay", 1000);
        await seedInvoice("po_pay", "inv_pay", 800);
        const original = { invoice_id: "inv_pay", payment_reference: "pay1", amount_paise: 600 };
        assert.equal((await post("po_pay","payments",original)).status, 400);
        assert.equal((await post("po_pay","invoices/inv_pay/review",{decision:"approved"})).status,200);
        await pool.query(`
          create function slow_payment() returns trigger language plpgsql as $$ begin perform pg_sleep(0.15); return new; end $$;
          create trigger slow_payment before insert on po_payments for each row execute function slow_payment();
        `);
        const second = { ...original, payment_reference: "pay2" };
        const race = await Promise.all([post("po_pay","payments",original),post("po_pay","payments",second)]);
        assert.deepEqual(race.map(r=>r.status).sort(),[200,400],JSON.stringify(race));
        const winner = race[0].status===200 ? original : second;
        const replay = await post("po_pay","payments",winner);
        assert.equal(replay.status,200);
        assert.equal(replay.body.idempotent_replay,true);
        assert.equal((await post("po_pay","payments",{...winner,amount_paise:601})).status,409);
        assert.equal(await count("po_payments","po_pay"),1);
        assert.equal((await post("po_pay","payments",{...winner,payment_reference:"over-invoice",amount_paise:201})).status,400);
        assert.equal((await post("po_pay","invoices/inv_pay/review",{decision:"rejected"})).status,400);
        await pool.query(`
          create function fail_invoice_paid() returns trigger language plpgsql as $$ begin
            if new.status='paid' then raise exception 'injected invoice update failure'; end if; return new;
          end $$;
          create trigger fail_invoice_paid before update on po_invoices for each row execute function fail_invoice_paid();
        `);
        const balance = { ...winner, payment_reference: "invoice-balance", amount_paise: 200 };
        assert.equal((await post("po_pay","payments",balance)).status,500);
        assert.equal(await count("po_payments","po_pay"),1);
        assert.equal(await value("select status from po_invoices where id='inv_pay'"),"approved");
        await pool.query("drop trigger fail_invoice_paid on po_invoices");
        assert.equal((await post("po_pay","payments",balance)).status,200);
        assert.equal(await value("select status from po_invoices where id='inv_pay'"),"paid");
        // The existing unallocated/advance flow is permitted, but competing
        // references cannot collectively exceed the outstanding PO balance.
        const adv = await Promise.all([
          post("po_pay","payments",{payment_reference:"advance1",amount_paise:200}),
          post("po_pay","payments",{payment_reference:"advance2",amount_paise:200}),
        ]);
        assert.deepEqual(adv.map(r=>r.status).sort(),[200,400],JSON.stringify(adv));
        assert.equal(Number(await value("select sum(amount_paise) from po_payments where purchase_order_id='po_pay'")),1000);
        await pool.query("drop trigger slow_payment on po_payments");
      });

      await t.test("PO revision races with GRN; accepted quantity is never invalidated", async () => {
        await seedPo("po_rev_qty");
        const outcomes = await Promise.all([
          post("po_rev_qty","grn",grn("qty-race",line("po_rev_qty_1",60))),
          post("po_rev_qty","revisions",{reason:"Reduce order",items:[{purchase_order_item_id:"po_rev_qty_1",quantity:50}]},"approver"),
        ]);
        assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,400],JSON.stringify(outcomes));
        const accepted = Number(await value("select coalesce(sum(accepted_qty),0) from goods_receipt_items where purchase_order_item_id='po_rev_qty_1'"));
        const quantity = Number(await value("select quantity from purchase_order_items where id='po_rev_qty_1'"));
        assert.ok(accepted <= quantity);
        if (accepted) {
          assert.equal((await post("po_rev_qty","revisions",{reason:"Lower below accepted",items:[{purchase_order_item_id:"po_rev_qty_1",quantity:50}]},"approver")).status,400);
        }
      });

      await t.test("revision cannot lower PO below paid or approved invoice amounts; concurrent invoice approval obeys PO total", async () => {
        await seedPo("po_rev_paid");
        assert.equal((await post("po_rev_paid","payments",{payment_reference:"advance",amount_paise:800})).status,200);
        const revise = {reason:"Reduce price",items:[{purchase_order_item_id:"po_rev_paid_1",unit_price_paise:5}]};
        assert.equal((await post("po_rev_paid","revisions",revise,"approver")).status,400);
        assert.equal(Number(await value("select unit_price_paise from purchase_order_items where id='po_rev_paid_1'")),10);
        assert.equal(Number(await value("select total_paise from purchase_orders where id='po_rev_paid'")),1000);
        assert.equal(await count("purchase_order_revisions","po_rev_paid"),0);
        assert.equal((await post("po_rev_paid","status",{status:"cancelled"})).status,400);

        await seedPo("po_rev_inv"); await seedInvoice("po_rev_inv","rev_inv",700);
        const results = await Promise.all([
          post("po_rev_inv","invoices/rev_inv/review",{decision:"approved"}),
          post("po_rev_inv","revisions",{reason:"Reduce price",items:[{purchase_order_item_id:"po_rev_inv_1",unit_price_paise:5}]},"approver"),
        ]);
        assert.deepEqual(results.map(r=>r.status).sort(),[200,400],JSON.stringify(results));
        const issued = Number(await value("select total_paise from purchase_orders where id='po_rev_inv'"));
        const invoiced = Number(await value("select coalesce(sum(amount_paise),0) from po_invoices where purchase_order_id='po_rev_inv' and status='approved'"));
        assert.ok(invoiced <= issued);

        await seedPo("po_approve_race");
        await seedInvoice("po_approve_race","inv1",700);await seedInvoice("po_approve_race","inv2",700);
        const approvals = await Promise.all(["inv1","inv2"].map(id=>post("po_approve_race","invoices/"+id+"/review",{decision:"approved"})));
        assert.deepEqual(approvals.map(r=>r.status).sort(),[200,400],JSON.stringify(approvals));
        assert.equal(Number(await value("select sum(amount_paise) from po_invoices where purchase_order_id='po_approve_race' and status='approved'")),700);
      });

      await t.test("terminal PO state cannot be overwritten by concurrent acknowledgement, cancellation, rejection or payment", async () => {
        await seedPo("po_ack_race");
        const acknowledgement = await Promise.all([
          post("po_ack_race","grn",grn("full",line("po_ack_race_1",100))),
          post("po_ack_race","acknowledge",{},"vendor_user"),
        ]);
        assert.equal(acknowledgement[0].status,200,JSON.stringify(acknowledgement));
        assert.ok([200,400].includes(acknowledgement[1].status),JSON.stringify(acknowledgement));
        assert.equal(await value("select status from purchase_orders where id='po_ack_race'"),"delivered");
        await seedPo("po_cancel_race");
        const cancel = await Promise.all([
          post("po_cancel_race","grn",grn("full",line("po_cancel_race_1",100))),
          post("po_cancel_race","status",{status:"cancelled"}),
        ]);
        assert.deepEqual(cancel.map(r=>r.status).sort(),[200,400],JSON.stringify(cancel));
        const state = await value("select status from purchase_orders where id='po_cancel_race'");
        assert.equal(state, cancel[0].status===200 ? "delivered":"cancelled");
        assert.equal(await count("goods_receipt_notes","po_cancel_race"),cancel[0].status===200 ? 1:0);

        await seedPo("po_reject_race");
        const reject = await Promise.all([
          post("po_reject_race","payments",{payment_reference:"advance",amount_paise:100}),
          post("po_reject_race","reject",{reason:"Cannot fulfil"},"vendor_user"),
        ]);
        assert.deepEqual(reject.map(r=>r.status).sort(),[200,400],JSON.stringify(reject));
        assert.equal(await count("po_payments","po_reject_race"),reject[0].status===200 ? 1:0);
        assert.equal(await value("select status from purchase_orders where id='po_reject_race'"),reject[0].status===200 ? "issued":"rejected");
      });

      await t.test("postcommit callbacks observe committed state and never run on rollback", async () => {
        let called = 0;
        await assert.rejects(neon.withSqlTransaction(async () => {
          await neon.sql("insert into document_counters values('rollback-cb',1,now(),now())");
          await neon.afterSqlCommit(async () => { called++; });
          throw new Error("rollback");
        }), /rollback/);
        assert.equal(called,0);
        assert.equal(Number(await value("select count(*) from document_counters where counter_key='rollback-cb'")),0);
        let observedCommitted = 0;
        await neon.withSqlTransaction(async () => {
          await neon.sql("insert into document_counters values('commit-cb',1,now(),now())");
          await neon.afterSqlCommit(async () => {
            called++;
            observedCommitted = Number(await value("select count(*) from document_counters where counter_key='commit-cb'"));
          });
          assert.equal(called,0);
        });
        assert.equal(called,1);
        assert.equal(observedCommitted,1);
      });
    } finally {
      await pool.end();
      Module._load = origLoad;
      if (oldTs) Module._extensions[".ts"] = oldTs; else delete Module._extensions[".ts"];
    }
  });
}
