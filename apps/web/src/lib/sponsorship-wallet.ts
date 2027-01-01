import {createHash} from 'node:crypto';
import {sql,sqlOne,newId,withSqlTransaction} from '@/lib/neon';
import {amount,bidDebit,DIAMOND_PAISE,nextMinimum,PromotionRuleError,testWalletEnabled,TOPUP_CHOICES} from './sponsorship-rules';

type Scope = {kind:'material_subcategory'|'service_category',id:string};
type Command =
  | {kind:'topup';amount_paise:string}
  | {kind:'diamond'}
  | {kind:'bid';scope:Scope;bid_day:string;amount_paise:string;expected_debit_paise:string};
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
    if(typeof body.bid_day!=='string'||!/^\d{4}-\d{2}-\d{2}$/.test(body.bid_day))throw new PromotionRuleError('Refresh the current bid board.');
    return {kind:'bid',scope:parseScope(body.scope),bid_day:body.bid_day,amount_paise:amount(body.amount_paise).toString(),expected_debit_paise:amount(body.expected_debit_paise).toString()};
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
  const row=await sqlOne<any>(`with clock as (select clock_timestamp() as ts), active as (
       select b.* from promotion_daily_bids b join vendors v on v.id=b.vendor_id and v.is_active and v.is_public_directory
       cross join clock c where b.scope_kind=$1 and b.scope_id=$2 and b.state='confirmed' and b.ledger_ref is not null
       and b.bid_day=(c.ts at time zone 'Asia/Kolkata')::date and b.accepted_at<=c.ts
       and b.accepted_at>=((c.ts at time zone 'Asia/Kolkata')::date::timestamp at time zone 'Asia/Kolkata')
       and (exists(select 1 from vendor_materials vm join materials m on m.id=vm.material_id and m.is_active where $1='material_subcategory' and vm.vendor_id=b.vendor_id and m.subcategory_id=$2 and vm.is_active and vm.mapping_status='verified')
       or exists(select 1 from vendor_product_listings p join materials m on m.id=p.material_id and m.is_active where $1='material_subcategory' and p.vendor_id=b.vendor_id and m.subcategory_id=$2 and p.is_active and p.listing_status='approved')
       or exists(select 1 from vendor_services vs join services s on s.id=vs.service_id and s.is_active where $1='service_category' and vs.vendor_id=b.vendor_id and s.service_category_id=$2 and vs.is_active and vs.mapping_status='verified'))
     ) select (c.ts at time zone 'Asia/Kolkata')::date::text as bid_day,c.ts,
      (((c.ts at time zone 'Asia/Kolkata')::date+1)::timestamp at time zone 'Asia/Kolkata') as closes_at,
      coalesce((select max(cumulative_amount_paise) from active),0)::text leader,
      coalesce((select max(cumulative_amount_paise) from active where vendor_id=$3),0)::text own
     from clock c`,[scope.kind,scope.id,vendor]);
  return row!;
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
  return {test_only:true,balance_paise:cash.toString(),entries,quote:b?{day:b.bid_day,closes_at:b.closes_at,leader_paise:b.leader,own_paise:b.own,min_paise:nextMinimum(BigInt(b.leader),BigInt(b.own)).toString()}:null};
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
      details={...entitlement,price_paise:DIAMOND_PAISE.toString()};
    }else{
      const b=await boardPrice(vendor,command.scope,true);
      if(b.bid_day!==command.bid_day)throw new PromotionRuleError('Daily board reset. Refresh before bidding.',409);
      const total=amount(command.amount_paise);
      delta=-bidDebit(total,BigInt(b.leader),BigInt(b.own),cash);
      if(-delta!==amount(command.expected_debit_paise))throw new PromotionRuleError('Your bid credit changed. Review the new charge.',409);
      // Recheck actual wall-clock at insert, so waiting across midnight cannot
      // publish a late bid or silently charge the new day.
      const inserted=await sqlOne<any>(`with c as (select clock_timestamp() ts)
        insert into promotion_daily_bids(id,vendor_id,scope_kind,scope_id,bid_day,cumulative_amount_paise,state,ledger_ref,accepted_at)
        select $1,$2,$3,$4,$5::date,$6,'confirmed',$7,c.ts from c where (c.ts at time zone 'Asia/Kolkata')::date=$5::date returning id`,
        [newId('ptb'),vendor,command.scope.kind,command.scope.id,b.bid_day,total.toString(),'TEST:'+id]);
      if(!inserted)throw new PromotionRuleError('Daily board reset. Refresh before bidding.',409);
      details={bid_day:b.bid_day,scope:command.scope,total_paise:total.toString(),credit_paise:b.own,bid_id:inserted.id};
    }
    const receipt={test_only:true,id,kind:command.kind,delta_paise:delta.toString(),balance_paise:(cash+delta).toString(),...details};
    await sql(`insert into promotion_test_ledger(id,vendor_id,request_key,request_hash,kind,delta_paise,receipt) values($1,$2,$3,$4,$5,$6,$7::json)`,
      [id,vendor,key,hash,command.kind,delta.toString(),JSON.stringify(receipt)]);
    return receipt;
  });
}
