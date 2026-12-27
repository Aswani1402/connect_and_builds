// Opt-in real PostgreSQL regression through production Next API dispatch.
// Run only on a freshly migrated, disposable loopback database whose name begins cbtest_stage5.
const test = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const fs = require("node:fs");
const Module = require("node:module");
const ts = require("typescript");
const { Pool } = require("pg");

const dsn = process.env.CB_STAGE5_TEST_DATABASE_URL;
test("real PostgreSQL: pre-PO approvals, distinct approvers, atomic PO issue and stale rejection", {skip: !dsn}, async () => {
  const u = new URL(dsn);
  assert(["127.0.0.1", "localhost", "[::1]"].includes(u.hostname), "Disposable loopback database required");
  assert(u.pathname.slice(1).startsWith("cbtest_stage5"), "Dedicated cbtest_stage5 database required");
  for (const key of ["DATABASE_URL","DIRECT_URL","DATABASE_URL_UNPOOLED"]) process.env[key] = dsn;
  process.env.LOCAL_SQL_ADAPTER = "postgres";
  process.env.JWT_SECRET_KEY = "stage5_local_only_ephemeral_session_secret";
  const pool = new Pool({connectionString: dsn});
  const client = await pool.connect();
  let originalResolve = Module._resolveFilename;
  const previousTs = require.extensions[".ts"];
  const src = path.resolve(__dirname, "../src");
  Module._resolveFilename = function(name, ...args) {
    if (name.startsWith("@/")) name = path.join(src,name.slice(2));
    return originalResolve.call(this,name,...args);
  };
  require.extensions[".ts"] = (module,filename) => module._compile(ts.transpileModule(fs.readFileSync(filename,"utf8"), {
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,esModuleInterop:true}
  }).outputText,filename);
  try {
    const {rows:[db]} = await client.query("select current_database() as name, inet_server_addr()::text as addr");
    assert(db.name.startsWith("cbtest_stage5")); assert(["127.0.0.1/32","127.0.0.1","::1/128","::1"].includes(db.addr));
    const {rows:[version]} = await client.query("select version_num from alembic_version");
    assert.equal(version.version_num,"0049_quote_preapproval");
    await client.query("begin");
    await client.query(`insert into organizations(id,name,slug,org_type,is_active,created_at,updated_at) values
      ('org_t5','Stage 5 firm','stage5','builder',true,now(),now()),
      ('org_t5other','Other Stage 5 firm','stage5-other','builder',true,now(),now())`);
    for (const [id,org,role] of [["usr_t5buyer","org_t5","buyer"],["usr_t5a","org_t5","approver"],["usr_t5b","org_t5","approver"],["usr_t5foreign","org_t5other","approver"]]) {
      await client.query(`insert into users(id,org_id,email,hashed_password,full_name,role,is_active,is_verified,token_version,created_at,updated_at)
      values ($1::text,$2,$1::text||'@example.invalid','synthetic-test-hash',$1::text,$3,true,true,0,now(),now())`,[id,org,role]);
    }
    await client.query(`insert into projects(id,org_id,name,project_code,site_address,town,pincode,budget_paise,status,created_at,updated_at)
       values ('prj_t5','org_t5','Test Project','PRJ-T5','Test Site','Nagercoil','629001',90000000,'active',now(),now())`);
    await client.query(`insert into vendors(id,name,phone,town,pincode,district,state,verification_status,is_verified,whatsapp_opt_in,created_at,updated_at)
       values ('vnd_t5','Synthetic vendor','9000000000','Nagercoil','629001','Kanyakumari','Tamil Nadu','unverified',false,false,now(),now())`);
    async function seed(n,total) {
      const id = String(n);
      await client.query(`insert into requirements(id,org_id,project_id,title,requirement_code,source,status,delivery_address,created_by,created_at,updated_at)
       values ($1,'org_t5','prj_t5','Test requirement',$2,'portal','quoted','Test Site','usr_t5buyer',now(),now())`,["req_t5"+id,"REQ-T5"+id]);
      await client.query(`insert into requirement_line_items(id,requirement_id,material_name,subcategory_name,quantity,unit)
       values ($1,$2,'Cement','Cement',100,'Bags')`,["rli_t5"+id,"req_t5"+id]);
      await client.query(`insert into rfqs(id,org_id,requirement_id,rfq_number,status,created_at,updated_at)
       values ($1,'org_t5',$2,$3,'open',now(),now())`,["rfq_t5"+id,"req_t5"+id,"RFQ-T5"+id]);
      await client.query(`insert into rfq_line_items(id,rfq_id,requirement_line_item_id) values ($1,$2,$3)`,["rfqi_t5"+id,"rfq_t5"+id,"rli_t5"+id]);
      await client.query(`insert into quotes(id,rfq_id,vendor_id,quote_number,status,subtotal_paise,tax_paise,delivery_paise,total_paise,revision_number,created_at,updated_at)
       values ($1,$2,'vnd_t5',$3,'submitted',$4,0,0,$4,1,now(),now())`,["qte_t5"+id,"rfq_t5"+id,"QTE-T5"+id,total]);
      await client.query(`insert into quote_line_items(id,quote_id,requirement_line_item_id,material_name,quantity,unit,unit_price_paise,tax_rate_bps,tax_basis_paise,tax_source,tax_paise,total_paise)
        values ($1,$2,$3,'Cement',100,'Bags',$4,0,$5,'vendor_declared',0,$5)`,["qli_t5"+id,"qte_t5"+id,"rli_t5"+id,Math.floor(total/100),total]);
    }
    await seed(1,50000100); await seed(2,6000000); await seed(3,5000000);
    await seed(4,5000000); await seed(5,5000000);
    await seed(6,50000100); await seed(7,6000000); await seed(8,6000000);
    await seed(9,50000100); await seed(10,6000000);
    await client.query("commit");
    const {signToken} = require(path.join(src,"lib/server-auth.ts"));
    const route = require(path.join(src,"app/api/v1/[...path]/route.ts"));
    const {NextRequest} = require("next/server");
    const call = async (method, relative, user, body = {}, rawBearer = null) => {
      const req = new NextRequest("http://localhost:3000/api/v1/"+relative, {
        method,headers:{"content-type":"application/json",authorization:"Bearer "+(rawBearer || signToken({sub:user}))},
        ...(method==="POST"?{body:JSON.stringify(body)}:{}),
      });
      const res = await route[method](req,{params:Promise.resolve({path:relative.split("/")})});
      const responseBody = await res.json();
      return {status:res.status,body:responseBody};
    };
    const act = (quote,action,user,body = {}) => call("POST",`procurement/quotes/${quote}/${action}`,user,body);
    const buyer = "usr_t5buyer", a = "usr_t5a", b = "usr_t5b", foreign = "usr_t5foreign";
    let result = await act("qte_t51","award",buyer); assert.equal(result.status,403,JSON.stringify(result.body));
    const requests = await Promise.all([act("qte_t51","approval-request",buyer),act("qte_t51","approval-request",buyer)]);
    assert.deepEqual(requests.map(r=>r.status),[200,200],JSON.stringify(requests));
    assert.deepEqual(requests.map(r=>r.body.outcome).sort(),["existing","requested"]);
    assert.equal((await client.query("select count(*)::int c from purchase_orders")).rows[0].c,0);
    result = await act("qte_t51","approval-decisions",foreign); assert.equal(result.status,404,JSON.stringify(result.body));
    assert.equal((await call("GET","procurement/approval-requests",foreign)).body.approvals.length,0);
    assert.equal((await act("qte_t51","approval-decisions",buyer)).status,403);
    result=await act("qte_t51","approval-decisions",a);assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.approval.approvals_recorded,1);
    assert.equal((await act("qte_t51","approval-decisions",a)).body.outcome,"existing");
    assert.equal((await act("qte_t51","award",a)).status,409);
    assert.equal((await client.query("select count(*)::int c from purchase_orders")).rows[0].c,0);
    result=await act("qte_t51","approval-decisions",b);assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.approval.approval_status,"ready");
    const comparison=await call("GET","procurement/quotes/compare/rfq_t51",buyer);
    assert.equal(comparison.status,200,JSON.stringify(comparison.body));
    assert.equal(comparison.body.comparison_matrix[0].approval_request.approval_status,"ready");
    result=await act("qte_t51","award",buyer);assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.po_status,"issued");
    const poId=result.body.po_id;
    const {rows:[po]}=await client.query("select status,approval_status,required_approvals from purchase_orders where id=$1",[poId]);
    assert.deepEqual(po,{status:"issued",approval_status:"approved",required_approvals:2});
    const {rows:decisions}=await client.query("select approver_user_id from purchase_order_approvals where purchase_order_id=$1 order by approval_level",[poId]);
    assert.deepEqual(decisions.map(d=>d.approver_user_id),[a,b]);
    assert.equal((await act("qte_t52","approval-request",buyer)).status,200);
    assert.equal((await act("qte_t52","approval-decisions",a)).status,200);
    await client.query(`insert into quotes(id,rfq_id,vendor_id,quote_number,status,subtotal_paise,tax_paise,delivery_paise,total_paise,revision_number,previous_quote_id,created_at,updated_at)
        values ('qte_t52new','rfq_t52','vnd_t5','QTE-T52-NEW','withdrawn',6000100,0,0,6000100,2,'qte_t52',now(),now())`);
    assert.equal((await act("qte_t52","award",buyer)).status,409);
    assert.equal((await act("qte_t52","approval-decisions",b)).status,409);
    const queue=await call("GET","procurement/approval-requests",buyer);
    assert.equal(queue.body.approvals.find(row=>row.quote_id==="qte_t52").approval_status,"stale");
    assert.equal((await act("qte_t53","approval-request",buyer)).status,409);
    result=await act("qte_t53","award",buyer);assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal((await client.query("select count(*)::int c from purchase_orders")).rows[0].c,2);
    // Pause a legitimate reject request after it read a still-submitted quote, but
    // before its UPDATE reaches PostgreSQL. Award that same quote using the real API,
    // then let the stale rejection attempt execute against the committed state.
    const neon = require(path.join(src,"lib/neon.ts"));
    const originalSqlOne = neon.sqlOne;
    let reachedUpdate, releaseUpdate;
    const reached = new Promise(resolve => { reachedUpdate = resolve; });
    const resume = new Promise(resolve => { releaseUpdate = resolve; });
    neon.sqlOne = async (sql, params, options) => {
      if (sql.includes("set status = 'rejected'") && params?.[2] === "qte_t54") {
        reachedUpdate();
        await resume;
      }
      return originalSqlOne(sql, params, options);
    };
    let rejecting;
    try {
      rejecting = act("qte_t54","reject",buyer);
      await Promise.race([
        reached,
        rejecting.then(r => { throw new Error("Reject did not reach guarded UPDATE: "+JSON.stringify(r)); }),
      ]);
      const award = await act("qte_t54","award",buyer);
      assert.equal(award.status,200,JSON.stringify(award.body));
      releaseUpdate();
      assert.equal((await rejecting).status,409);
      const { rows:[consistent] } = await client.query(`select q.status as quote_status, p.status as po_status
        from quotes q join purchase_orders p on p.quote_id = q.id where q.id='qte_t54'`);
      assert.deepEqual(consistent,{quote_status:"awarded",po_status:"issued"});
      assert.equal((await client.query("select count(*)::int c from audit_logs where action='QUOTE_REJECTED' and entity_id='qte_t54'")).rows[0].c,0);
    } finally {
      releaseUpdate();
      if (rejecting) await rejecting;
      neon.sqlOne = originalSqlOne;
    }
    // The opposite ordering must keep rejection final and prevent any PO.
    assert.equal((await act("qte_t55","reject",foreign)).status,404);
    assert.equal((await act("qte_t55","reject",buyer)).status,200);
    assert.equal((await act("qte_t55","award",buyer)).status,400);
    assert.equal((await client.query("select count(*)::int c from purchase_orders where quote_id='qte_t55'")).rows[0].c,0);
    assert.equal((await client.query("select status from quotes where id='qte_t55'")).rows[0].status,"rejected");
    assert.equal((await client.query("select count(*)::int c from audit_logs where action='QUOTE_REJECTED' and entity_id='qte_t55'")).rows[0].c,1);

    // Enforce the expected state at INSERT time: a deferred UPDATE cannot
    // repair these constraints, so this proves no premature issued PO exists.
    await client.query(`alter table purchase_orders add constraint stage5_initial_approval_check check (
      case
        when quote_id='qte_t56' then status='pending_approval' and approval_status='pending' and required_approvals=2
        when quote_id='qte_t57' then status='issued' and approval_status='approved' and required_approvals=1
        when quote_id='qte_t58' then status='pending_approval' and approval_status='pending' and required_approvals=1
        when quote_id='qte_t59' then status='pending_approval' and approval_status='pending' and required_approvals=2
        else true end
    )`);
    const initialState = async (quote, expectedStatus, expectedApproval, expectedRequired, expectedApproverIds) => {
      const {rows:[row]} = await client.query("select id,status,approval_status,required_approvals,revision from purchase_orders where quote_id=$1",[quote]);
      assert.ok(row);
      assert.deepEqual([row.status,row.approval_status,row.required_approvals,row.revision],[expectedStatus,expectedApproval,expectedRequired,1]);
      const {rows:records} = await client.query("select approver_user_id from purchase_order_approvals where purchase_order_id=$1 order by approval_level",[row.id]);
      assert.deepEqual(records.map(record=>record.approver_user_id),expectedApproverIds);
      return row.id;
    };
    // Legacy portal direct approver gets exactly one credit, with the correct
    // initial pending state for the second tier, and issued for the first.
    result = await act("qte_t56","award",a,{notes:"First approval"});
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.po_status,"pending_approval");
    const pendingPo = await initialState("qte_t56","pending_approval","pending",2,[a]);
    result = await act("qte_t57","award",a);
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.po_status,"issued");
    await initialState("qte_t57","issued","approved",1,[a]);

    // Actual machine-to-machine selection API must not credit an API key
    // as a human approver. Both manual thresholds are pending from insertion.
    const issuedKey = await call("POST","integrations/api-keys",buyer,{label:"Disposable ERP test"});
    assert.equal(issuedKey.status,200,JSON.stringify(issuedKey.body));
    for (const [number,required] of [[8,1],[9,2]]) {
      result = await call("POST",`integrations/rfqs/rfq_t5${number}/selection`,null,{quotation_reference:`qte_t5${number}`},issuedKey.body.api_key);
      assert.equal(result.status,200,JSON.stringify(result.body));
      assert.equal(result.body.requires_manual_approval,true);
      assert.equal(result.body.po_status,"pending_approval");
      await initialState(`qte_t5${number}`,"pending_approval","pending",required,[]);
    }
    await client.query("alter table purchase_orders drop constraint stage5_initial_approval_check");
    result = await call("POST",`procurement/purchase-orders/${pendingPo}/approvals`,b,{reason:"Second approval"});
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.issued,true);
    await initialState("qte_t56","issued","approved",2,[a,b]);

    // Failure inserting a credited first approval rolls back the complete
    // award, not merely the approval record after an issued PO was committed.
    await client.query("alter table purchase_order_approvals add constraint stage5_injected_approval_failure check (reason <> 'inject-approval-failure')");
    result = await act("qte_t510","award",a,{notes:"inject-approval-failure"});
    assert.equal(result.status,500);
    assert.equal((await client.query("select count(*)::int c from purchase_orders where quote_id='qte_t510'")).rows[0].c,0);
    assert.equal((await client.query("select status from quotes where id='qte_t510'")).rows[0].status,"submitted");
    assert.equal((await client.query("select status from rfqs where id='rfq_t510'")).rows[0].status,"open");
  } finally {
    Module._resolveFilename=originalResolve;
    if (previousTs) require.extensions[".ts"]=previousTs; else delete require.extensions[".ts"];
    client.release();
    await pool.end();
  }
});
