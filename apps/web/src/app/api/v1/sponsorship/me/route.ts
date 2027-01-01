import { NextRequest, NextResponse } from 'next/server';
import { getAuthUser, isVendor } from '@/lib/server-auth';
import { sqlOne, sql } from '@/lib/neon';
import { testWalletEnabled } from '@/lib/sponsorship-rules';
import { promotionEnabled } from '@/lib/sponsorship';
export const runtime='nodejs'; export const dynamic='force-dynamic';
const json=(body:unknown,status=200)=>NextResponse.json(body,{status,headers:{'Cache-Control':'private, no-store'}});
export async function GET(req:NextRequest) {
  try {
    const user=await getAuthUser(req);if(!user)return json({detail:'Sign in as a vendor.'},401);
    if(user.org_type!=='vendor'||!isVendor(user))return json({detail:'Vendor account required.'},403);
    if(!promotionEnabled())return json({enabled:false,premium:null,bids:[]});
    const vendor=await sqlOne<any>('select id from vendors where org_id=$1 and is_active=true',[user.org_id]);
    if(!vendor)return json({enabled:true,premium:null,bids:[]});
    const [premium,bids]=await Promise.all([
      sqlOne<any>(`select price_paise::text,state,starts_at,ends_at from promotion_premium_entitlements where vendor_id=$1 and state='confirmed' and price_paise=50000 and payment_ref is not null and ($2::boolean or payment_ref not like 'TEST:%') and starts_at<=now() and ends_at>now() order by ends_at desc,id asc limit 1`,[vendor.id,testWalletEnabled()]),
      sql<any>(`select b.scope_kind,b.scope_id,coalesce(m.name,s.name,'Category') as scope_name,b.bid_day::text,b.cumulative_amount_paise::text,b.state,b.accepted_at,case when c.id is null then 'legacy history' when c.ends_at<=now() then 'archived' when c.frozen_at is not null then 'frozen' else 'open' end as cycle_status from promotion_daily_bids b left join promotion_board_cycles c on c.id=b.cycle_id left join material_subcategories m on b.scope_kind='material_subcategory' and m.id=b.scope_id left join service_categories s on b.scope_kind='service_category' and s.id=b.scope_id where b.vendor_id=$1 and ($2::boolean or b.ledger_ref is null or b.ledger_ref not like 'TEST:%') order by b.created_at desc limit 50`,[vendor.id,testWalletEnabled()])
    ]);
    return json({enabled:true,premium:premium||null,bids,test_wallet_enabled:testWalletEnabled() && user.role==='vendor_admin'});
  }catch{return json({detail:'Sponsorship details unavailable.'},503);}
}
