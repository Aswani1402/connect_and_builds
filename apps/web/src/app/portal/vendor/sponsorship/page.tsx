'use client';
import {useEffect,useState,useCallback} from 'react';
import Link from 'next/link';
import { fetchApi } from '@/lib/api';
import { formatBid } from '@/lib/sponsorship-policy';
import TestWallet from '@/components/sponsorship/TestWallet';
import CategoryPromotionPicker from '@/components/sponsorship/CategoryPromotionPicker';
export default function VendorSponsorshipPage(){
  const [status,setStatus]=useState<any>(null),[error,setError]=useState('');
  const load=useCallback(()=>{const token=localStorage.getItem('nb_token');if(!token){setError('Sign in as a vendor.');return;}
    fetchApi('/sponsorship/me',{headers:{Authorization:`Bearer ${token}`},cache:'no-store'}).then(setStatus).catch(e=>setError(e.message));},[]);
  useEffect(load,[load]);
  return <main className="max-w-6xl mx-auto px-4 py-8 space-y-6 text-[#2C2624]"><Link href="/portal/vendor" className="text-xs font-black underline">← Vendor dashboard · My catalogue · RFQs</Link>
    <header className="border-4 border-[#2C2624] bg-white p-6 shadow-[5px_5px_0px_#2C2624]"><p className="text-[#B94D24] text-xs font-black uppercase">Independent visibility products</p><h1 className="text-3xl font-black uppercase">Premium & category bidding</h1><p className="text-sm font-semibold mt-2">Diamond is a fixed subscription. Gold, Silver and Bronze are the current category bid ranks. None conveys verified status.</p></header>
    {error?<div role="alert" className="border-2 border-[#B94D24] bg-[#FFE1C3] p-4 font-bold">{error} <Link className="underline" href="/auth?role=vendor&mode=login&next=/portal/vendor/sponsorship">Vendor sign-in</Link></div>:!status?<p role="status" className="font-bold">Loading your sponsorship status…</p>:<>
    {status.test_wallet_enabled?<TestWallet onChange={load} diamondActive={!!status.premium}/>:<><div className="grid gap-4 md:grid-cols-3"><article className="border-4 border-[#286A8F] bg-[#E1F5FD] p-5 shadow-[4px_4px_0px_#2C2624] space-y-3"><h2 className="text-xl font-black">◆ DIAMOND</h2><p className="text-2xl font-black">₹500 / month</p><p className="text-xs font-bold">Diamond is fixed at ₹500/month. Premium matching and paid visibility are separate from bidding.</p><p className="font-black text-sm">{status.premium?`Active · ${formatBid(String(status.premium.price_paise))}`:'No active subscription'}</p><button disabled className="border-2 border-[#2C2624] bg-white px-3 py-2 font-black text-xs opacity-60">Subscription checkout not enabled</button></article>
    <article className="border-4 border-[#8F631B] bg-[#FFE7A1] p-5 shadow-[4px_4px_0px_#2C2624] space-y-3"><h2 className="text-xl font-black">★ CATEGORY TOP 10</h2><p className="text-lg font-black">Gold · Silver · Bronze</p><p className="text-xs font-bold">₹10 opening and own minimum raise. ₹10–₹489 and ₹499 only; ₹490–₹498 are unavailable. Highest confirmed bids rank first. At ₹499 the entire Top 10 freezes for exactly 30 days; the next cycle starts empty.</p><button disabled className="border-2 border-[#2C2624] bg-white px-3 py-2 font-black text-xs opacity-60">Place bid not enabled</button></article>
    <article className="border-4 border-[#2C2624] bg-[#FEF7EC] p-5 shadow-[4px_4px_0px_#2C2624] space-y-3"><h2 className="text-xl font-black">WALLET & BILLING</h2><p className="text-sm font-black">Top-up unavailable</p><p className="text-xs font-bold">No balance is simulated. Wallet debit and recharge require a verified payment provider and ledger.</p><button disabled className="border-2 border-[#2C2624] bg-white px-3 py-2 font-black text-xs opacity-60">Top up wallet not enabled</button></article></div>
    <section className="space-y-4"><h2 className="text-xl font-black uppercase">Browse a category board</h2><CategoryPromotionPicker/></section></>}
    <section className="border-4 border-[#2C2624] bg-white p-5 space-y-2"><h2 className="text-xl font-black uppercase">My category bid history</h2>{!status.bids?.length?<p className="text-xs font-semibold">No bid records.</p>:status.bids.map((b:any,i:number)=><div key={i} className="border-b border-[#2C2624]/20 py-2 flex flex-wrap justify-between gap-2 text-sm font-semibold"><span>{b.scope_name} · {b.bid_day} · {b.cycle_status} · {b.state}</span><strong>{formatBid(String(b.cumulative_amount_paise))}</strong></div>)}</section>
    <p className="text-xs font-bold">Real payments, automatic RFQ dispatch and external advertisements remain disabled.</p></>}
  </main>;
}
