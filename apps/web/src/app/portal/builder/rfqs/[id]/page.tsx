"use client";

import React, { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import RfqCollectionWindow from "@/components/procurement/RfqCollectionWindow";
import { fetchApi } from "@/lib/api";
import RfqDigestStatusPanel from "@/components/procurement/digest/RfqDigestStatusPanel";

export default function RFQDetailPage() {
  const params = useParams();
  const router = useRouter();
  const rfqId = params.id as string;

  const [rfq, setRfq] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);

  useEffect(() => {
    async function loadRfq() {
      try {
        const token = localStorage.getItem("nb_token");
        if (!token) {
          router.replace("/login?next=" + encodeURIComponent(window.location.pathname));
          return;
        }
        const detail = await fetchApi(`/procurement/rfqs/${rfqId}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        setRfq(detail);
      } catch (err) {
        console.error("Error loading RFQ:", err);
      } finally {
        setLoading(false);
      }
    }
    loadRfq();
  }, [rfqId]);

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
            <p className="text-xs text-[#2C2624] mt-1">Dispatched to selected suppliers</p>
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
