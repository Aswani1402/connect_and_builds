"use client";

import React, { useState } from "react";
import { Copy, Link2 } from "lucide-react";
import { fetchApi } from "@/lib/api";

export default function SharedRfqLinkPanel({rfqId,token}:{rfqId:string;token:string}) {
  const [url,setUrl] = useState("");
  const [busy,setBusy] = useState(false);
  const [feedback,setFeedback] = useState("");
  async function copyLink() {
    if (busy) return;
    setBusy(true);
    setFeedback("");
    try {
      let link = url;
      if (!link) {
        const r:any = await fetchApi(`/procurement/rfqs/${encodeURIComponent(rfqId)}/share-link`,{
          method:"POST",headers:{Authorization:`Bearer ${token || localStorage.getItem("nb_token") || ""}`}
        });
        if (!/^\/q\/[A-Za-z0-9_-]{21}[AQgw]$/.test(String(r.share_path || "")) && !String(r.share_path || "").startsWith("/quote/")) throw new Error("Share link unavailable.");
        link = window.location.origin + r.share_path;
        setUrl(link);
      }
      try {
        await navigator.clipboard.writeText(link);
        setFeedback("RFQ link copied. Share it with your suppliers.");
      } catch {
        setFeedback("Link ready. Select and copy the URL below.");
      }
    } catch(e:any) { setFeedback(e.message || "Could not generate RFQ link. Try again."); }
    finally { setBusy(false); }
  }
  return <section className="border-3 border-[#B94D24] bg-white p-5 space-y-3">
    <div className="flex items-center gap-2"><Link2 aria-hidden="true" className="h-5 w-5 text-[#B94D24]" /><h2 className="text-base font-black uppercase">Share RFQ with vendors</h2></div>
    <p className="text-sm font-semibold">Copy one link and share it with your own suppliers on WhatsApp or email. Each supplier starts a separate private quotation without registering. Anyone you share this link with can start a quotation while the RFQ is open.</p>
    <button type="button" disabled={busy} onClick={copyLink} className="inline-flex items-center gap-2 border-2 border-[#2C2624] bg-[#B94D24] px-5 py-3 text-sm font-black uppercase text-white disabled:opacity-60">
      <Copy aria-hidden="true" className="h-5 w-5" /> {busy ? "Generating..." : "Copy RFQ Link"}
    </button>
    {url && <input aria-label="Shareable RFQ link" readOnly value={url} onFocus={e=>e.currentTarget.select()} className="block w-full border-2 border-[#2C2624] p-2 text-xs font-mono" />}
    {feedback && <p role="status" className="text-xs font-semibold">{feedback}</p>}
    <p className="text-xs text-[#2C2624]/70">The shared invitation expires after 24 hours or when the RFQ closes. Named supplier invitations remain separate.</p>
  </section>;
}
