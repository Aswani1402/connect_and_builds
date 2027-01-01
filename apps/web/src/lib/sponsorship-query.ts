import { dailyBadge, type SponsorCard, type SponsorBoard } from "./sponsorship-policy";
export type SponsorTarget = { kind: "material" | "service" | "material_subcategory" | "service_category"; id: string };
const kinds = new Set(["material", "service", "material_subcategory", "service_category"]);
export class SponsorInputError extends Error {}
export function cleanTargets(value: unknown, exactOnly = false): SponsorTarget[] {
  if (!Array.isArray(value) || value.length > 60) throw new SponsorInputError("Choose up to 60 catalogue items.");
  const result = new Map<string,SponsorTarget>();
  for (const item of value) {
    if (!item || !kinds.has(item.kind) || typeof item.id !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(item.id) || (exactOnly && item.kind !== "material" && item.kind !== "service")) throw new SponsorInputError("Use a valid catalogue ID.");
    result.set(item.kind+":"+item.id,{kind:item.kind,id:item.id});
  }
  return [...result.values()];
}
// One read-only snapshot. Rank within the material/service category first,
// then filter by exact item/locality. A mismatched or void/expired placement
// cannot gain a badge or enter the recommendation list. The vendor's paid
// status is not evidence of business or phone verification.
export const promotionDiscoverySql = `
with requested as (select * from jsonb_to_recordset($1::jsonb) as r(kind text,id text)),
clock as (select now() as current_time, (now() at time zone 'Asia/Kolkata')::date as day),
scopes as (
  select 'material_subcategory'::text as kind, s.id as scope_id, s.name as scope_name, m.id as exact_id
    from requested r join materials m on r.kind='material' and r.id=m.id and m.is_active
    join material_subcategories s on s.id=m.subcategory_id
  union all select 'material_subcategory',s.id,s.name,null::varchar from requested r join material_subcategories s on r.kind='material_subcategory' and r.id=s.id
  union all select 'service_category',c.id,c.name,s.id from requested r join services s on r.kind='service' and r.id=s.id and s.is_active join service_categories c on c.id=s.service_category_id and c.is_active
  union all select 'service_category',c.id,c.name,null::varchar from requested r join service_categories c on r.kind='service_category' and r.id=c.id and c.is_active
), scope_keys as (select distinct kind,scope_id,scope_name from scopes),
approved_items as (
  select 'material_subcategory'::text as kind, m.subcategory_id as scope_id, m.id as item_id, vm.vendor_id
    from vendor_materials vm join materials m on m.id=vm.material_id and m.is_active
    join scope_keys k on k.kind='material_subcategory' and k.scope_id=m.subcategory_id
    where vm.is_active and vm.mapping_status='verified'
  union select 'material_subcategory',m.subcategory_id,m.id,p.vendor_id
    from vendor_product_listings p join materials m on m.id=p.material_id and m.is_active
    join scope_keys k on k.kind='material_subcategory' and k.scope_id=m.subcategory_id
    where p.is_active and p.listing_status='approved'
  union select 'service_category',s.service_category_id,s.id,vs.vendor_id
    from vendor_services vs join services s on s.id=vs.service_id and s.is_active
    join scope_keys k on k.kind='service_category' and k.scope_id=s.service_category_id
    where vs.is_active and vs.mapping_status='verified'
), eligible as (
  select i.kind,i.scope_id,v.id as vendor_id,v.name,v.town,
         bool_or(s.exact_id is null or s.exact_id=i.item_id) as exact_match
  from approved_items i join scopes s on s.kind=i.kind and s.scope_id=i.scope_id
  join vendors v on v.id=i.vendor_id and v.is_active and v.is_public_directory
  group by i.kind,i.scope_id,v.id,v.name,v.town
 ), cycles as (
  select c.* from promotion_board_cycles c join scope_keys k on k.kind=c.scope_kind and k.scope_id=c.scope_id
  cross join clock t where c.test_only=$3::boolean and c.starts_at<=t.current_time and (c.ends_at is null or c.ends_at>t.current_time)
), confirmed as (
  select b.*,e.name,e.town,e.exact_match,c.frozen_at,
    row_number() over(partition by b.cycle_id,b.vendor_id order by b.cumulative_amount_paise desc,b.accepted_at asc,b.id asc) as own_rank
  from promotion_daily_bids b join cycles c on c.id=b.cycle_id and c.scope_kind=b.scope_kind and c.scope_id=b.scope_id
  join eligible e on e.kind=b.scope_kind and e.scope_id=b.scope_id and e.vendor_id=b.vendor_id cross join clock t
  where b.state='confirmed' and b.ledger_ref is not null and ($3::boolean or b.ledger_ref not like 'TEST:%')
    and b.accepted_at>=c.starts_at and b.accepted_at<=t.current_time
    and (c.frozen_at is null or b.frozen_rank is not null)
), ranked as (
  select *,case when frozen_at is not null then frozen_rank
   else row_number() over(partition by cycle_id order by cumulative_amount_paise desc,accepted_at asc,id asc) end as rank
   from confirmed where own_rank=1
), results as (
  select 'diamond'::text as kind,e.vendor_id,e.name,e.town,null::int as rank,null::text as bid_amount_paise
  from eligible e cross join clock t
  where e.exact_match and ($2::text='' or lower(trim(e.town))=lower(trim($2)))
    and exists(select 1 from promotion_premium_entitlements p where p.vendor_id=e.vendor_id and p.state='confirmed' and p.price_paise=50000 and p.payment_ref is not null and ($3::boolean or p.payment_ref not like 'TEST:%') and p.starts_at<=t.current_time and p.ends_at>t.current_time)
  union all
  select 'daily',vendor_id,name,town,rank::int,cumulative_amount_paise::text from ranked
  where rank<=10 and exact_match and ($2::text='' or lower(trim(town))=lower(trim($2)))
)
select (select coalesce(jsonb_agg(scope_name order by scope_name),'[]'::jsonb) from scope_keys) as scope_names,
       (select coalesce(jsonb_agg(to_jsonb(results) order by kind desc,rank asc nulls first,name asc,vendor_id),'[]'::jsonb) from results) as rows,
       (select ends_at from cycles order by starts_at desc,id desc limit 1) as closes_at,
       (select frozen_at is not null from cycles order by starts_at desc,id desc limit 1) as frozen from clock t`;
function array(value: unknown): any[] {
  const decoded = typeof value === 'string' ? JSON.parse(value) : value;
  if (!Array.isArray(decoded)) throw new Error('Invalid sponsorship result');
  return decoded;
}
export function parseBoard(raw: any): SponsorBoard {
  const rows = array(raw.rows), names = array(raw.scope_names);
  const card = (r: any): SponsorCard => ({vendor_id:String(r.vendor_id),name:String(r.name),town:typeof r.town==='string'?r.town:null,rank:r.kind==='diamond'?null:Number(r.rank),badge:r.kind==='diamond'?'diamond':dailyBadge(Number(r.rank)),bid_amount_paise:r.kind==='diamond'?null:String(r.bid_amount_paise)});
  const diamond = new Map<string,SponsorCard>(), daily: SponsorCard[] = [];
  for (const row of rows) {
    if (row.kind==='diamond') diamond.set(String(row.vendor_id),card(row));
    else if (row.kind==='daily' && Number.isInteger(Number(row.rank)) && Number(row.rank)>=1 && Number(row.rank)<=10 && /^\d+$/.test(String(row.bid_amount_paise))) daily.push(card(row));
  }
  return {enabled:true,scope_name:names.join(' / '),frozen:raw.frozen===true,closes_at:raw.closes_at?new Date(raw.closes_at).toISOString():null,diamond:[...diamond.values()],daily:daily.sort((a,b)=>(a.rank??99)-(b.rank??99)||a.vendor_id.localeCompare(b.vendor_id))};
}
