"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { fetchApi } from "@/lib/api";

type RequestRow = {
  quote_id: string;
  quote_number: string;
  quote_revision: number;
  rfq_id: string;
  rfq_number: string;
  vendor_name: string;
  requester_name: string;
  total_inr: string;
  required_approvals: number;
  approvals_recorded: number;
  approval_status: "pending" | "ready" | "stale" | "issued";
  approved_by_me: boolean;
  po_number?: string;
};

export default function BuilderApprovalQueue() {
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [role, setRole] = useState("");
  const [needsLogin, setNeedsLogin] = useState(false);
  const refresh = async () => {
    setLoading(true);
    setError("");
    const token = localStorage.getItem("nb_token") || "";
    if (!token) {
      setNeedsLogin(true);
      setLoading(false);
      return;
    }
    try {
      setRole(JSON.parse(localStorage.getItem("nb_user") || "{}").role || "");
      const result: any = await fetchApi("/procurement/approval-requests", { headers: { Authorization: `Bearer ${token}` } });
      setRows(Array.isArray(result.approvals) ? result.approvals : []);
    } catch (e: any) {
      setError(e.message || "Unable to load approval requests.");
    } finally {
      setLoading(false);
    }
  };
  useEffect(() => { void refresh(); }, []);
  return (
    <main className="max-w-6xl mx-auto px-4 py-8 space-y-5 text-[#2C2624]">
      <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6">
        <Link href="/portal/builder" className="text-xs font-bold underline">← Builder Dashboard</Link>
        <h1 className="text-2xl font-black uppercase mt-3">Approval Queue</h1>
        <p className="text-sm mt-2">Review requested quotation revisions. Nothing in this queue creates a purchase order until all required approvals are recorded and the builder issues the PO.</p>
        <p className="text-xs mt-2">For purchase orders already awaiting approval under the existing workflow, open Purchase Orders in the Builder Dashboard.</p>
        <button type="button" onClick={refresh} disabled={loading} className="border-2 border-[#2C2624] py-2 px-3 font-black uppercase text-xs mt-4 disabled:opacity-50">Refresh</button>
      </div>
      {needsLogin ? <Link href="/auth?role=builder&mode=login&next=%2Fportal%2Fbuilder%2Fapprovals" className="font-bold underline">Sign in as builder →</Link>
        : loading ? <p role="status">Loading approval requests...</p>
        : error ? <p role="alert" className="border-2 border-[#2C2624] bg-[#FFE1C3] p-4 font-bold">{error}</p>
        : rows.length === 0 ? <p className="bg-white border-2 border-[#2C2624] p-4 font-bold">No quotation approval requests. Open an RFQ comparison to request approval of your chosen quotation.</p>
        : rows.map(row => (
          <section key={row.quote_id} className="bg-white border-2 border-[#2C2624] p-4 shadow-[3px_3px_0px_#2C2624] flex flex-wrap gap-4 justify-between items-center">
            <div className="space-y-1">
              <p className="font-black">{row.vendor_name} · {row.total_inr}</p>
              <p className="text-sm font-mono">{row.rfq_number} / {row.quote_number} · Revision {row.quote_revision}</p>
              <p className="text-xs">Requested by {row.requester_name} · {row.approvals_recorded}/{row.required_approvals} approvals</p>
              <p className="font-bold text-xs uppercase">{row.approval_status === "ready" ? "Ready to issue"
                : row.approval_status === "stale" ? "No longer eligible"
                : row.approval_status === "issued" ? `Purchase Order ${row.po_number || "created"}`
                : row.approved_by_me ? "You have approved; awaiting other approvers" : "Awaiting approval"}</p>
            </div>
            <Link href={`/portal/builder/rfqs/${encodeURIComponent(row.rfq_id)}/compare`}
              className="bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624] px-4 py-3">
              {row.approval_status === "pending" && role === "approver" && !row.approved_by_me
                ? "Review quotation & approve" : row.approval_status === "ready" ? "Review & issue PO" : "View comparison"} →
            </Link>
          </section>
        ))
      }
    </main>
  );
}
