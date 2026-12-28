"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

function stamp(v?: string) { return v ? new Date(v).toLocaleString("en-IN") : "Not recorded"; }
function amount(v: number) { return new Intl.NumberFormat("en-IN",{style:"currency",currency:"INR"}).format(v/100); }
const box = "border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6 space-y-4";
const button = "border-2 border-[#2C2624] px-3 py-2 text-sm font-semibold hover:bg-[#FEF7EC] disabled:opacity-50";

export default function IntegrationActivity({data,token,onRefresh,refreshing,onRetry,retryingId}:{
  data:any; token:string; onRefresh:()=>Promise<void>; refreshing:boolean;
  onRetry:(id:string)=>Promise<void>; retryingId:string|null;
}) {
  const rows:any[] = Array.isArray(data?.recent_integration_rfqs) ? data.recent_integration_rfqs : [];
  const [selected,setSelected] = useState("");
  const [detail,setDetail] = useState<any>(null);
  const [error,setError] = useState("");
  const [loading,setLoading] = useState(false);
  const [copied,setCopied] = useState(false);
  const [search,setSearch] = useState("");
  const conn = data?.connection_status || {};
  const active = Boolean(conn.integration_active);
  useEffect(()=>{
    if (!rows.find(x=>x.rfq_id===selected)) setSelected(rows[0]?.rfq_id || "");
  },[data,selected]);
  useEffect(()=>{
    setDetail(null); setError(""); setCopied(false);
    if(!selected || !token) return;
    const controller=new AbortController();
    setLoading(true);
    fetchApi("/integrations/activity/"+encodeURIComponent(selected),{headers:{Authorization:"Bearer "+token},signal:controller.signal})
      .then(result=>{if(!controller.signal.aborted) setDetail(result);})
      .catch(e=>{if(!controller.signal.aborted) setError(e.message || "Could not load this transaction.");})
      .finally(()=>{if(!controller.signal.aborted) setLoading(false);});
    return ()=>controller.abort();
  },[selected,token,data]);
  const matches=rows.filter(r=>[r.builder_reference,r.rfq_number,r.requirement_code,r.title].some(x=>String(x||"").toLowerCase().includes(search.trim().toLowerCase())));
  const deliveries:any[]=detail?.deliveries || [];
  const linkSent=deliveries.some(d=>d.event_type==="rfq.created" && d.status==="delivered" && d.included_share_link);
  const quoteDelivered=deliveries.some(d=>["quote.received","quotation.submitted","quotation.revised"].includes(d.event_type) && d.status==="delivered");
  const compared=deliveries.some(d=>["rfq.comparison_ready","rfq.comparison.ready","rfq.completed"].includes(d.event_type) && d.status==="delivered");
  async function copyLink() {
    try { await navigator.clipboard.writeText(detail.rfq_share_url); setCopied(true); }
    catch { setError("Copy failed. Select the RFQ link and copy it manually."); }
  }
  return <>
    <section className={box}>
      <div className="flex flex-wrap justify-between gap-3">
        <div><h2 className="text-xl font-bold">Connection &amp; Activity</h2><p className="text-sm text-[#625C57]">Track actual incoming API requests, saved RFQs and outgoing webhooks.</p></div>
        <button className={button} disabled={refreshing} onClick={onRefresh}>{refreshing?"Refreshing…":"Refresh activity"}</button>
      </div>
      <div className="grid gap-3 sm:grid-cols-3">
        {[
          ["Configuration",active && conn.active_api_keys>0 && conn.webhook_active ? "Configured" : "Setup incomplete"],
          ["API authentication",conn.last_successful_api_request ? "Authenticated · "+stamp(conn.last_successful_api_request) : "No authenticated request recorded"],
          ["Webhook delivery",conn.last_successful_webhook_delivery ? "Delivered · "+stamp(conn.last_successful_webhook_delivery) : "No successful delivery recorded"],
        ].map(([label,value])=><div key={label} className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3"><p className="text-sm font-semibold">{label}</p><p className="mt-1 text-sm break-words">{value}</p></div>)}
      </div>
      <p className="text-xs text-[#625C57]">Authentication and webhook HTTP delivery alone do not prove that External app processed the transaction. External app must confirm its received quotation and item mapping.</p>
    </section>
    <section className={box}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-lg font-bold">Incoming requirements &amp; RFQs</h2>
        <input aria-label="Search integration requests" placeholder="Search External app reference or RFQ" value={search} onChange={e=>setSearch(e.target.value)} className="border-2 border-[#2C2624] p-2 text-sm w-full sm:w-64"/>
      </div>
      <p className="text-xs text-[#625C57]">Recent integrated requirements and RFQ revisions for your organisation. Rejected unauthenticated requests do not appear as saved requirements.</p>
      {matches.length===0 ? <p className="rounded-lg bg-[#FEF7EC] p-4 text-sm">{rows.length?"No matching transaction.":"No incoming integration RFQs yet. Ask External app to send a test purchase requirement, then refresh."}</p>:
      <div className="grid gap-2">
        {matches.map(r=><button type="button" key={r.rfq_id} aria-pressed={r.rfq_id===selected} onClick={()=>setSelected(r.rfq_id)} className={"border-2 p-3 text-left "+(r.rfq_id===selected?"border-[#B94D24] bg-[#FFF5EC]":"border-[#E0DAD5] hover:bg-[#FAFAF9]")}>
          <div className="flex flex-wrap items-center justify-between gap-2"><span className="font-semibold break-all">{r.title || r.requirement_code}</span><span className="text-xs rounded bg-white px-2 py-1">{r.status} · {r.quotes_count} quotation(s)</span></div>
          <div className="text-xs mt-1 break-words">External app reference: {r.builder_reference || "Not provided"} · {r.rfq_number} · Rev {r.revision} · {stamp(r.received_at || r.created_at)}</div>
        </button>)}
      </div>}
    </section>
    {loading && <p role="status" className={box}>Loading saved transaction…</p>}
    {error && <p role="alert" className="rounded-xl border border-[#B94D24] bg-white p-4 text-sm text-[#7D301A]">{error} <button onClick={onRefresh} className={button}>Retry / refresh</button></p>}
    {detail && <section className={box}>
      <div><h2 className="text-lg font-bold">{detail.rfq_number} — Transaction details</h2><p className="text-sm break-words">Requirement: {detail.requirement_code} · External reference: {detail.builder_reference || "Not provided"}</p><p className="text-xs text-[#625C57]">Received {stamp(detail.received_at)} · {detail.delivery_location || "Delivery location not provided"}</p></div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        {[
          ["1. Requirement saved",true],
          ["2. RFQ link delivered",linkSent],
          ["3. Vendor quotation saved",Boolean(detail.quotes?.length)],
          ["4. Quotation webhook delivered",quoteDelivered],
        ].map(([label,ok])=><div key={String(label)} className={"rounded-lg border p-3 text-sm "+(ok?"border-green-300 bg-green-50":"border-[#E0DAD5] bg-[#FEF7EC]")}><p className="font-semibold">{label}</p><p>{ok?"Confirmed":"Not confirmed yet"}</p></div>)}
      </div>
      <div className="border-2 border-[#2C2624] p-4 space-y-2">
        <h3 className="font-semibold">Vendor RFQ link</h3>
        {detail.rfq_share_url?<><p className="text-sm">Share this link with suppliers. Each supplier can start a private quotation without a website account. The short link stays open until the submission closing time unless the RFQ is closed earlier. The comparison update does not close submissions.</p><div className="flex flex-col sm:flex-row gap-2"><input aria-label="RFQ quotation link" className="min-w-0 flex-1 border-2 border-[#2C2624] bg-[#FAFAF9] p-2 text-xs font-mono" value={detail.rfq_share_url} readOnly onFocus={e=>e.currentTarget.select()}/><button className="border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 font-semibold text-white" onClick={copyLink}>{copied?"Copied":"Copy RFQ Link"}</button></div></>:<p className="text-sm">No active share link; this RFQ may be closed or its submission deadline passed. Saved RFQ details are still available.</p>}
        <p className="text-xs">{linkSent?"An rfq.created webhook containing the link was delivered.":"No delivered rfq.created webhook containing a shared link is recorded. External app may still have received the link in the API response."}</p>
        <Link className="text-sm font-semibold underline" href={"/portal/builder/rfqs/"+encodeURIComponent(detail.rfq_id)}>Open RFQ details →</Link>
      </div>
      <h3 className="font-semibold">Material list received</h3>
      <div className="overflow-x-auto"><table className="w-full min-w-[440px] text-left text-sm"><thead className="bg-[#FEF7EC]"><tr><th className="p-2">External app item ID</th><th className="p-2">Material / service</th><th className="p-2">Quantity</th><th className="p-2">Specifications</th></tr></thead><tbody>{(detail.items||[]).map((it:any)=><tr className="border-b border-[#E0DAD5]" key={it.rfq_line_item_id}><td className="p-2 break-all">{it.external_item_id || "—"}</td><td className="p-2">{it.material}</td><td className="p-2">{it.quantity} {it.unit}</td><td className="p-2">{it.specifications||"—"}</td></tr>)}</tbody></table></div>
      <div className="flex flex-wrap justify-between gap-2"><h3 className="font-semibold">Vendor quotations</h3><Link className="text-sm font-semibold underline" href={"/portal/builder/rfqs/"+encodeURIComponent(detail.rfq_id)+"/compare"}>Open item-wise comparison →</Link></div>
      {!detail.quotes?.length?<p className="text-sm text-[#625C57]">No quotations saved yet.</p>:detail.quotes.map((q:any)=><div key={q.id} className="flex flex-wrap justify-between gap-2 border-2 border-[#2C2624] p-3 text-sm"><span><strong>{q.vendor_name}</strong> · {q.quote_number} · Revision {q.revision_number} · {q.status}</span><strong>{amount(q.total_paise)}</strong></div>)}
      <h3 className="font-semibold">Webhook delivery history for this RFQ</h3>
      {!deliveries.length?<p className="text-sm text-[#625C57]">No webhook delivery records for this RFQ. Check webhook settings and External app receiver.</p>:deliveries.map(d=><div key={d.id} className="border-2 border-[#2C2624] p-3 text-sm space-y-1"><div className="flex flex-wrap justify-between gap-2"><span className="font-semibold break-all">{d.event_type} · {d.status}{d.http_status?" · HTTP "+d.http_status:""}</span>{["failed","retrying","failed_permanent"].includes(d.status)&&<button className={button} disabled={retryingId===d.id} onClick={()=>onRetry(d.id)}>{retryingId===d.id?"Retrying…":"Retry delivery"}</button>}</div><p className="text-xs break-all">{d.event_id} · Attempts: {d.attempt_count} · {stamp(d.delivered_at||d.updated_at||d.created_at)}</p>{d.error && <p className="text-xs break-words text-[#7D301A]">{d.error}</p>}</div>)}
      <p className="text-xs text-[#625C57]">Comparison delivery: {compared?"Recorded":"Not confirmed"}. Delivered means the receiver accepted the HTTP event. Confirm the matching quotation and item IDs in External app before marking the integration end-to-end verified.</p>
    </section>}
  </>;
}
