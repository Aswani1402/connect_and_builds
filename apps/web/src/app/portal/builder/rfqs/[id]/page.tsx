"use client";

import React, { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import RfqCollectionWindow from "@/components/procurement/RfqCollectionWindow";
import SharedRfqLinkPanel from "@/components/procurement/SharedRfqLinkPanel";
import { fetchApi } from "@/lib/api";
import { formatRfqTime, isRfqSubmissionOpen, rfqDisplayStatus, rfqSubmissionTimestamp } from "@/lib/rfq-history";
import RfqDigestStatusPanel from "@/components/procurement/digest/RfqDigestStatusPanel";

const card = "border-2 border-[#2C2624] p-4 bg-white shadow-[3px_3px_0px_#2C2624]";
const btn = "inline-flex items-center px-4 py-2 border-2 border-[#2C2624] text-xs font-black uppercase";

export default function RFQDetailPage() {
  const params = useParams();
  const router = useRouter();
  const rfqId = params.id as string;

  const [rfq, setRfq] = useState<any>(null);
  const [token, setToken] = useState("");
  const [eligible, setEligible] = useState<any[] | null>(null);
  const [purchaseOrders, setPurchaseOrders] = useState<any[] | null>(null);
  const [poError, setPoError] = useState("");
  const [feedback, setFeedback] = useState("");
  const [loadError, setLoadError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState<boolean>(true);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    let alive = true;
    async function loadRfq() {
      setLoading(true);
      setRfq(null);
      setEligible(null);
      setPurchaseOrders(null);
      setPoError("");
      setLoadError("");
      try {
        const storedToken = localStorage.getItem("nb_token");
        if (!storedToken) {
          router.replace("/auth?role=builder&mode=login&next=" + encodeURIComponent(`/portal/builder/rfqs/${encodeURIComponent(rfqId)}`));
          return;
        }
        setToken(storedToken);
        const headers = { Authorization: `Bearer ${storedToken}` };
        const detail: any = await fetchApi(`/procurement/rfqs/${encodeURIComponent(rfqId)}`, { headers, cache: "no-store" });
        if (!alive) return;
        setRfq(detail);
        setNow(Date.now());
        // This organisation-scoped endpoint works for archived RFQs too; a
        // failed PO or eligible-supplier lookup must never hide stored RFQ data.
        fetchApi<any[]>("/procurement/purchase-orders", { headers, cache: "no-store" })
          .then(rows => {
            if (!Array.isArray(rows)) throw new Error("Invalid purchase-order list.");
            if (alive) setPurchaseOrders(rows.filter(po => po.rfq_id === detail.id));
          })
          .catch(() => { if (alive) setPoError("Could not load linked purchase orders. Retry to refresh."); });
        if (isRfqSubmissionOpen(detail) && detail.eligibility_mode === "all_eligible") {
          fetchApi<any>(`/procurement/rfqs/${encodeURIComponent(detail.id)}/eligible-vendors`, { headers, cache: "no-store" })
            .then(result => {
              if (!alive) return;
              const denied = new Set((detail.invited_vendors || []).filter((i: any) =>
                ["declined","revoked"].includes(i.status) || Date.parse(i.token_expires_at) <= Date.now()
              ).map((i: any) => i.vendor_id));
              setEligible((result.eligible_vendors || []).filter((v: any) => !denied.has(v.vendor_id)));
            })
            .catch(() => { if (alive) setFeedback("Could not load eligible suppliers. Refresh to retry."); });
        }
      } catch (err: any) {
        if (alive) setLoadError(err?.message || "Could not load RFQ details.");
      } finally {
        if (alive) setLoading(false);
      }
    }
    loadRfq();
    return () => { alive = false; };
  }, [rfqId, refresh, router]);

  async function invitationAction(entry: any, action: "copy" | "resend" | "revoke") {
    if (!isRfqSubmissionOpen(rfq)) {
      setFeedback("This RFQ no longer accepts quotations.");
      return;
    }
    if (action !== "copy" && !window.confirm(action === "revoke"
        ? "Revoke this invitation? The existing link will stop working."
        : "Send this supplier a WhatsApp invitation?")) return;
    setBusy(true);
    try {
      if (action === "copy") {
        await navigator.clipboard.writeText(window.location.origin + entry.signed_path);
        setFeedback("Private link copied. Share it only with the named supplier.");
      } else {
        const result: any = await fetchApi(`/procurement/rfqs/${encodeURIComponent(rfq.id)}/invitations/${encodeURIComponent(entry.invitation_id)}/${action}`, {
          method: "POST", headers: { Authorization: `Bearer ${token}` },
        });
        setFeedback(`Invitation status · ${result.status}`);
        setRefresh(n => n + 1);
      }
    } catch (err: any) {
      setFeedback(err.message || "Action failed. Check the invitation and try again.");
    } finally { setBusy(false); }
  }

  if (loading) return <div role="status" className="py-20 text-center text-sm text-[#2C2624]">Loading RFQ details...</div>;
  if (!rfq) return (
    <div className="max-w-4xl mx-auto p-6 space-y-4">
      <Link href="/portal/builder?rfqs=all" className="font-bold underline">← Back to RFQs</Link>
      <div role="alert" className={card}>{loadError || "RFQ not found or access denied."}</div>
      <button type="button" className={btn} onClick={() => setRefresh(n => n + 1)}>Retry</button>
    </div>
  );

  const open = isRfqSubmissionOpen(rfq, now);
  const items: any[] = Array.isArray(rfq.line_items) ? rfq.line_items : rfq.items || [];
  const invitations: any[] = rfq.invited_vendors || [];

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6">
      <div className="flex flex-wrap justify-between items-center gap-3">
        <Link href={open ? "/portal/builder?rfqs=active" : "/portal/builder?rfqs=history"} className="text-sm font-bold underline text-[#2C2624]">
          ← Back to {open ? "Active RFQs" : "RFQ History"}
        </Link>
        <button type="button" onClick={() => setRefresh(n => n + 1)} className={btn + " bg-white"}>Refresh RFQ</button>
      </div>
      <section className="border-4 border-[#2C2624] bg-white p-4 sm:p-6 shadow-[4px_4px_0px_#2C2624] space-y-5">
        <div className="flex flex-wrap justify-between items-start gap-3">
          <div className="min-w-0">
            <span className="text-xs font-mono font-black bg-[#FFE1C3] border border-[#2C2624] px-2 py-1">{rfq.rfq_number}</span>
            <h1 className="text-2xl sm:text-3xl font-black break-words mt-2 text-[#2C2624]">{rfq.title || "RFQ details"}</h1>
            <p className="font-bold text-sm">Revision {rfq.revision || 1} · {rfq.eligibility_mode === "all_eligible" ? "Eligible supplier inboxes" : "Targeted invitations"}</p>
          </div>
          <span className={"px-3 py-1 text-xs border-2 border-[#2C2624] font-black uppercase " + (open ? "bg-green-100" : "bg-[#FFE1C3]")}>
            {rfqDisplayStatus(rfq, now)}
          </span>
        </div>

        {!open && (
          <div role="status" className="border-l-4 border-[#7D301A] bg-[#FEF7EC] p-3 text-sm">
            <strong>RFQ history · quotation submissions closed</strong>
            <p>This request and its saved details remain available. Suppliers cannot submit new quotations. You can review recorded quotations or any purchase orders below.</p>
          </div>
        )}

        <dl className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-sm">
          {[
            ["Created", formatRfqTime(rfq.created_at)],
            ["Submission closes", formatRfqTime(rfqSubmissionTimestamp(rfq))],
            ["Requirement", rfq.requirement_code || "Not recorded"],
            ["Project", [rfq.project_name, rfq.project_code].filter(Boolean).join(" · ") || "Not recorded"],
            ["Delivery address", rfq.delivery_address || "Not provided"],
            ["Instructions", rfq.instructions || "Not provided"],
            ["Suppliers invited", rfq.invites_count ?? invitations.length],
            ["Quotations received", rfq.quotes_count ?? 0],
          ].map(([label, value]) => (
            <div key={String(label)} className="bg-[#FEF7EC] p-3 border border-[#2C2624] min-w-0">
              <dt className="text-xs font-black uppercase text-[#2C2624]/70">{label}</dt>
              <dd className="font-bold mt-1 whitespace-pre-wrap break-words">{value}</dd>
            </div>
          ))}
        </dl>

        <div className="flex flex-wrap gap-3">
          <Link href={`/portal/builder/rfqs/${encodeURIComponent(rfq.id)}/compare`} className={btn + " bg-[#B94D24] text-white"}>
            {open ? "Compare Quotations" : "View Recorded Quotations"} →
          </Link>
        </div>
        <RfqCollectionWindow rfq={rfq} manage readOnly={!open} />
        {open && <SharedRfqLinkPanel rfqId={rfq.id} token={token} />}
      </section>

      <section aria-label="Requested materials and services" className={card + " space-y-3"}>
        <h2 className="text-lg font-black uppercase border-b-2 border-[#2C2624] pb-2">Requested items ({items.length})</h2>
        {!items.length && <p className="text-sm">No saved line items were returned for this RFQ.</p>}
        {items.map((item: any, index: number) => (
          <article key={item.rfq_line_item_id || item.requirement_line_item_id || index} className="border border-[#2C2624] p-3 flex flex-wrap justify-between gap-2 text-sm">
            <div className="min-w-0 flex-1">
              <h3 className="font-black break-words">{index + 1}. {item.material_name || "Unnamed item"}</h3>
              <p className="text-xs">{item.subcategory_name || item.requirement_kind || "Material"}</p>
              {item.spec_notes && <p className="mt-1 whitespace-pre-wrap break-words">Specification: {item.spec_notes}</p>}
              {[item.selected_product_label, item.selected_variant_label, item.duration_text, item.capacity_or_workers].filter(Boolean).map((v, i) => <p key={i} className="text-xs break-words">{v}</p>)}
            </div>
            <p className="font-mono font-black w-fit break-words">{item.quantity} {item.unit}</p>
          </article>
        ))}
      </section>

      <section className={card + " space-y-3 text-sm"}>
        <h2 className="text-lg font-black uppercase border-b-2 border-[#2C2624] pb-2">Purchase orders linked to this RFQ</h2>
        {poError && <div role="alert">{poError} <button className="underline font-bold" onClick={() => setRefresh(n => n + 1)}>Retry</button></div>}
        {!poError && purchaseOrders === null && <p role="status">Loading linked purchase orders...</p>}
        {purchaseOrders?.length === 0 && <p>No purchase orders have been issued for this RFQ.</p>}
        {purchaseOrders?.map(po => (
          <div key={po.id} className="border border-[#2C2624] p-3 flex flex-wrap items-center justify-between gap-3">
            <div className="min-w-0">
              <p className="font-black break-words">{po.po_number}</p>
              <p>{po.vendor_name} · {String(po.status || "").replace(/_/g, " ")} · {po.total_inr}</p>
            </div>
            <Link href={`/portal/builder?open_po=${encodeURIComponent(po.id)}`} className={btn + " bg-[#FEF7EC]"}>View Purchase Order →</Link>
          </div>
        ))}
      </section>

      <section className={card + " space-y-3 text-sm"}>
        <h2 className="text-lg font-black uppercase border-b-2 border-[#2C2624] pb-2">Supplier invitations</h2>
        {open && eligible && <details>
          <summary className="cursor-pointer font-bold">{eligible.length} eligible supplier inboxes</summary>
          <p>Eligibility is checked when a supplier opens the RFQ. Individual invitations are tracked separately.</p>
          {eligible.map(v => <p key={v.vendor_id}>{v.name} · {v.town}</p>)}
        </details>}
        {open && !rfq.whatsapp_configured && <p>WhatsApp is not configured. You can share a private link manually.</p>}
        {!invitations.length && <p>No individually named supplier invitations recorded.</p>}
        {invitations.map((i: any) => {
          const usable = open && i.signed_path && !["declined","revoked"].includes(i.status) &&
            (!i.token_expires_at || Date.parse(i.token_expires_at) > now);
          return <div className="space-y-2 bg-[#FEF7EC] border border-[#2C2624] p-3" key={i.invitation_id}>
            <p><strong>{i.vendor_name}</strong> · {i.status}</p>
            <p className="text-xs">WhatsApp · {i.notify_status === "sent" ? "Accepted by provider" : i.notify_status || "No dispatch recorded"} · {i.notify_attempts || 0} attempts</p>
            {usable && <div className="flex flex-wrap gap-3 font-bold underline">
              <button disabled={busy} onClick={() => invitationAction(i, "copy")}>Copy private link</button>
              {rfq.whatsapp_configured && !["quoted"].includes(i.status) && (!i.notify_status || ["failed","skipped"].includes(i.notify_status)) &&
                <button disabled={busy} onClick={() => invitationAction(i, "resend")}>{i.notify_attempts ? "Retry WhatsApp" : "Send WhatsApp"}</button>}
              <button disabled={busy} onClick={() => invitationAction(i, "revoke")}>Revoke link</button>
            </div>}
          </div>;
        })}
        <p role="status">{feedback}</p>
      </section>
      <RfqDigestStatusPanel rfqId={rfq.id} rfqNumber={rfq.rfq_number} />
    </div>
  );
}
