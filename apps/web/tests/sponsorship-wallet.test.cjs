const fs=require('node:fs'),path=require('node:path'),Module=require('node:module'),ts=require('typescript'),assert=require('node:assert/strict');
const {test}=require('node:test');
const src=path.resolve(__dirname,'../src'),orig=Module._load;
Module._load=function(r,p,m){if(r.startsWith('@/'))r=path.join(src,r.slice(2));return orig.call(this,r,p,m);};
Module._extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{fileName:f,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,f);
const r=require('../src/lib/sponsorship-rules.ts');
test('exact rupee rules: ₹500 Diamond, ₹10 opening and own raise, ₹499 cap',()=>{
 assert.equal(r.DIAMOND_PAISE,50000n);assert.equal(r.nextMinimum(0n,0n),1000n);
 assert.equal(r.nextMinimum(10000n,0n),1000n);assert.equal(r.bidDebit(8000n,10000n,0n,8000n),8000n);
 assert.equal(r.bidDebit(3000n,2000n,1000n,5000n),2000n);
 assert.equal(r.bidDebit(49900n,48000n,48900n,1000n),1000n);
 assert.equal(r.bidDebit(49900n,48000n,48000n,1900n),1900n);
 for(let own=47900n;own<=48900n;own+=100n){assert.equal(r.nextMinimum(0n,own),own===47900n?48900n:49900n);}
 for(let total=49000n;total<=49800n;total+=100n){assert.throws(()=>r.bidDebit(total,0n,0n,50000n),/reserved/);assert.throws(()=>r.bidDebit(total,0n,48000n,50000n),/reserved/);}
 for(let total=1000n;total<=48900n;total+=100n)assert.equal(r.bidDebit(total,0n,0n,50000n),total);
 assert.equal(r.bidDebit(49900n,10000n,0n,49900n),49900n);
 assert.throws(()=>r.bidDebit(49900n,49000n,49000n,1000n),/Raise/);
 assert.equal(r.nextMinimum(49000n,49000n),50000n);
 assert.throws(()=>r.bidDebit(50000n,0n,0n,100000n));assert.throws(()=>r.bidDebit(2999n,2000n,1000n,10000n));assert.throws(()=>r.bidDebit(3000n,2000n,1000n,1999n));
 for(const x of ['-1000','0','1e4','100.5',1000,null,'9999999999999999'])assert.throws(()=>r.amount(x));
});
test('test wallet cannot start in production, Vercel, against a non-loopback or non-test DB',()=>{
 const env={SPONSORED_DISCOVERY_ENABLED:'1',SPONSORSHIP_TEST_WALLET_ENABLED:'1',LOCAL_SQL_ADAPTER:'postgres',DATABASE_URL:'postgresql://postgres@127.0.0.1:55432/nb_test_sponsor_wallet',NODE_ENV:'test'};
 assert.equal(r.testWalletEnabled(env),true);
 for(const override of [{NODE_ENV:'production'},{VERCEL:'1'},{DATABASE_URL:'postgresql://postgres@localhost/neondb'},{DATABASE_URL:'postgresql://postgres@127.0.0.1/neondb'},{DATABASE_URL:'postgresql://postgres@prod.invalid/nb_test_sponsor_wallet'},{DATABASE_URL:'postgresql://postgres@127.0.0.1/nb_test_sponsor_wallet?host=prod.invalid'},{SPONSORSHIP_TEST_WALLET_ENABLED:'0'},{LOCAL_SQL_ADAPTER:''}])assert.equal(r.testWalletEnabled({...env,...override}),false);
});
const url=process.env.CB_SPONSORSHIP_WALLET_TEST_DATABASE_URL;
if(!url)test.skip('Wallet PostgreSQL simulation (set disposable DB URL)',()=>{});
else test('PostgreSQL atomic debit, replay, stale bid, isolation, category eligibility, cross-day and cap/rollover race, Diamond month, and wallet remaining', {timeout:90000},async()=>{
 const u=new URL(url);assert.equal(u.hostname,'127.0.0.1');assert.match(u.pathname,/^\/nb_test_sponsor_[a-z0-9_]+$/);
 Object.assign(process.env,{DATABASE_URL:url,SPONSORED_DISCOVERY_ENABLED:'1',SPONSORSHIP_TEST_WALLET_ENABLED:'1',LOCAL_SQL_ADAPTER:'postgres',NODE_ENV:'test'});
 const w=require('../src/lib/sponsorship-wallet.ts'), {Pool}=require('pg'),pool=new Pool({connectionString:url});
 try{
 assert.equal((await pool.query('select current_database()')).rows[0].current_database,u.pathname.slice(1));
 assert.equal((await pool.query('select version_num from alembic_version')).rows[0].version_num,'0054_promotion_cycles');
 await pool.query(`insert into organizations(id,name,slug,org_type,is_active,created_at,updated_at) values('o1','A','a','vendor',true,now(),now()),('o2','B','b','vendor',true,now(),now()),('o3','C','c','vendor',true,now(),now());
 insert into material_categories(id,name,slug,created_at,updated_at) values('cat','Cat','cat',now(),now());
 insert into material_subcategories(id,category_id,name,slug,created_at,updated_at) values('sub','cat','Bricks','bricks',now(),now()),('other','cat','Steel','steel',now(),now());
 insert into materials(id,category_id,subcategory_id,name,unit,is_active,created_at,updated_at) values('mat','cat','sub','Block','Nos',true,now(),now());
 insert into vendors(id,org_id,name,phone,town,pincode,district,state,verification_status,is_verified,whatsapp_opt_in,is_active,is_public_directory,created_at,updated_at)
 values('v1','o1','A','0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now()),('v2','o2','B','0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now()),('v3','o3','C','0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now());
 insert into vendor_materials(id,vendor_id,material_id,mapping_status,is_active,created_at,updated_at) values('map1','v1','mat','verified',true,now(),now()),('map2','v2','mat','verified',true,now(),now()),('map3','v3','mat','candidate',true,now(),now());`);
 const scope={kind:'material_subcategory',id:'sub'};
 const run=async(org,key,body)=>w.executeTestCommand(org,'test_request_'+key,w.parseCommand(body));
 const top={kind:'topup',amount_paise:'100000'};
 const a=await run('o1','topup_a',top);assert.equal(a.balance_paise,'100000');
 assert.deepEqual(await run('o1','topup_a',top),a);
 await assert.rejects(run('o1','topup_a',{kind:'topup',amount_paise:'50000'}),/different action/);
 assert.equal((await w.getTestWallet('o2')).balance_paise,'0');
 await run('o2','topup_b',top);
 const quote=async org=>(await w.getTestWallet(org,scope)).quote;
 const bid=(value,debit,token)=>({kind:'bid',scope,cycle_token:token,amount_paise:value,expected_debit_paise:debit});
 await assert.rejects(run('o1','old_cycle',bid('1000','1000','stale')),/cycle changed/);
 const initial=await run('o1','first_bid',bid('10000','10000',(await quote('o1')).cycle_token));assert.equal(initial.balance_paise,'90000');
 const cycle=(await quote('o1')).cycle_token;
 const lower=await run('o2','lower_bid',bid('8000','8000',cycle));assert.equal(lower.balance_paise,'92000');
 let q=await quote('o1');assert.equal(q.min_paise,'11000');
 await pool.query("update promotion_board_cycles set starts_at=starts_at-interval '2 days' where id=$1",[cycle]);
 await pool.query("update promotion_daily_bids set bid_day=bid_day-1,accepted_at=accepted_at-interval '1 day' where cycle_id=$1",[cycle]);
 assert.equal((await quote('o2')).own_paise,'8000');assert.equal((await quote('o1')).cycle_token,cycle);
 await assert.rejects(run('o1','over_cap',bid('50000','40000',cycle)),/maximum/);
 await assert.rejects(run('o1','small_raise',bid('10500','500',cycle)),/Raise/);
 await assert.rejects(run('o2','wrong_debit',bid('9000','9000',cycle)),/credit changed/);
 await assert.rejects(w.getTestWallet('o3',scope),/approved catalogue/);
 await assert.rejects(w.getTestWallet('o1',{kind:'material_subcategory',id:'other'}),/approved catalogue/);
 // Fill ten paid positions; a tied/lower 11th applicant is not charged.
 await pool.query(`insert into organizations(id,name,slug,org_type,is_active,created_at,updated_at)
   select 'o'||n,'Vendor '||n,'v'||n,'vendor',true,now(),now() from generate_series(4,12) n;
 insert into vendors(id,org_id,name,phone,town,pincode,district,state,verification_status,is_verified,whatsapp_opt_in,is_active,is_public_directory,created_at,updated_at)
   select 'v'||n,'o'||n,'Vendor '||n,'0000000000','Town','629001','Kanyakumari','TN','unverified',false,false,true,true,now(),now() from generate_series(4,12) n;
 insert into vendor_materials(id,vendor_id,material_id,mapping_status,is_active,created_at,updated_at)
   select 'map'||n,'v'||n,'mat','verified',true,now(),now() from generate_series(4,12) n;`);
 for(let n=4;n<=11;n++){
  await run('o'+n,'topup_fill_'+n,top);
  await run('o'+n,'bid_fill_'+n,bid('1000','1000',cycle));
 }
 await run('o12','topup_12',top);
 await assert.rejects(run('o12','bid_11th_low',bid('1000','1000',cycle)),/Top 10/);
 assert.equal((await w.getTestWallet('o12')).balance_paise,'100000');
 const query=require('../src/lib/sponsorship-query.ts');
 const board=async()=>query.parseBoard((await pool.query(query.promotionDiscoverySql,[JSON.stringify([scope]),'',true])).rows[0]);
 let activeBoard=await board();assert.equal(activeBoard.daily.length,10);assert.equal(activeBoard.daily[0].vendor_id,'v1');assert.equal(activeBoard.daily[1].vendor_id,'v2');
 const ledgerBefore=(await pool.query("select count(*)::int n from promotion_test_ledger")).rows[0].n;
 const bidsBefore=(await pool.query("select count(*)::int n from promotion_daily_bids")).rows[0].n;
 for(let x=49000n;x<=49800n;x+=100n){
   await assert.rejects(async()=>run('o12','reserved_'+x,bid(String(x),String(x),cycle)),/reserved/);
   // Exercise the transactional writer even if a stale internal client skipped parsing.
   await assert.rejects(w.executeTestCommand('o12','bypass_reserved_'+x,bid(String(x),String(x),cycle)),/reserved/);
 }
 assert.equal((await pool.query("select count(*)::int n from promotion_test_ledger")).rows[0].n,ledgerBefore);
 assert.equal((await pool.query("select count(*)::int n from promotion_daily_bids")).rows[0].n,bidsBefore);
 assert.equal((await w.getTestWallet('o12')).balance_paise,'100000');
 assert.equal((await quote('o12')).frozen,false);
 await run('o12','bid_489',bid('48900','48900',cycle));
 await run('o1','bid_480',bid('48000','38000',cycle));
 assert.equal((await quote('o12')).min_paise,'49900');
 assert.equal((await quote('o1')).min_paise,'49900');
 assert.equal((await w.getTestWallet('o12')).balance_paise,'51100');
 const race=await Promise.allSettled([run('o1','race_cap_a',bid('49900','1900',cycle)),run('o12','race_cap_b',bid('49900','1000',cycle))]);
 assert.equal(race.filter(x=>x.status==='fulfilled').length,1);
 assert.equal(race.filter(x=>x.status==='rejected').length,1);
 assert.equal((await quote('o1')).frozen,true);
 const freeze=(await pool.query("select extract(epoch from ends_at-frozen_at)::int seconds from promotion_board_cycles where id=$1",[cycle])).rows[0];assert.equal(freeze.seconds,2592000);
 assert.equal((await pool.query("select count(*)::int n from promotion_daily_bids where cycle_id=$1 and frozen_rank is not null",[cycle])).rows[0].n,10);
 const frozenBoard=await board();
 await pool.query('update vendors set is_public_directory=false where id=$1',[frozenBoard.daily[0].vendor_id]);
 const remaining=await board();assert.equal(remaining.daily.length,9);assert.equal(remaining.daily[0].rank,2);
 await pool.query('update vendors set is_public_directory=true where id=$1',[frozenBoard.daily[0].vendor_id]);
 const winner=race[0].status==='fulfilled'?'o1':'o12';
 const winnerBody=winner==='o1'?bid('49900','1900',cycle):bid('49900','1000',cycle);
 assert.deepEqual(await run(winner,winner==='o1'?'race_cap_a':'race_cap_b',winnerBody),race[winner==='o1'?0:1].value);
 await pool.query("update vendor_materials set mapping_status='verified' where vendor_id='v3'");
 await run('o3','topup_c',top);
 await assert.rejects(run('o3','empty_slot_frozen',bid('1000','1000',cycle)),/frozen/);
 assert.equal((await w.getTestWallet('o3')).balance_paise,'100000');
 // Shift time consistently to simulate exact expiry, not clock-only mutation.
 await pool.query("update promotion_board_cycles set starts_at=starts_at-interval '31 days',frozen_at=frozen_at-interval '31 days',ends_at=ends_at-interval '31 days' where id=$1",[cycle]);
 await pool.query("update promotion_daily_bids set bid_day=bid_day-31,accepted_at=accepted_at-interval '31 days' where cycle_id=$1",[cycle]);
 q=await quote('o1');assert.equal(q.own_paise,'0');assert.equal(q.min_paise,'1000');assert.notEqual(q.cycle_token,cycle);
 await assert.rejects(run('o1','old_after_expiry',bid('49900','49900',cycle)),/cycle changed/);
 const newCycleReceipt=await run('o1','new_after_expiry',bid('1000','1000',q.cycle_token));
 assert.notEqual(newCycleReceipt.cycle_id,cycle);
 assert.equal((await pool.query("select count(*)::int n from promotion_board_cycles")).rows[0].n,2);
 await run('o1','extra_topup',top);
 const beforePremium=BigInt((await w.getTestWallet('o1')).balance_paise);
 const premium=await run('o1','diamond_1',{kind:'diamond'});assert.equal(BigInt(premium.balance_paise),beforePremium-50000n);
 assert.equal((await pool.query("select price_paise,((ends_at at time zone 'Asia/Kolkata')=(starts_at at time zone 'Asia/Kolkata')+interval '1 month') correct, v.is_verified from promotion_premium_entitlements p join vendors v on p.vendor_id=v.id where vendor_id='v1'")).rows[0].correct,true);
 await assert.rejects(run('o1','diamond_2',{kind:'diamond'}),/already active/);
 assert.equal((await pool.query("select count(*)::int n from vendors where is_verified")).rows[0].n,0);
 const expectedWallet=premium.balance_paise;
 // Real signed-session route entry: the caller cannot select another vendor.
 await pool.query(`insert into users(id,org_id,email,hashed_password,full_name,role,is_active,is_verified,token_version,created_at,updated_at)
 values('usr_a','o1','a@example.test','unused','A','vendor_admin',true,true,0,now(),now()),('usr_b','o2','b@example.test','unused','B','vendor_admin',true,true,0,now(),now()),('usr_c','o3','c@example.test','unused','C','vendor',true,true,0,now(),now());`);
 process.env.JWT_SECRET_KEY='disposable-sponsor-session-test-secret-2027';
 const {signToken}=require('../src/lib/server-auth.ts'),{NextRequest}=require('next/server');
 const route=require('../src/app/api/v1/sponsorship/test-wallet/route.ts');
 const req=(user,method='GET',body)=>new NextRequest('http://localhost/api/v1/sponsorship/test-wallet',{method,headers:{...(user?{Authorization:'Bearer '+signToken({sub:user,tv:0})}:{}),'Idempotency-Key':'route_test_unique_123','Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
 assert.equal((await route.GET(req(null))).status,401);
 assert.equal((await route.GET(req('usr_c'))).status,403);
 let res=await route.GET(req('usr_a'));assert.equal(res.status,200);assert.equal((await res.json()).balance_paise,expectedWallet);
 for(let x=49000n;x<=49800n;x+=100n){res=await route.POST(req('usr_a','POST',bid(String(x),String(x-1000n),newCycleReceipt.cycle_id)));assert.equal(res.status,400);assert.match(await res.text(),/reserved/);}
 assert.equal((await w.getTestWallet('o1')).balance_paise,expectedWallet);
 res=await route.POST(req('usr_a','POST',{kind:'topup',amount_paise:'10000',vendor_id:'v2',org_id:'o2'}));assert.equal(res.status,200);assert.equal((await res.json()).balance_paise,(BigInt(expectedWallet)+10000n).toString());
 res=await route.GET(req('usr_b'));assert.equal(res.status,200);assert.notEqual((await res.json()).balance_paise,(BigInt(expectedWallet)+10000n).toString());
 const discovery=require('../src/lib/sponsorship-query.ts');
 const rows=await pool.query(discovery.promotionDiscoverySql,[JSON.stringify([scope]),'',false]);assert.equal(discovery.parseBoard(rows.rows[0]).diamond.length,0);
 const local=await pool.query(discovery.promotionDiscoverySql,[JSON.stringify([scope]),'',true]);assert.equal(discovery.parseBoard(local.rows[0]).diamond[0].vendor_id,'v1');
 process.env.SPONSORSHIP_TEST_WALLET_ENABLED='0';assert.equal((await route.GET(req('usr_a'))).status,403);

 }finally{await pool.end();}
});
