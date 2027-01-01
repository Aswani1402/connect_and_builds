const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),ts=require('typescript'),assert=require('node:assert/strict');
const {test}=require('node:test');
const src=path.resolve(__dirname,'../src'),orig=Module._load;
Module._load=function(r,p,m){if(r.startsWith('@/'))r=path.join(src,r.slice(2));return orig.call(this,r,p,m);};
Module._extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{fileName:f,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,f);
const r=require('../src/lib/sponsorship-rules.ts');
test('exact rupee rules: ₹500 monthly Diamond, ₹10 opening and raise, incremental debit without a ₹500 bid cap',()=>{
 assert.equal(r.DIAMOND_PAISE,50000n);assert.equal(r.nextMinimum(0n,0n),1000n);assert.equal(r.nextMinimum(1000n,0n),2000n);
 assert.equal(r.bidDebit(3000n,2000n,1000n,5000n),2000n);
 assert.equal(r.bidDebit(61000n,60000n,1000n,100000n),60000n);
 assert.throws(()=>r.bidDebit(2999n,2000n,1000n,10000n));assert.throws(()=>r.bidDebit(3000n,2000n,1000n,1999n));
 for(const x of ['-1000','0','1e4','100.5',1000,null,'9999999999999999'])assert.throws(()=>r.amount(x));
});
test('test wallet cannot start in production, Vercel, against a non-loopback or non-test DB',()=>{
 const env={SPONSORED_DISCOVERY_ENABLED:'1',SPONSORSHIP_TEST_WALLET_ENABLED:'1',LOCAL_SQL_ADAPTER:'postgres',DATABASE_URL:'postgresql://postgres@127.0.0.1:55432/nb_test_sponsor_wallet',NODE_ENV:'test'};
 assert.equal(r.testWalletEnabled(env),true);
 for(const override of [{NODE_ENV:'production'},{VERCEL:'1'},{DATABASE_URL:'postgresql://postgres@localhost/neondb'},{DATABASE_URL:'postgresql://postgres@127.0.0.1/neondb'},{DATABASE_URL:'postgresql://postgres@prod.invalid/nb_test_sponsor_wallet'},{DATABASE_URL:'postgresql://postgres@127.0.0.1/nb_test_sponsor_wallet?host=prod.invalid'},{SPONSORSHIP_TEST_WALLET_ENABLED:'0'},{LOCAL_SQL_ADAPTER:''}])assert.equal(r.testWalletEnabled({...env,...override}),false);
});
const url=process.env.CB_SPONSORSHIP_WALLET_TEST_DATABASE_URL;
if(!url)test.skip('Wallet PostgreSQL simulation (set disposable DB URL)',()=>{});
else test('PostgreSQL atomic debit, replay, stale bid, isolation, category eligibility, midnight/day boundary, Diamond month, and wallet remaining', {timeout:90000},async()=>{
 const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');assert.match(u.pathname,/^\/nb_test_sponsor_[a-z0-9_]+$/);
 Object.assign(process.env,{DATABASE_URL:url,SPONSORED_DISCOVERY_ENABLED:'1',SPONSORSHIP_TEST_WALLET_ENABLED:'1',LOCAL_SQL_ADAPTER:'postgres',NODE_ENV:'test'});
 const w=require('../src/lib/sponsorship-wallet.ts'), {Pool}=require('pg'),pool=new Pool({connectionString:url});
 try{
 assert.equal((await pool.query('select current_database()')).rows[0].current_database,u.pathname.slice(1));
 assert.equal((await pool.query('select version_num from alembic_version')).rows[0].version_num,'0053_promotion_test_ledger');
 await pool.query(`insert into organizations(id,name,slug,org_type,is_active,created_at,updated_at) values('o1','A','a','vendor',true,now(),now()),('o2','B','b','vendor',true,now(),now()),('o3','C','c','vendor',true,now(),now());
 insert into material_categories(id,name,slug,created_at,updated_at) values('cat','Cat','cat',now(),now());
 insert into material_subcategories(id,category_id,name,slug,created_at,updated_at) values('sub','cat','Bricks','bricks',now(),now()),('other','cat','Steel','steel',now(),now());
 insert into materials(id,category_id,subcategory_id,name,unit,is_active,created_at,updated_at) values('mat','cat','sub','Block','Nos',true,now(),now());
 insert into vendors(id,org_id,name,phone,town,pincode,district,state,verification_status,is_verified,whatsapp_opt_in,is_active,is_public_directory,created_at,updated_at)
 values('v1','o1','A','0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now()),('v2','o2','B','0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now()),('v3','o3','C','0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now());
 insert into vendor_materials(id,vendor_id,material_id,mapping_status,is_active,created_at,updated_at) values('map1','v1','mat','verified',true,now(),now()),('map2','v2','mat','verified',true,now(),now()),('map3','v3','mat','candidate',true,now(),now());`);
 const scope={kind:'material_subcategory',id:'sub'};
 const run=(org,key,body)=>w.executeTestCommand(org,'test_request_'+key,w.parseCommand(body));
 const top={kind:'topup',amount_paise:'100000'};
 const a=await run('o1','topup_a',top);assert.equal(a.balance_paise,'100000');
 assert.deepEqual(await run('o1','topup_a',top),a);
 await assert.rejects(run('o1','topup_a',{kind:'topup',amount_paise:'50000'}),/different action/);
 assert.equal((await w.getTestWallet('o2')).balance_paise,'0');
 await run('o2','topup_b',top);
 const day=(await w.getTestWallet('o1',scope)).quote.day;
 const bid=(value,debit,when=day)=>({kind:'bid',scope,bid_day:when,amount_paise:value,expected_debit_paise:debit});
 await assert.rejects(run('o1','old_day_1',bid('1000','1000','2020-01-01')),/reset/);
 const initial=await run('o1','first_bid',bid('1000','1000'));assert.equal(initial.balance_paise,'99000');
 const results=await Promise.allSettled([run('o1','race_a',bid('2000','1000')),run('o2','race_b',bid('2000','2000'))]);
 assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(results.filter(x=>x.status==='rejected').length,1);
 let q=await w.getTestWallet('o1',scope);assert.equal(q.quote.min_paise,'3000');
 await run('o1','raise_30',bid('3000',(3000n-BigInt(q.quote.own_paise)).toString()));
 assert.equal((await w.getTestWallet('o1')).balance_paise,'97000');
 await assert.rejects(w.getTestWallet('o3',scope),/approved catalogue/);
 await assert.rejects(w.getTestWallet('o1',{kind:'material_subcategory',id:'other'}),/approved catalogue/);
 const premium=await run('o1','diamond_1',{kind:'diamond'});assert.equal(premium.balance_paise,'47000');
 assert.equal((await pool.query("select price_paise,((ends_at at time zone 'Asia/Kolkata')=(starts_at at time zone 'Asia/Kolkata')+interval '1 month') correct, v.is_verified from promotion_premium_entitlements p join vendors v on p.vendor_id=v.id where vendor_id='v1'")).rows[0].correct,true);
 await assert.rejects(run('o1','diamond_2',{kind:'diamond'}),/already active/);
 assert.equal((await pool.query("select count(*)::int n from vendors where is_verified")).rows[0].n,0);
 await pool.query("update promotion_daily_bids set bid_day=bid_day-1,accepted_at=accepted_at-interval '1 day'");
 q=await w.getTestWallet('o1',scope);assert.equal(q.quote.min_paise,'1000');assert.equal(q.quote.own_paise,'0');assert.equal(q.balance_paise,'47000');
 assert.equal((await pool.query("select sum(delta_paise)::text bal from promotion_test_ledger where vendor_id='v1'")).rows[0].bal,'47000');
 // Real signed-session route entry: the caller cannot select another vendor.
 await pool.query(`insert into users(id,org_id,email,hashed_password,full_name,role,is_active,is_verified,token_version,created_at,updated_at)
 values('usr_a','o1','a@example.test','unused','A','vendor_admin',true,true,0,now(),now()),('usr_b','o2','b@example.test','unused','B','vendor_admin',true,true,0,now(),now()),('usr_c','o3','c@example.test','unused','C','vendor',true,true,0,now(),now());`);
 process.env.JWT_SECRET_KEY='disposable-sponsor-session-test-secret-2027';
 const {signToken}=require('../src/lib/server-auth.ts'),{NextRequest}=require('next/server');
 const route=require('../src/app/api/v1/sponsorship/test-wallet/route.ts');
 const req=(user,method='GET',body)=>new NextRequest('http://localhost/api/v1/sponsorship/test-wallet',{method,headers:{...(user?{Authorization:'Bearer '+signToken({sub:user,tv:0})}:{}),'Idempotency-Key':'route_test_unique_123','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 assert.equal((await route.GET(req(null))).status,401);
 assert.equal((await route.GET(req('usr_c'))).status,403);
 let res=await route.GET(req('usr_a'));assert.equal(res.status,200);assert.equal((await res.json()).balance_paise,'47000');
 res=await route.POST(req('usr_a','POST',{kind:'topup',amount_paise:'10000',vendor_id:'v2',org_id:'o2'}));assert.equal(res.status,200);assert.equal((await res.json()).balance_paise,'57000');
 res=await route.GET(req('usr_b'));assert.equal(res.status,200);assert.notEqual((await res.json()).balance_paise,'57000');
 const discovery=require('../src/lib/sponsorship-query.ts');
 const rows=await pool.query(discovery.promotionDiscoverySql,[JSON.stringify([scope]),'',false]);assert.equal(discovery.parseBoard(rows.rows[0]).diamond.length,0);
 const local=await pool.query(discovery.promotionDiscoverySql,[JSON.stringify([scope]),'',true]);assert.equal(discovery.parseBoard(local.rows[0]).diamond[0].vendor_id,'v1');
 process.env.SPONSORSHIP_TEST_WALLET_ENABLED='0';assert.equal((await route.GET(req('usr_a'))).status,403);

 }finally{await pool.end();}
});
