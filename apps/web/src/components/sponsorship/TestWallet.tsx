'use client';
import {useCallback,useEffect,useRef,useState} from 'react';
import {fetchApi} from '@/lib/api';
import {formatBid} from '@/lib/sponsorship-policy';
import CategoryPromotionPicker from './CategoryPromotionPicker';
type Scope={kind:'material_subcategory'|'service_category',id:string};
type Quote={day:string;closes_at:string;leader_paise:string;own_paise:string;min_paise:string};
type Wallet={test_only:true;balance_paise:string;entries:{kind:string;delta_paise:string;created_at:string;receipt:{id:string}}[];quote:Quote|null};
const button='border-2 border-[#2C2624] bg-white px-4 py-2 font-black text-sm shadow-[2px_2px_0px_#2C2624] disabled:opacity-50';
const panel='border-4 border-[#2C2624] bg-white p-4 sm:p-6 space-y-3 shadow-[4px_4px_0px_#2C2624]';
export default function TestWallet({onChange,diamondActive}:{onChange:()=>void;diamondActive:boolean}){
 const [wallet,setWallet]=useState<Wallet|null>(null),[scope,setScope]=useState<Scope|null>(null),[quote,setQuote]=useState<Quote|null>(null),[rupees,setRupees]=useState(''),[error,setError]=useState(''),[notice,setNotice]=useState(''),[busy,setBusy]=useState(false),[revision,setRevision]=useState(0);
 const keys=useRef(new Map<string,string>());
 const inFlight=useRef(false);
 const selection=useRef(scope);selection.current=scope;
 const request=useCallback(<T,>(path='',options:RequestInit={})=>fetchApi<T>('/sponsorship/test-wallet'+path,{...options,cache:'no-store',headers:{Authorization:'Bearer '+(localStorage.getItem('nb_token')||''),...(options.headers||{})}}),[]);
 const refresh=useCallback(async()=>{setWallet(await request<Wallet>());},[request]);
 const readQuote=useCallback(async(target:Scope|null)=>{
   if(!target){setQuote(null);return;}
   const result=await request<Wallet>('?' + new URLSearchParams({scope_kind:target.kind,scope_id:target.id}));
   if(selection.current?.kind===target.kind&&selection.current?.id===target.id){setQuote(result.quote);setRupees(result.quote?(BigInt(result.quote.min_paise)/BigInt(100)).toString():'');}
 },[request]);
 useEffect(()=>{refresh().catch(e=>setError(e.message));},[refresh]);
 useEffect(()=>{setQuote(null);setError('');readQuote(scope).catch(e=>{if(selection.current===scope)setError(e.message);});},[scope,readQuote]);
 const send=async(body:Record<string,unknown>)=>{
   if(inFlight.current)return;
   const payload=JSON.stringify(body);
   const key=keys.current.get(payload)||crypto.randomUUID();keys.current.set(payload,key);
   inFlight.current=true;setBusy(true);setError('');setNotice('');
   try{
     await request('',{method:'POST',headers:{'Idempotency-Key':key},body:payload});
     keys.current.delete(payload);setNotice('Test transaction confirmed. No real money used.');setRevision(r=>r+1);onChange();
     await refresh();await readQuote(selection.current);
   }catch(e:any){setError(e.message+' No real payment was made. Retry the same action if the result was uncertain.');}
   finally{inFlight.current=false;setBusy(false);}
 };
 const valid=/^[1-9]\d{0,12}$/.test(rupees),total=valid?BigInt(rupees)*BigInt(100):BigInt(0);
 const debit=quote?total-BigInt(quote.own_paise):BigInt(0);
 const canBid=!!quote&&!!scope&&!!wallet&&valid&&total>=BigInt(quote.min_paise)&&debit<=BigInt(wallet.balance_paise)&&debit>BigInt(0);
 return <section className="space-y-5">
   <div className="border-4 border-[#B94D24] bg-[#FFE1C3] p-4 font-black">TEST MODE · Simulated wallet only. No actual payments, RFQ sends or automatic renewal.</div>
   {error&&<p role="alert" className="font-bold text-[#B94D24]">{error}</p>}
   {notice&&<p role="status" className="font-bold text-green-800">{notice}</p>}
   <div className="grid gap-4 md:grid-cols-2">
     <article className={panel}><h2 className="text-xl font-black">Test wallet</h2><p className="text-3xl font-black">{wallet?formatBid(wallet.balance_paise):'Loading…'}</p><p className="text-sm">Unused test balance carries forward. Select a simulated top-up.</p><div className="flex flex-wrap gap-2">{['10000','50000','100000'].map(x=><button key={x} className={button} disabled={busy||!wallet} onClick={()=>send({kind:'topup',amount_paise:x})}>+ {formatBid(x)} test</button>)}</div></article>
     <article className={panel+' !bg-[#E1F5FD]'}><h2 className="text-xl font-black">◆ Diamond premium</h2><p className="text-3xl font-black">₹500 / month</p><p className="text-sm">One calendar month, independent of daily bidding; no automatic renewal. Other premium packages ₹100–₹500 are not yet configured.</p><button className={button} disabled={busy||diamondActive||!wallet||BigInt(wallet.balance_paise)<BigInt(50000)} onClick={()=>send({kind:'diamond'})}>{diamondActive?'Diamond active':'Confirm ₹500 simulated subscription'}</button></article>
   </div>
   <article className={panel}>
     <h2 className="text-xl font-black">Daily bid · ₹10 opening, ₹10 minimum raise</h2><p className="text-sm">Choose a category from your approved catalogue. Your previously paid cumulative amount in that category today counts toward your next bid. Test bid credit expires at midnight IST; unused wallet balance remains.</p>
     <CategoryPromotionPicker onScopeChange={setScope} revision={revision}/>
     {scope&&<button className={button} disabled={busy} onClick={()=>{setError('');readQuote(scope).catch(e=>setError(e.message));setRevision(r=>r+1);}}>Refresh quote and board</button>}
     {quote&&<div className="bg-[#FEF7EC] p-4 border-2 border-[#2C2624] space-y-3"><p className="font-bold">Today {quote.day} · closes {new Date(quote.closes_at).toLocaleString('en-IN',{timeZone:'Asia/Kolkata'})} IST</p><div className="grid gap-2 sm:grid-cols-3 text-sm"><p>Leader <strong>{formatBid(quote.leader_paise)}</strong></p><p>Your credit <strong>{formatBid(quote.own_paise)}</strong></p><p>Minimum <strong>{formatBid(quote.min_paise)}</strong></p></div><label className="block font-bold">New cumulative bid (₹)<input className="block border-2 border-[#2C2624] p-2 w-full sm:w-60" inputMode="numeric" value={rupees} onChange={e=>setRupees(e.target.value)} disabled={busy}/></label><p className="font-black">Test debit now: {debit>BigInt(0)?formatBid(debit.toString()):'—'}</p><button className={button+' !bg-[#FFE7A1]'} disabled={busy||!canBid} onClick={()=>scope&&send({kind:'bid',scope,bid_day:quote.day,amount_paise:total.toString(),expected_debit_paise:debit.toString()})}>Confirm test bid</button></div>}
   </article>
   <article className={panel}><h2 className="text-xl font-black">Test wallet statement</h2>{wallet?.entries.length?wallet.entries.map(e=><div className="flex justify-between gap-3 border-b py-2 text-sm" key={e.receipt.id}><span>{e.kind} · {new Date(e.created_at).toLocaleString('en-IN')}</span><strong>{e.delta_paise.startsWith('-')?'−':'+'}{formatBid(e.delta_paise.replace('-',''))}</strong></div>):<p>No transactions yet.</p>}</article>
 </section>;
}
