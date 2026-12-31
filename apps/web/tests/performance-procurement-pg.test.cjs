/* Opt-in: provision/migrate an empty loopback DB named nb_test_perf_*. */
const { test } = require('node:test');
const assert = require('node:assert/strict');
const Module = require('node:module');
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const { Pool } = require('pg');
const url = process.env.CB_PERFORMANCE_TEST_DATABASE_URL;
if (!url) test.skip('real PostgreSQL performance transaction tests (disposable DB required)',()=>{});
else {
  const parsed = new URL(url);
  assert.equal(parsed.hostname, '127.0.0.1');
  assert.match(parsed.pathname, /^\/nb_test_perf_[a-z0-9_]+$/);
  process.env.DATABASE_URL = url;
  process.env.LOCAL_SQL_ADAPTER = 'postgres';
  process.env.JWT_SECRET_KEY = 'perf_disposable_integration_secret_not_for_production';
  process.env.RFQ_INVITE_SECRET = 'perf_disposable_rfq_secret_not_for_production';
  const root = path.resolve(__dirname,'../src');
  const original = Module._load;
  let deferred = [];
  Module._load = function(request,parent,isMain) {
    if (request.startsWith('@/')) request = path.join(root,request.slice(2));
    if (request === 'next/server') {
      const real = original.call(this,request,parent,isMain);
      return {...real, after: task => deferred.push(task)};
    }
    return original.call(this,request,parent,isMain);
  };
  Module._extensions['.ts'] = (module, filename)=> module._compile(ts.transpileModule(fs.readFileSync(filename,'utf8'), {fileName:filename,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,filename);
  const auth = require('../src/lib/server-auth.ts');
  const route = require('../src/app/api/v1/[...path]/route.ts');
  const integration = require('../src/lib/integrations.ts');
  const pool = new Pool({connectionString:url,max:3});
  async function rows(q,p=[]){return (await pool.query(q,p)).rows;}
  async function value(q,p=[]){return Object.values((await rows(q,p))[0])[0];}
  const token = (user='perf_buyer') => auth.signToken({sub:user,org_id:user==='perf_other'?'perf_other_org':user==='perf_supplier'?'perf_vendor_org':'perf_builder',role:user==='perf_supplier'?'vendor_admin':'buyer',tv:0});
  async function post(segments,body,user='perf_buyer') {
    const t=performance.now();
    const res=await route.POST(new Request('http://localhost/api/v1/'+segments.join('/'),{method:'POST',headers:{authorization:'Bearer '+token(user),'content-type':'application/json'},body:JSON.stringify(body)}),{params:Promise.resolve({path:segments})});
    return {status:res.status,body:await res.json(),ms:performance.now()-t};
  }
  const requirementBody = (count,eligibility='invite_only')=>({project_id:'perf_project',title:'Performance '+count,delivery_address:'Disposable site',eligibility_mode:eligibility,items:Array.from({length:count},(_,i)=>({material_name:'Test item '+i,quantity:i+1,unit:'Nos'}))});
  test('PostgreSQL: 1/10/50 items, selected/all recipients, rollback and deferred delivery', {timeout:120000}, async t=>{
    try {
      assert.equal(await value('select current_database()'),parsed.pathname.slice(1));
      assert.equal(await value('select count(*)::int from requirements'),0,'empty migrated fixture required');
      await pool.query(`insert into organizations(id,name,slug,org_type,is_active,created_at,updated_at) values ('perf_builder','Builder','perf-builder','builder',true,now(),now()),('perf_other_org','Other','perf-other','builder',true,now(),now()),('perf_vendor_org','Vendor','perf-vendor','vendor',true,now(),now());
        insert into users(id,org_id,email,hashed_password,full_name,role,is_active,is_verified,token_version,created_at,updated_at) values ('perf_buyer','perf_builder','perf-buyer@test.invalid','unused','Buyer','buyer',true,false,0,now(),now()),('perf_other','perf_other_org','perf-other@test.invalid','unused','Other','buyer',true,false,0,now(),now()),('perf_supplier','perf_vendor_org','perf-vendor@test.invalid','unused','Vendor','vendor_admin',true,false,0,now(),now());
        insert into projects(id,org_id,name,project_code,site_address,town,pincode,budget_paise,status,created_at,updated_at) values ('perf_project','perf_builder','Test project','PERF-01','Test site','Nagercoil','629001',0,'active',now(),now());
        insert into vendors(id,org_id,name,phone,town,pincode,district,state,verification_status,is_verified,whatsapp_opt_in,is_active,is_public_directory,created_at,updated_at)
          select 'perf_v'||n::text,case when n=1 then 'perf_vendor_org' else null end,'Supplier '||n::text,'0000000000','Nagercoil','629001','Kanyakumari','Tamil Nadu','unverified',false,false,true,true,now(),now() from generate_series(1,620) n;`);
      const result = [];
      for (const n of [1,10,50]) {
        const r=await post(['procurement','requirements'],requirementBody(n));
        assert.equal(r.status,200,JSON.stringify(r.body));
        assert.equal(r.body.items_count,n);
        const id=r.body.requirement_id, rfq=r.body.rfq_id;
        assert.equal(await value('select count(*)::int from requirement_line_items where requirement_id=$1',[id]),n);
        assert.equal(await value('select count(*)::int from rfq_line_items where rfq_id=$1',[rfq]),n);
        assert.equal(await value('select count(*)::int from active_rfq_line_item_claims where rfq_id=$1',[rfq]),n);
        assert.equal(await value('select sum(quantity)::int from requirement_line_items where requirement_id=$1',[id]),n*(n+1)/2);
        result.push({n,rfq,requirement:id,ms:r.ms});
        t.diagnostic(`RFQ ${n} item(s) actual local route: ${r.ms.toFixed(1)} ms`);
      }
      const selected = await post(['procurement','rfqs',result[0].rfq,'invite-links'],{vendor_ids:['perf_v1','perf_v2','perf_v2']});
      assert.equal(selected.status,200,JSON.stringify(selected.body));
      assert.equal(await value('select count(*)::int from rfq_vendor_invitations where rfq_id=$1',[result[0].rfq]),2);
      const all=await post(['procurement','rfqs',result[2].rfq,'invite-links'],{vendor_ids:Array.from({length:620},(_,i)=>'perf_v'+(i+1))});
      assert.equal(all.status,200,JSON.stringify(all.body));
      assert.equal(await value('select count(*)::int from rfq_vendor_invitations where rfq_id=$1',[result[2].rfq]),620);
      t.diagnostic(`620 invited: ${all.ms.toFixed(1)} ms`);
      const invalid=await post(['procurement','rfqs',result[1].rfq,'invite-links'],{vendor_ids:['perf_v1','missing']});
      assert.equal(invalid.status,400);
      assert.equal(await value('select count(*)::int from rfq_vendor_invitations where rfq_id=$1',[result[1].rfq]),0);
      assert.equal((await post(['procurement','rfqs',result[0].rfq,'invite-links'],{vendor_ids:['perf_v3']},'perf_other')).status,403);
      await pool.query(`create function perf_fail_line() returns trigger language plpgsql as $$ begin if new.material_name='Test item 5' then raise exception 'injected line failure'; end if; return new; end $$; create trigger perf_fail_line before insert on requirement_line_items for each row execute function perf_fail_line()`);
      const before=await value('select count(*)::int from requirements');
      assert.equal((await post(['procurement','requirements'],requirementBody(10))).status,500);
      assert.equal(await value('select count(*)::int from requirements'),before);
      assert.equal(await value('select count(*)::int from requirement_line_items'),61);
      assert.equal(await value('select count(*)::int from rfqs'),3);
      await pool.query('drop trigger perf_fail_line on requirement_line_items');
      // Actual durable outbox, fake scheduler/transport. The HTTPS URL is never contacted.
      await pool.query(`insert into integrations(id,org_id,provider,display_name,is_enabled,created_at,updated_at) values ('perf_integration','perf_builder','generic','Test',true,now(),now())`);
      await pool.query(`insert into webhook_endpoints(id,integration_id,org_id,url,signing_secret_encrypted,secret_prefix,subscribed_events,is_enabled,created_at,updated_at) values ('perf_endpoint','perf_integration','perf_builder','https://93.184.216.34/webhook',$1,'perf','["quote.received"]',true,now(),now())`,[integration.encryptWebhookSecret('disposable-test-secret')]);
      // Public numeric address avoids DNS; all HTTP is intercepted by the test-only transport.
      let transportCalls=0;
      integration.setWebhookPostTransport(async()=>{transportCalls++;return {status:200};});
      const line = (await rows('select id,material_name,quantity,unit from requirement_line_items where requirement_id=$1',[result[0].requirement]))[0];
      const signedPath=selected.body.invited_vendors.find(v=>v.vendor_id==='perf_v1').signed_path;
      const inviteToken=new URL(signedPath,'https://example.invalid').searchParams.get('t');
      assert.ok(inviteToken);
      const quote = await post(['procurement','quotes'],{rfq_id:result[0].rfq,vendor_id:'perf_v1',invite_token:inviteToken,payment_terms:'30 days net',delivery_timeline:'2 days',items:[{requirement_line_item_id:line.id,material_name:line.material_name,quantity:Number(line.quantity),unit:line.unit,unit_price_paise:10000,tax_rate_bps:1800}]},'perf_supplier');
      assert.equal(quote.status,200,JSON.stringify(quote.body));
      assert.equal(await value('select count(*)::int from quotes where id=$1',[quote.body.quote_id]),1);
      const quoteDelivery = await rows('select id,status,payload_json from webhook_deliveries where entity_id=$1',[quote.body.quote_id]);
      assert.equal(quoteDelivery.length,1);assert.equal(quoteDelivery[0].status,'pending');
      assert.equal(deferred.length,1);assert.equal(transportCalls,0);
      assert.equal(JSON.parse(quoteDelivery[0].payload_json).quote.items[0].requirement_line_item_id,line.id);
      t.diagnostic(`Quote receipt (persisted outbox, no transport awaited): ${quote.ms.toFixed(1)} ms`);
      await Promise.all([deferred[0](),deferred[0]()]);
      assert.equal(transportCalls,1);
      assert.equal(await value('select status from webhook_deliveries where id=$1',[quoteDelivery[0].id]),'delivered');
      deferred=[];transportCalls=0;
      const ids = await integration.emitIntegrationEvent({orgId:'perf_builder',eventType:'quote.received',entityType:'quote',entityId:'test_quote',eventId:'evt_perf_quote',deferDelivery:task=>deferred.push(task)});
      assert.equal(ids.length,1);assert.equal(deferred.length,1);assert.equal(transportCalls,0);
      assert.equal(await value('select status from webhook_deliveries where id=$1',[ids[0]]),'pending');
      await pool.query("update webhook_endpoints set is_enabled=false where id='perf_endpoint'");
      await Promise.all([deferred[0](),deferred[0]()]);
      assert.equal(transportCalls,0);
      assert.equal(await value('select status from webhook_deliveries where id=$1',[ids[0]]),'failed_permanent');
      t.diagnostic('Deferred outbox persisted before delivery; disabled endpoint and duplicate claim safe.');
    } finally {await pool.end();}
  });
}
