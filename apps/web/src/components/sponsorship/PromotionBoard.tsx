'use client';
import {useEffect,useState} from 'react';
import Link from 'next/link';
import { fetchApi } from '@/lib/api';
import { badgeTones,formatBid,type SponsorBoard,type SponsorCard } from '@/lib/sponsorship-policy';
import { PromotionBadge } from './PromotionBadge';
function Cards({items,empty,materialId,serviceId,testOnly=false}: {testOnly?:boolean;items:SponsorCard[];empty:string;materialId?:string;serviceId?:string}) {
  if(!items.length)return <p className="border-2 border-[#2C2624] bg-white p-3 text-xs font-bold text-[#655B56]">{empty}</p>;
  return <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">{items.map(v=> {
    const target = new URLSearchParams({vendor_id:v.vendor_id,vendor_name:v.name});
    if(materialId)target.set('material_id',materialId);
    if(serviceId)target.set('service_id',serviceId);
    return <article key={v.vendor_id+':'+v.badge} className={`border-2 ${badgeTones[v.badge]} p-4 space-y-3 shadow-[3px_3px_0px_#2C2624]`}>
      <div className="flex flex-wrap justify-between items-center gap-2"><PromotionBadge badge={v.badge} rank={v.rank}/><span className="text-[10px] font-black uppercase">{testOnly?"Simulated placement":"Sponsored · paid placement"}</span></div>
      <Link href={`/vendors/${encodeURIComponent(v.vendor_id)}`} className="block text-lg font-black underline-offset-2 hover:underline">{v.name}</Link>
      <p className="text-xs font-semibold">{v.town||'Location not provided'}</p>
      {v.bid_amount_paise&&<p className="text-sm font-black">Cycle cumulative bid {formatBid(v.bid_amount_paise)}</p>}
      <Link href={`/post-requirement?${target}`} className="inline-block border-2 border-[#2C2624] bg-white px-3 py-2 text-[11px] font-black uppercase text-[#2C2624] shadow-[2px_2px_0px_#2C2624]">Review direct RFQ →</Link>
    </article>;
  })}</div>;
}
export default function PromotionBoard({materialId='',serviceId='',subcategoryId='',serviceCategoryId='',town='',showInactive=false}: {materialId?:string;serviceId?:string;subcategoryId?:string;serviceCategoryId?:string;town?:string;showInactive?:boolean}) {
  const [board,setBoard]=useState<SponsorBoard|null>(null);const [hidden,setHidden]=useState(false);const [error,setError]=useState(false);
  useEffect(()=>{
    const params=new URLSearchParams();if(materialId)params.set('material_id',materialId);if(serviceId)params.set('service_id',serviceId);if(subcategoryId)params.set('subcategory_id',subcategoryId);if(serviceCategoryId)params.set('service_category_id',serviceCategoryId);if(town)params.set('town',town);
    const count=[materialId,serviceId,subcategoryId,serviceCategoryId].filter(Boolean).length;
    setBoard(null);setError(false);setHidden(false);if(count!==1)return;
    const controller=new AbortController();let active=true;
    fetchApi<SponsorBoard>(`/sponsorship/board?${params}`,{signal:controller.signal,cache:'no-store'}).then(b=>{if(active)setBoard(b);}).catch(()=>{if(active)setError(true);});
    return ()=>{active=false;controller.abort();};
  },[materialId,serviceId,subcategoryId,serviceCategoryId,town]);
  if(error)return showInactive?<p role="status" className="border-2 border-[#2C2624] bg-white p-3 text-xs font-bold">Rankings unavailable. No payment has been taken.</p>:null;
  if(!board)return showInactive?<p className="border-2 border-[#2C2624] bg-white p-3 text-xs font-bold" role="status">Loading sponsored rankings…</p>:null;
  if(!board.enabled)return showInactive?<p className="border-2 border-[#2C2624] bg-white p-3 text-xs font-bold">Sponsored discovery is not live. Payments and bids are disabled.</p>:null;
  return <section className="space-y-5 border-4 border-[#2C2624] bg-[#FEF7EC] p-4 sm:p-6 shadow-[4px_4px_0px_#2C2624]" aria-label="Sponsored suppliers">
    <div className="flex flex-wrap gap-3 justify-between items-start"><div><p className="text-[10px] font-black text-[#B94D24] uppercase">{board.test_only?"Test placement · no real payments":"Paid placement"} · {board.scope_name}</p><h2 className="text-xl font-black uppercase">Featured suppliers</h2><p className="text-xs font-semibold">Paid rank is distinct from verification, delivery and reviews. Delivery/review data is not available on this board; read each supplier profile.</p></div><button type="button" onClick={()=>setHidden(h=>!h)} className="border-2 border-[#2C2624] bg-white px-3 py-2 text-xs font-black" aria-expanded={!hidden}>{hidden?'Show':'Hide'} sponsored</button></div>
    {!hidden&&<><div className="space-y-2"><h3 className="font-black uppercase text-[#164D69]">◆ Diamond premium</h3><Cards testOnly={board.test_only} items={board.diamond} empty="No active matched premium suppliers." materialId={materialId} serviceId={serviceId}/></div>
      <div className="space-y-2"><div className="flex flex-wrap justify-between gap-2"><h3 className="font-black uppercase text-[#713C1A]">Category top 10 · Gold / Silver / Bronze</h3><p className="text-xs font-bold">{board.frozen&&board.closes_at?"FROZEN until "+new Date(board.closes_at).toLocaleString("en-IN",{timeZone:"Asia/Kolkata"})+" IST":"OPEN · ₹499 freezes ranks for 30 days"}</p></div><Cards testOnly={board.test_only} items={board.daily} empty="No confirmed matched bids in this cycle." materialId={materialId} serviceId={serviceId}/></div></>}
  </section>;
}
