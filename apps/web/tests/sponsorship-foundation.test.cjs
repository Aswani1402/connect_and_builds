const fs=require('node:fs');const path=require('node:path');const Module=require('node:module');const ts=require('typescript');const assert=require('node:assert/strict');const {test}=require('node:test');
const src=path.resolve(__dirname,'../src');const orig=Module._load;Module._load=function(r,p,m){if(r.startsWith('@/'))r=path.join(src,r.slice(2));return orig.call(this,r,p,m)};
Module._extensions['.ts']=(m,f)=>m._compile(ts.transpileModule(fs.readFileSync(f,'utf8'),{fileName:f,compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022,esModuleInterop:true}}).outputText,f);
const policy=require('../src/lib/sponsorship-policy.ts');const q=require('../src/lib/sponsorship-query.ts');
test('Diamond is separate from daily rank; priority only reorders existing recipients and preserves removal',()=>{
 const matches=[{vendor_id:'b',badge:'gold',rank:1},{vendor_id:'d',badge:'bronze',rank:3},{vendor_id:'a',badge:'diamond',rank:null},{vendor_id:'b',badge:'diamond',rank:null},{vendor_id:'ineligible',badge:'diamond',rank:null}];
 assert.deepEqual(policy.bestMatches(matches).map(x=>[x.vendor_id,x.badge]),[['a','diamond'],['b','diamond'],['ineligible','diamond'],['d','bronze']]);
 assert.deepEqual(policy.prioritizeExisting([{id:'c'},{id:'a'},{id:'d'},{id:'b'}],matches).map(x=>x.id),['a','b','d','c']);
 assert.deepEqual(policy.prioritizeExisting([{id:'c'},{id:'a'}],matches).map(x=>x.id),['a','c']);
 assert.deepEqual([1,2,3,4,10].map(policy.dailyBadge),['gold','silver','bronze','top10','top10']);
 assert.equal(policy.formatBid('50000'),'₹500');assert.equal(policy.formatBid('1005'),'₹10.05');
});
test('strict catalogue target validation and duplicate removal; reject broad or injected IDs',()=>{
 assert.deepEqual(q.cleanTargets([{kind:'material',id:'mat-1'},{kind:'material',id:'mat-1'}],true),[{kind:'material',id:'mat-1'}]);
 for(const input of [[{kind:'material',id:"x' OR 1=1"}],[{kind:'material_subcategory',id:'sub'}],[{kind:'material',id:''}],{},Array(61).fill({kind:'material',id:'m'})])assert.throws(()=>q.cleanTargets(input,true),q.SponsorInputError);
});
test('routes fail closed for not-enabled, authenticate private views and never send or charge',()=>{
 const read=f=>fs.readFileSync(path.join(src,'app/api/v1/sponsorship',f,'route.ts'),'utf8');
 assert.match(read('board'),/if \(!promotionEnabled\(\)\) return json\(inactiveBoard/);
 assert.match(read('matches'),/getAuthUser\(req\)/);assert.match(read('matches'),/user\.org_type!==\s*'builder'/);
 assert.match(read('me'),/where org_id=\$1 and is_active=true.*\[user.org_id\]/);
 for(const route of ['board','matches','me']) assert.doesNotMatch(read(route),/insert into|update promotion|notifyInvitation|sendTemplateMessage|payment_provider/);
});
const url=process.env.CB_SPONSORSHIP_TEST_DATABASE_URL;
if(!url)test.skip('PostgreSQL verified scope and cycle integration (disposable migration required)',()=>{});
else test('PostgreSQL: approved item/category, Diamond/current cycle, top ten, tie, separate badge, expiry and no private fields', {timeout:90000}, async t=>{
 const parsed=new URL(url);assert.equal(parsed.hostname,'127.0.0.1');assert.match(parsed.pathname,/^\/nb_test_sponsor_[a-z0-9_]+$/);
 const {Pool}=require('pg');const pool=new Pool({connectionString:url});
 try{
  assert.equal((await pool.query('select current_database()')).rows[0].current_database,parsed.pathname.slice(1));
  assert.equal((await pool.query('select version_num from alembic_version')).rows[0].version_num,'0054_promotion_cycles');
  assert.equal((await pool.query('select count(*)::int from promotion_daily_bids')).rows[0].count,0,'Empty migrated fixture required');
  await pool.query(`insert into material_categories(id,name,slug,created_at,updated_at) values('cat_sp','Test material category','test-sponsor',now(),now());
    insert into material_subcategories(id,category_id,name,slug,created_at,updated_at) values('sub_sp','cat_sp','Bricks','bricks',now(),now()),('sub_other','cat_sp','Pipes','pipes',now(),now());
    insert into materials(id,category_id,subcategory_id,name,unit,is_active,created_at,updated_at) values('m1','cat_sp','sub_sp','Block A','Nos',true,now(),now()),('m2','cat_sp','sub_sp','Block B','Nos',true,now(),now()),('m3','cat_sp','sub_other','Pipe A','Nos',true,now(),now());
    insert into service_categories(id,name,slug,sort_order,is_active,created_at,updated_at) values('sc_sp','Earthworks','earthworks',0,true,now(),now());
    insert into services(id,service_category_id,name,slug,provider_type,pricing_unit,is_active,created_at,updated_at) values('s1','sc_sp','Excavator','excavator','equipment_rental','Hour',true,now(),now());
    insert into vendors(id,name,phone,town,pincode,district,state,verification_status,is_verified,whatsapp_opt_in,is_active,is_public_directory,created_at,updated_at)
      select 'v'||n,'Vendor '||n,'0000000000',case when n=11 then 'Other town' else 'Nagercoil' end,'629001','Kanyakumari','Tamil Nadu','unverified',false,false,n<>15,n<>16,now(),now() from generate_series(1,16) n;
    insert into vendor_materials(id,vendor_id,material_id,mapping_status,is_active,created_at,updated_at)
      select 'map'||n,'v'||n,case when n=13 then 'm2' else 'm1' end,case when n=14 then 'candidate' else 'verified' end,true,now(),now() from generate_series(1,16) n;
    insert into vendor_services(id,vendor_id,service_id,mapping_status,is_active,created_at,updated_at) values('sv_map1','v4','s1','verified',true,now(),now());
    insert into promotion_premium_entitlements(id,vendor_id,price_paise,state,payment_ref,starts_at,ends_at) values
      ('p4','v4',50000,'confirmed','fixture_p4',now()-interval '1 day',now()+interval '1 day'),('p12','v12',10000,'confirmed','fixture_p12',now()-interval '1 day',now()+interval '1 day'),
      ('p13','v13',50000,'confirmed','fixture_p13',now()-interval '1 day',now()+interval '1 day'),('p14','v14',50000,'confirmed','fixture_p14',now()-interval '1 day',now()+interval '1 day'),('p15','v15',50000,'confirmed','fixture_p15',now()-interval '1 day',now()+interval '1 day'),('p16','v16',50000,'confirmed','fixture_p16',now()-interval '1 day',now()+interval '1 day'),('p2','v2',10000,'confirmed','fixture_p2',now()-interval '2 days',now()-interval '1 day'),('p3','v3',10000,'pending',null,now()-interval '1 day',now()+interval '1 day');
    insert into promotion_board_cycles(id,scope_kind,scope_id,test_only,starts_at) values('cycle001','material_subcategory','sub_sp',false,now()-interval '3 days');
    insert into promotion_daily_bids(id,vendor_id,scope_kind,scope_id,bid_day,cumulative_amount_paise,state,ledger_ref,accepted_at,cycle_id)
      select 'b'||n,'v'||n,'material_subcategory','sub_sp',(now() at time zone 'Asia/Kolkata')::date,case when n>=13 then 30000+n when n in(2,3) then 19000 else 21000-n*1000 end,'confirmed','fixture_b'||n,now()-case when n=2 then interval '2 days' else interval '1 day' end  , 'cycle001' from generate_series(1,16)n;
    insert into promotion_daily_bids(id,vendor_id,scope_kind,scope_id,bid_day,cumulative_amount_paise,state,ledger_ref,accepted_at) values
    ('old','v12','material_subcategory','sub_sp',(now() at time zone 'Asia/Kolkata')::date-1,900000,'confirmed','fixture_old',now()-interval '1 day'),
    ('future','v12','material_subcategory','sub_sp',(now() at time zone 'Asia/Kolkata')::date+1,800000,'confirmed','fixture_future',now()+interval '1 day'),
    ('pending','v12','material_subcategory','sub_sp',(now() at time zone 'Asia/Kolkata')::date,700000,'pending',null,null),
    ('voided','v12','material_subcategory','sub_sp',(now() at time zone 'Asia/Kolkata')::date,600000,'void','fixture_voided',now()),
    ('duplicate','v1','material_subcategory','sub_sp',(now() at time zone 'Asia/Kolkata')::date,1000,'confirmed','fixture_duplicate',now());`);
  async function board(targets,town=''){const result=await pool.query(q.promotionDiscoverySql,[JSON.stringify(targets),town,false]);return q.parseBoard(result.rows[0]);}
  const category=await board([{kind:'material_subcategory',id:'sub_sp'}]);
  assert.equal(category.scope_name,'Bricks');assert.equal(category.daily.length,10);assert.equal(category.daily[0].vendor_id,'v13');assert.equal(category.daily[0].badge,'gold');assert.equal(category.daily[1].vendor_id,'v1');assert.equal(category.daily[2].vendor_id,'v2');assert.equal(category.daily[2].badge,'bronze');assert.equal(category.daily[3].vendor_id,'v3');
  assert.deepEqual(category.diamond.map(v=>v.vendor_id).sort(),['v13','v4']);assert.equal(category.diamond[0].bid_amount_paise,null);
  const exact=await board([{kind:'material',id:'m1'}]);assert.equal(exact.daily.length,9);assert.equal(exact.daily[0].rank,2);assert.deepEqual(exact.diamond.map(v=>v.vendor_id).sort(),['v4']);
  assert.equal((await board([{kind:'material',id:'m3'}])).daily.length,0);assert.equal((await board([{kind:'service',id:'s1'}])).diamond[0].vendor_id,'v4');
  assert.equal((await board([{kind:'material_subcategory',id:'sub_sp'}],'Other town')).diamond.length,0);
  // Verify archived historical legacy bids and frozen gap policy.
  await pool.query("update promotion_board_cycles set frozen_at=now(),ends_at=now()+interval '720 hours' where id='cycle001'");
  await pool.query(`update promotion_daily_bids set frozen_rank=case vendor_id when 'v13' then 1 when 'v1' then 2 when 'v2' then 3 when 'v3' then 4 else null end where cycle_id='cycle001'`);
  let frozen=await board([{kind:'material_subcategory',id:'sub_sp'}]);assert.equal(frozen.frozen,true);assert.equal(frozen.daily.length,4);
  await pool.query("update vendors set is_active=false where id='v13'");
  frozen=await board([{kind:'material_subcategory',id:'sub_sp'}]);assert.equal(frozen.daily[0].rank,2);assert.equal(frozen.daily.length,3);
  await pool.query("update promotion_board_cycles set starts_at=now()-interval '32 days',frozen_at=now()-interval '31 days',ends_at=now()-interval '1 day' where id='cycle001'");
  assert.equal((await board([{kind:'material_subcategory',id:'sub_sp'}])).daily.length,0);
  assert.equal(Object.keys(category.daily[0]).some(k=>['payment_ref','ledger_ref','phone','org_id'].includes(k)),false);
  assert.equal(new Set(category.daily.map(v=>v.vendor_id)).size,category.daily.length);
  await assert.rejects(pool.query(`insert into promotion_premium_entitlements(id,vendor_id,price_paise,state,starts_at,ends_at)values('bad','v1',50000,'confirmed',now(),now()+interval '1 day')`));
  await assert.rejects(pool.query(`insert into promotion_daily_bids(id,vendor_id,scope_kind,scope_id,bid_day,cumulative_amount_paise,state)values('bad','v1','material_subcategory','sub_sp',current_date,1000,'confirmed')`));
  t.diagnostic('Confirmed paid fixture records only; persistent category cycle; top 10; stable tie; exact material/service and active public mapped vendors; no payment or contact data.');
 }finally{await pool.end();}
});
