"use client";

import React, { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import RfqCollectionWindow from "@/components/procurement/RfqCollectionWindow";
import SharedRfqLinkPanel from "@/components/procurement/SharedRfqLinkPanel";
import { fetchApi } from "@/lib/api";
import RfqDigestStatusPanel from "@/components/procurement/digest/RfqDigestStatusPanel";

export default function RFQDetailPage() {
  const params = useParams();
  const router = useRouter();
  const rfqId = params.id as string;

  const [rfq, setRfq] = useState<any>(null);
  const [eligible, setEligible] = useState<any[] | null>(null);
  const [feedback, setFeedback] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    async function loadRfq() {
      try {
        const token = localStorage.getItem("nb_token");
        if (!token) {
          router.replace("/auth?role=builder&mode=login&next=" + encodeURIComponent(`/portal/builder/rfqs/${encodeURIComponent(rfqId)}`));
          return;
        }
        const detail: any = await fetchApi(`/procurement/rfqs/${rfqId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        setRfq(detail);
        if (detail.eligibility_mode === "all_eligible") {
          const result: any = await fetchApi(`/procurement/rfqs/${detail.id}/eligible-vendors`, {
            headers: { Authorization: `Bearer ${token}` },
          });
          const denied = new Set(detail.invited_vendors.filter((i: any) =>
            ["declined","revoked"].includes(i.status) || Date.parse(i.token_expires_at) <= Date.now()
          ).map((i: any) => i.vendor_id));
          setEligible(result.eligible_vendors.filter((v: any) => !denied.has(v.vendor_id)));
        }
      } catch (err) {
        setFeedback("Could not load supplier details. Refresh to retry.");
      } finally {
        setLoading(false);
      }
    }
    loadRfq();
  }, [rfqId, refresh]);

  async function invitationAction(entry: any, action: "copy" | "resend" | "revoke") {
    if (action !== "copy" && !window.confirm(action === "revoke"
        ? "Revoke this invitation? The existing link will stop working."
        : "Send this supplier a WhatsApp invitation?")) return;
    setBusy(true);
    try {
      if (action === "copy") {
        await navigator.clipboard.writeText(window.location.origin + entry.signed_path);
        setFeedback("Private link copied. Share it only with the named supplier.");
      } else {
        const result: any = await fetchApi(`/procurement/rfqs/${rfq.id}/invitations/${entry.invitation_id}/${action}`, {
          method: "POST", headers: { Authorization: `Bearer ${localStorage.getItem("nb_token")}` },
        });
        setFeedback(`Invitation status · ${result.status}`);
        setRefresh(n => n + 1);
      }
    } catch (err: any) {
      setFeedback(err.message || "Action failed. Check the invitation and try again.");
    } finally { setBusy(false); }
  }

  if (loading) return <div className="py-20 text-center text-sm text-[#2C2624]">Loading RFQ details...</div>;
  if (!rfq) return <div className="py-20 text-center text-sm text-[#2C2624]">RFQ not found.</div>;

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      <div className="flex justify-between items-center">
        <Link href="/portal/builder" className="text-xs font-semibold text-[#2C2624] hover:text-[#2C2624]">
          ← Back to Dashboard
        </Link>
        <span className="text-xs font-mono font-bold text-[#7D301A] bg-[#FFE1C3] px-2 py-0.5 rounded">
          {rfq.rfq_number}
        </span>
      </div>

      <div className="bg-white rounded-2xl border border-[#2C2624] p-8 shadow-sm space-y-6">
        <div className="flex justify-between items-start">
          <div>
            <h1 className="text-2xl font-extrabold text-[#2C2624]">Procurement RFQ Summary</h1>
            <p className="text-xs text-[#2C2624] mt-1">{rfq.rfq_number} · {rfq.eligibility_mode === "all_eligible" ? "Eligible supplier inboxes" : "Targeted invitations"}</p>
          </div>
          <span className="px-3 py-1 bg-[#FFE1C3] text-[#7D301A] text-xs font-bold rounded-full uppercase">
            {rfq.status}
          </span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t border-[#2C2624]">
          <div className="bg-[#FEF7EC] p-4 rounded-xl">
            <span className="text-xs text-[#2C2624]">Invited Suppliers</span>
            <div className="text-xl font-bold text-[#2C2624] mt-1">{rfq.invites_count} Vendors</div>
          </div>
          <div className="bg-[#FEF7EC] p-4 rounded-xl">
            <span className="text-xs text-[#2C2624]">Quotation Responses</span>
            <div className="text-xl font-bold text-[#7D301A] mt-1">{rfq.quotes_count} Received</div>
          </div>
          <div className="bg-[#FEF7EC] p-4 rounded-xl">
            <span className="text-xs text-[#2C2624]">Submission Deadline</span>
            <div className="text-sm font-semibold text-[#2C2624] mt-1">
              {rfq.submission_deadline || (rfq.collection_deadline ? "No separate date" : "Open until fulfilled")}
            </div>
          </div>
        </div>

        <RfqCollectionWindow rfq={rfq} manage />
        {["open","issued","active","submitted","quoted"].includes(rfq.status) && <SharedRfqLinkPanel rfqId={rfq.id} token="" />}
        <section className="space-y-3 border-t-2 border-[#2C2624] pt-4 text-sm">
          <h2 className="font-black">Supplier invitations</h2>
          {eligible && <details>
            <summary className="cursor-pointer font-bold">{eligible.length} eligible supplier inboxes</summary>
            <p>Eligibility is checked when a supplier opens the RFQ. Individual invitations are tracked separately.</p>
            {eligible.map(v => <p key={v.vendor_id}>{v.name} · {v.town}</p>)}
          </details>}
          {!rfq.whatsapp_configured && <p>WhatsApp is not configured. You can share a private link manually.</p>}
          {rfq.invited_vendors?.map((i: any) => {
            const open = ["open","issued","active","submitted"].includes(rfq.status);
            const usable = open && i.signed_path && !["declined","revoked"].includes(i.status);
            return <div className="space-y-2 bg-[#FEF7EC] p-3" key={i.invitation_id}>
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

        <div className="pt-6 border-t border-[#2C2624] flex justify-between items-center">
          <Link
            href={`/portal/builder/rfqs/${rfq.id}/compare`}
            className="px-6 py-2.5 bg-[#2C2624] text-white text-xs font-bold rounded-lg hover:bg-[#2C2624] shadow"
          >
            Compare Quotations →
          </Link>
        </div>
      </div>
    </div>
  );
}
