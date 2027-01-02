import {createHash} from 'node:crypto';
import {sql,sqlOne,newId,withSqlTransaction} from '@/lib/neon';
import {amount,bidDebit,DIAMOND_PAISE,MAX_BID,nextMinimum,PromotionRuleError,testWalletEnabled,TOPUP_CHOICES,validateBidAmount} from './sponsorship-rules';

type Scope = {kind:'material_subcategory'|'service_category',id:string};
type Command =
  | {kind:'topup';amount_paise:string}
  | {kind:'diamond'}
  | {kind:'bid';scope:Scope;cycle_token:string;amount_paise:string;expected_debit_paise:string};
export function parseScope(input:any): Scope {
  if (!input || !['material_subcategory','service_category'].includes(input.kind) ||
    typeof input.id!=='string' || !/^[\w-]{1,32}$/.test(input.id)) throw new PromotionRuleError('Select a valid category.');
  return {kind:input.kind,id:input.id};
}
export function parseCommand(body:any): Command {
  if(body?.kind==='topup'){
    const value=amount(body.amount_paise);
    if(!TOPUP_CHOICES.includes(value))throw new PromotionRuleError('Choose a listed test top-up.');
    return {kind:'topup',amount_paise:value.toString()};
  }
  if(body?.kind==='diamond')return {kind:'diamond'};
  if(body?.kind==='bid'){
    if(typeof body.cycle_token!=='string'||!/^(?:new:(?:none|[A-Za-z0-9_-]{1,32})|[A-Za-z0-9_-]{1,32})$/.test(body.cycle_token))throw new PromotionRuleError('Refresh the current bid board.');
    const total=amount(body.amount_paise);validateBidAmount(total);
    return {kind:'bid',scope:parseScope(body.scope),cycle_token:body.cycle_token,amount_paise:total.toString(),expected_debit_paise:amount(body.expected_debit_paise).toString()};
  }
  throw new PromotionRuleError('Unknown test action.');
}
async function guard(){
  if(!testWalletEnabled())throw new PromotionRuleError('Test wallet is disabled; real payment is not available.',403);
  const row=await sqlOne<any>('select current_database() as db');
  if(row?.db!==new URL(process.env.DATABASE_URL!).pathname.slice(1))throw new PromotionRuleError('Test database mismatch.',403);
}
async function vendorForOrg(org:string,lock=false){
  // Never take ownership or vendor identity from the request body.
  const rows=await sql<any>(`select id from vendors where org_id=$1 and is_active=true and is_public_directory=true order by id limit 2 ${lock?'for update':''}`,[org]);
  if(rows.length!==1)throw new PromotionRuleError('One active public vendor profile is required.',403);
  return rows[0].id as string;
}
const eligibleSql = `
select exists(
 select 1 from vendor_materials vm join materials m on m.id=vm.material_id and m.is_active
 where $1='material_subcategory' and vm.vendor_id=$3 and m.subcategory_id=$2 and vm.is_active and vm.mapping_status='verified'
 union all select 1 from vendor_product_listings p join materials m on m.id=p.material_id and m.is_active
 where $1='material_subcategory' and p.vendor_id=$3 and m.subcategory_id=$2 and p.is_active and p.listing_status='approved'
 union all select 1 from vendor_services vs join services s on s.id=vs.service_id and s.is_active
 where $1='service_category' and vs.vendor_id=$3 and s.service_category_id=$2 and vs.is_active and vs.mapping_status='verified'
) as eligible`;
async function boardPrice(vendor:string,scope:Scope,lock:boolean){
  // Existing category row is the serialization point, taken before pricing;
  // no clock captured before waiting on the lock. All writers use this lock.
  const category=await sqlOne<any>(scope.kind==='material_subcategory'
    ? 'select id from material_subcategories where id=$1 '+(lock?'for update':'')
    : 'select id from service_categories where id=$1 and is_active=true '+(lock?'for update':''),[scope.id]);
  if(!category||!(await sqlOne<any>(eligibleSql,[scope.kind,scope.id,vendor]))?.eligible)
    throw new PromotionRuleError('Your approved catalogue does not match this category.',403);
  // The time, cycle and all price data are taken after the category lock.
  const cycle=await sqlOne<any>(`select *, ends_at is not null and ends_at<=clock_timestamp() as expired
    from promotion_board_cycles where scope_kind=$1 and scope_id=$2 and test_only=true
    order by starts_at desc,id desc limit 1`,[scope.kind,scope.id]);
  const active=cycle&&!cycle.expired?cycle:null;
  const own=active?await sqlOne<any>(`select coalesce(max(cumulative_amount_paise),0)::text own from promotion_daily_bids
      where cycle_id=$1 and vendor_id=$2 and state='confirmed' and ledger_ref like 'TEST:%'`,[active.id,vendor]):null;
  const bids=active?await rankedBids(active.id,scope):[];
  return {cycle_id:active?.id??null,cycle_token:active?.id??('new:'+ (cycle?.id??'none')),
    frozen:!!active?.frozen_at,closes_at:active?.ends_at??null,leader:bids[0]?.amount??'0',
    own:own?.own??'0',bids};
}
// Same category eligibility as discovery. Snapshot only the eligible confirmed
// distinct vendors; immutable frozen ranks survive later listing changes.
async function rankedBids(cycle:string,scope:Scope){
 return sql<any>(`with own as (
    select b.id,b.vendor_id,b.cumulative_amount_paise,b.accepted_at,
      row_number() over(partition by b.vendor_id order by b.cumulative_amount_paise desc,b.accepted_at asc,b.id asc) as n
    from promotion_daily_bids b join vendors v on v.id=b.vendor_id and v.is_active and v.is_public_directory
    where b.cycle_id=$1 and b.state='confirmed' and b.ledger_ref like 'TEST:%'
    and (exists(select 1 from vendor_materials vm join materials m on m.id=vm.material_id and m.is_active where $2='material_subcategory' and vm.vendor_id=b.vendor_id and m.subcategory_id=$3 and vm.is_active and vm.mapping_status='verified')
    or exists(select 1 from vendor_product_listings p join materials m on m.id=p.material_id and m.is_active where $2='material_subcategory' and p.vendor_id=b.vendor_id and m.subcategory_id=$3 and p.is_active and p.listing_status='approved')
    or exists(select 1 from vendor_services vs join services s on s.id=vs.service_id and s.is_active where $2='service_category' and vs.vendor_id=b.vendor_id and s.service_category_id=$3 and vs.is_active and vs.mapping_status='verified')))
   select id,vendor_id,cumulative_amount_paise::text amount from own where n=1 order by cumulative_amount_paise desc,accepted_at asc,id asc`,[cycle,scope.kind,scope.id]);
}
async function balance(vendor:string){
  const b=await sqlOne<any>('select coalesce(sum(delta_paise),0)::text as balance from promotion_test_ledger where vendor_id=$1',[vendor]);
  return BigInt(b.balance);
}
export async function getTestWallet(org:string,scope?:Scope){
  await guard();
  const vendor=await vendorForOrg(org);
  const [cash,entries]=await Promise.all([balance(vendor),sql<any>('select kind,delta_paise::text,created_at,receipt from promotion_test_ledger where vendor_id=$1 order by created_at desc,id desc limit 50',[vendor])]);
  const b=scope?await boardPrice(vendor,scope,false):null;
  return {test_only:true,balance_paise:cash.toString(),entries,quote:b?{cycle_token:b.cycle_token,frozen:b.frozen,closes_at:b.closes_at,leader_paise:b.leader,own_paise:b.own,min_paise:nextMinimum(BigInt(b.leader),BigInt(b.own)).toString(),cap_paise:MAX_BID.toString()}:null};
}
export async function executeTestCommand(org:string,key:string,command:Command){
  if(!/^[A-Za-z0-9_-]{16,80}$/.test(key))throw new PromotionRuleError('Supply a valid idempotency key.');
  if(!testWalletEnabled())throw new PromotionRuleError('Test wallet disabled.',403);
  return withSqlTransaction(async()=>{
    await guard();
    const vendor=await vendorForOrg(org,true);
    const hash=createHash('sha256').update(JSON.stringify(command)).digest('hex');
    const old=await sqlOne<any>('select request_hash,receipt from promotion_test_ledger where vendor_id=$1 and request_key=$2',[vendor,key]);
    if(old){if(old.request_hash!==hash)throw new PromotionRuleError('Request key already used for a different action.',409);return old.receipt;}
    const cash=await balance(vendor);
    let delta:bigint,details:Record<string,unknown>={};
    const id=newId('ptl');
    if(command.kind==='topup'){
      delta=amount(command.amount_paise);
      if(cash+delta>BigInt(10_000_000))throw new PromotionRuleError('Test wallet limit reached.');
    }else if(command.kind==='diamond'){
      const active=await sqlOne<any>(`select id from promotion_premium_entitlements where vendor_id=$1 and state='confirmed' and price_paise=50000 and ends_at>clock_timestamp() limit 1`,[vendor]);
      if(active)throw new PromotionRuleError('Diamond is already active. No automatic renewal.',409);
      delta=-DIAMOND_PAISE;
      if(cash+delta<BigInt(0))throw new PromotionRuleError('Insufficient test wallet balance.',409);
      const entitlement=await sqlOne<any>(`with c as (select clock_timestamp() ts)
        insert into promotion_premium_entitlements(id,vendor_id,price_paise,state,payment_ref,starts_at,ends_at)
        select $1,$2,50000,'confirmed',$3,c.ts,((c.ts at time zone 'Asia/Kolkata')+interval '1 month') at time zone 'Asia/Kolkata' from c
        returning starts_at,ends_at`,[newId('ptp'),vendor,'TEST:'+id]);
      details={starts_at:new Date(entitlement.starts_at).toISOString(),ends_at:new Date(entitlement.ends_at).toISOString(),price_paise:DIAMOND_PAISE.toString()};
    }else{
      const b=await boardPrice(vendor,command.scope,true);
      if(b.cycle_token!==command.cycle_token)throw new PromotionRuleError('Board cycle changed. Refresh before bidding.',409);
      if(b.frozen)throw new PromotionRuleError('Board frozen for 30 days; bidding is closed.',409);
      const total=amount(command.amount_paise);
      delta=-bidDebit(total,BigInt(b.leader),BigInt(b.own),cash);
      if(-delta!==amount(command.expected_debit_paise))throw new PromotionRuleError('Your bid credit changed. Review the new charge.',409);
      // Existing equally priced accepted bids win ties. Never charge a bid
      // that won't enter the public Top10 at the time of acceptance.
      if(b.bids.filter(x=>x.vendor_id!==vendor && BigInt(x.amount)>=total).length>=10)
        throw new PromotionRuleError('Bid would not enter the paid Top 10. Choose a higher amount.',409);
      const cycleId=b.cycle_id??newId('ptc');
      if(!b.cycle_id)await sql(`insert into promotion_board_cycles(id,scope_kind,scope_id,test_only,starts_at)
        values($1,$2,$3,true,clock_timestamp())`,[cycleId,command.scope.kind,command.scope.id]);
      const inserted=await sqlOne<any>(`with c as (select clock_timestamp() ts)
        insert into promotion_daily_bids(id,vendor_id,scope_kind,scope_id,bid_day,cycle_id,cumulative_amount_paise,state,ledger_ref,accepted_at)
        select $1,$2,$3,$4,(c.ts at time zone 'Asia/Kolkata')::date,$5,$6,'confirmed',$7,c.ts from c returning id,accepted_at`,
        [newId('ptb'),vendor,command.scope.kind,command.scope.id,cycleId,total.toString(),'TEST:'+id]);
      let closesAt=null;
      if(total===MAX_BID){
        const winners=(await rankedBids(cycleId,command.scope)).slice(0,10);
        if(winners[0]?.id!==inserted.id)throw new PromotionRuleError('Eligibility changed; refresh before bidding.',409);
        for(const [index,winner] of winners.entries())await sql('update promotion_daily_bids set frozen_rank=$1 where id=$2',[index+1,winner.id]);
        // Exactly 30 * 24 hours even in sessions within DST zones.
        const frozen=await sqlOne<any>(`update promotion_board_cycles set frozen_at=b.accepted_at,
          ends_at=b.accepted_at+interval '720 hours' from promotion_daily_bids b where promotion_board_cycles.id=$1 and frozen_at is null and b.id=$2 and b.cycle_id=$1 returning promotion_board_cycles.ends_at`,[cycleId,inserted.id]);
        if(!frozen)throw new PromotionRuleError('Board already frozen.',409);
        closesAt=new Date(frozen.ends_at).toISOString();
      }
      details={cycle_id:cycleId,scope:command.scope,total_paise:total.toString(),credit_paise:b.own,bid_id:inserted.id,frozen:total===MAX_BID,closes_at:closesAt};
    }
    const receipt={test_only:true,id,kind:command.kind,delta_paise:delta.toString(),balance_paise:(cash+delta).toString(),...details};
    await sql(`insert into promotion_test_ledger(id,vendor_id,request_key,request_hash,kind,delta_paise,receipt) values($1,$2,$3,$4,$5,$6,$7::json)`,
      [id,vendor,key,hash,command.kind,delta.toString(),JSON.stringify(receipt)]);
    return receipt;
  });
}
