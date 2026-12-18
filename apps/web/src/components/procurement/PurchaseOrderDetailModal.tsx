"use client";

import React, { useEffect, useState } from "react";
import { API_BASE_URL, fetchApi } from "@/lib/api";

interface PurchaseOrderDetailModalProps {
  poId: string;
  token: string;
  roleMode: "builder" | "vendor";
  onClose: () => void;
  onUpdated: () => void;
}

export default function PurchaseOrderDetailModal({
  poId,
  token,
  roleMode,
  onClose,
  onUpdated,
}: PurchaseOrderDetailModalProps) {
  const [po, setPo] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  // Vendor Acknowledge / Schedule
  const [expDate, setExpDate] = useState("");
  const [schedNotes, setSchedNotes] = useState("");

  // Builder GRN form
  const [grnChallan, setGrnChallan] = useState("");
  const [grnNotes, setGrnNotes] = useState("");
  const [grnLines, setGrnLines] = useState<
    Array<{ purchase_order_item_id: string; material_name: string; remaining: number; received_qty: number; accepted_qty: number; rejected_qty: number; damaged_qty: number }>
  >([]);

  // Invoice form
  const [invNo, setInvNo] = useState("");
  const [invDate, setInvDate] = useState("");
  const [invAmountInr, setInvAmountInr] = useState("");
  const [invNotes, setInvNotes] = useState("");

  // Payment form
  const [payRef, setPayRef] = useState("");
  const [payMode, setPayMode] = useState("bank_transfer");
  const [payAmountInr, setPayAmountInr] = useState("");
  const [payInvId, setPayInvId] = useState("");
  const [payNotes, setPayNotes] = useState("");

  // Approval & revision controls
  const [approvalReason, setApprovalReason] = useState("");
  const [revisionReason, setRevisionReason] = useState("");
  const [revisionNotes, setRevisionNotes] = useState("");
  const [revisionAddress, setRevisionAddress] = useState("");

  const loadDetail = async () => {
    setLoading(true);
    setError(null);
    try {
      const data: any = await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setPo(data);
      setExpDate(data.expected_delivery_date ? String(data.expected_delivery_date).split("T")[0] : "");
      setSchedNotes(data.delivery_schedule_notes || "");
      setGrnLines(
        (data.items || []).map((it: any) => ({
          purchase_order_item_id: it.id,
          material_name: it.material_name,
          remaining: Number(it.remaining_qty ?? it.quantity),
          received_qty: Number(it.remaining_qty ?? 0),
          accepted_qty: Number(it.remaining_qty ?? 0),
          rejected_qty: 0,
          damaged_qty: 0,
        }))
      );
    } catch (e: any) {
      setError(e.message || "Could not load Purchase Order details.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadDetail();
  }, [poId]);

  const handleDownloadPdf = async () => {
    try {
      const res = await fetch(`${API_BASE_URL}/procurement/purchase-orders/${encodeURIComponent(poId)}/pdf`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error("Failed to download PO PDF");
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${po?.po_number || poId}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (e: any) {
      setError(e.message || "PDF download failed.");
    }
  };

  const handleAcknowledge = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/acknowledge`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          expected_delivery_date: expDate || null,
          delivery_schedule_notes: schedNotes || null,
        }),
      });
      setMsg("Purchase Order acknowledged & delivery schedule saved.");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Acknowledgement failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleGrnSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      const activeItems = grnLines
        .filter((l) => l.received_qty > 0)
        .map((l) => ({
          purchase_order_item_id: l.purchase_order_item_id,
          received_qty: Number(l.received_qty),
          accepted_qty: Number(l.accepted_qty),
          rejected_qty: Number(l.rejected_qty),
          damaged_qty: Number(l.damaged_qty),
        }));
      const res: any = await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/grn`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          delivery_challan_no: grnChallan || null,
          notes: grnNotes || null,
          items: activeItems,
        }),
      });
      setMsg(`GRN ${res.grn_number} recorded. PO status is now ${res.po_status}.`);
      setGrnChallan("");
      setGrnNotes("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Failed to record GRN.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleInvoiceSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/invoices`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          invoice_number: invNo,
          invoice_date: invDate || null,
          amount_inr: Number(invAmountInr),
          notes: invNotes || null,
        }),
      });
      setMsg(`Invoice ${invNo} recorded.`);
      setInvNo("");
      setInvAmountInr("");
      setInvNotes("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Failed to submit invoice.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleReviewInvoice = async (invoiceId: string, decision: "approved" | "rejected") => {
    setSubmitting(true);
    setError(null);
    try {
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/invoices/${encodeURIComponent(invoiceId)}/review`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ decision }),
      });
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Invoice review failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handlePaymentSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/payments`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          invoice_id: payInvId || null,
          payment_reference: payRef,
          payment_mode: payMode,
          amount_inr: Number(payAmountInr),
          notes: payNotes || null,
        }),
      });
      setMsg(`Payment reference ${payRef} recorded.`);
      setPayRef("");
      setPayAmountInr("");
      setPayNotes("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Failed to record payment.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleApprovePo = async () => {
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      const res: any = await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/approvals`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason: approvalReason || null }),
      });
      setMsg(res.issued ? "PO fully approved and issued." : "Approval recorded. Awaiting the next approver.");
      setApprovalReason("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Approval failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleRevisePo = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      const res: any = await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/revisions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          reason: revisionReason,
          notes: revisionNotes || undefined,
          delivery_address: revisionAddress || undefined,
        }),
      });
      setMsg(`PO revised to revision ${res.revision}.`);
      setRevisionReason("");
      setRevisionNotes("");
      setRevisionAddress("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Revision failed.");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 bg-[#2C2624]/75 flex items-center justify-center p-4">
      <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] max-w-5xl w-full max-h-[92vh] overflow-y-auto p-6 space-y-6">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b-4 border-[#2C2624] pb-4">
          <div>
            <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2.5 py-1">
              {po?.po_number || "PURCHASE ORDER"}
            </span>
            <h2 className="text-2xl font-black uppercase text-[#2C2624] mt-2">
              {po?.project_name || "Purchase Order Workspace"}
            </h2>
            {po && (
              <p className="text-xs font-bold text-[#2C2624]">
                Vendor: {po.vendor?.name} • Status: <span className="uppercase text-[#2C2624] font-black">{po.status}</span> • Revision: <span className="font-black">{po.revision || 1}</span> • Value: {po.total_inr}
              </p>
            )}
            {po && (
              <p className="text-[11px] font-bold text-[#2C2624]/75 mt-1">
                {po.requirement_code ? `Requirement: ${po.requirement_code}` : "Requirement: —"} • RFQ: {po.rfq_number || "—"} • Source:{" "}
                {po.order_origin === "external_api" ? `External API (${po.source_system || "API"})` : "Connect and Builds portal"}
                {po.external_po_id ? ` • External PO Reference: ${po.external_po_id}` : ""}
              </p>
            )}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={handleDownloadPdf}
              className="px-3 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] hover:bg-[#B94D24] transition"
            >
              📄 Download PO PDF
            </button>
            <button
              type="button"
              onClick={onClose}
              className="px-3 py-2 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] hover:bg-[#FEF7EC]"
            >
              ✕ Close
            </button>
          </div>
        </div>

        {error && <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#7D301A]">{error}</div>}
        {msg && <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#7D301A]">{msg}</div>}

        {loading || !po ? (
          <div className="p-8 text-center text-xs font-black uppercase">Loading Purchase Order...</div>
        ) : (
          <div className="space-y-6">
            {/* Financial Summary Bar */}
            <div className="grid grid-cols-1 sm:grid-cols-4 gap-3">
              <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]/40">
                <div className="text-[10px] font-black uppercase text-[#2C2624]">PO Value</div>
                <div className="font-mono text-base font-black">{po.total_inr}</div>
              </div>
              <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
                <div className="text-[10px] font-black uppercase text-[#2C2624]">Invoiced</div>
                <div className="font-mono text-base font-black">
                  ₹{((po.financial_summary?.invoiced_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="p-3 border-2 border-[#2C2624] bg-[#FFE1C3]">
                <div className="text-[10px] font-black uppercase text-[#2C2624]">Paid</div>
                <div className="font-mono text-base font-black">
                  ₹{((po.financial_summary?.paid_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                </div>
              </div>
              <div className="p-3 border-2 border-[#2C2624] bg-[#FFE1C3]">
                <div className="text-[10px] font-black uppercase text-[#2C2624]">Balance Due</div>
                <div className="font-mono text-base font-black">
                  ₹{((po.financial_summary?.balance_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                </div>
              </div>
            </div>

            {/* Approval workflow */}
            <div className="border-2 border-[#2C2624] p-4 bg-[#FEF7EC]/30 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-black uppercase">Approval Workflow</h3>
                <span className="text-[10px] font-black uppercase px-2 py-1 border-2 border-[#2C2624] bg-white">
                  {po.approval_status || "not_required"} • {po.approvals?.length || 0}/{po.required_approvals || 0} recorded
                </span>
              </div>
              {po.status === "pending_approval" && (
                <p className="text-xs font-bold text-[#7D301A] bg-[#FFE1C3] border-2 border-[#2C2624] p-2">
                  This Purchase Order requires {po.required_approvals} distinct approver(s) before it is issued.
                </p>
              )}
              {Array.isArray(po.approvals) && po.approvals.length > 0 && (
                <ul className="text-xs font-bold space-y-1">
                  {po.approvals.map((a: any) => (
                    <li key={a.id} className="flex flex-wrap gap-2">
                      <span className="font-black">Level {a.approval_level}</span>
                      <span>{a.approver_user_id}</span>
                      <span className="uppercase text-[#7D301A]">{a.decision}</span>
                      {a.reason && <span className="text-[#2C2624]">— {a.reason}</span>}
                    </li>
                  ))}
                </ul>
              )}
              {roleMode === "builder" && po.can_approve && (
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={approvalReason}
                    onChange={(e) => setApprovalReason(e.target.value)}
                    placeholder="Approval note (optional)"
                    className="flex-1 p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                  />
                  <button
                    type="button"
                    onClick={handleApprovePo}
                    disabled={submitting}
                    className="px-4 py-2 bg-[#FFE1C3] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                  >
                    ✓ Approve PO
                  </button>
                </div>
              )}
            </div>

            {/* Controlled PO revision */}
            {roleMode === "builder" && !["cancelled", "delivered", "pending_approval"].includes(po.status) && (
              <form onSubmit={handleRevisePo} className="border-2 border-[#2C2624] p-4 bg-[#FEF7EC] space-y-3">
                <h3 className="text-sm font-black uppercase">Create Controlled PO Revision</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    value={revisionAddress}
                    onChange={(e) => setRevisionAddress(e.target.value)}
                    placeholder={`Delivery address (current: ${po.delivery_address || "—"})`}
                    className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                  />
                  <input
                    type="text"
                    value={revisionNotes}
                    onChange={(e) => setRevisionNotes(e.target.value)}
                    placeholder="Revised instructions / notes"
                    className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                  />
                </div>
                <div className="flex flex-col sm:flex-row gap-2">
                  <input
                    type="text"
                    value={revisionReason}
                    onChange={(e) => setRevisionReason(e.target.value)}
                    placeholder="Revision reason (required)"
                    className="flex-1 p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                    required
                  />
                  <button
                    type="submit"
                    disabled={submitting || !revisionReason.trim()}
                    className="px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#B94D24] disabled:opacity-50"
                  >
                    Revise PO
                  </button>
                </div>
              </form>
            )}

            {/* Revision history */}
            {Array.isArray(po.revisions) && po.revisions.length > 0 && (
              <div className="border-2 border-[#2C2624] p-3">
                <h3 className="text-sm font-black uppercase mb-2">Revision History</h3>
                <ul className="text-xs font-bold space-y-1">
                  {po.revisions.map((r: any) => (
                    <li key={r.id}>
                      Rev {r.revision_number} • <span className="uppercase">{r.status}</span>
                      {r.reason ? ` — ${r.reason}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            {/* Line Items Delivery Tracker */}
            <div className="space-y-2">
              <h3 className="text-sm font-black uppercase border-b-2 border-[#2C2624] pb-1">
                Ordered Items &amp; Delivery Acceptance
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-xs border-2 border-[#2C2624]">
                  <thead className="bg-[#2C2624] text-white uppercase text-[10px]">
                    <tr>
                      <th className="p-2 text-left">Material / Service</th>
                      <th className="p-2 text-right">Ordered</th>
                      <th className="p-2 text-right">Accepted</th>
                      <th className="p-2 text-right">Rejected / Damaged</th>
                      <th className="p-2 text-right">Remaining</th>
                      <th className="p-2 text-right">Line Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(po.items || []).map((it: any) => (
                      <tr key={it.id} className="border-t border-[#2C2624] font-bold">
                        <td className="p-2">{it.material_name}</td>
                        <td className="p-2 text-right font-mono">{it.quantity} {it.unit}</td>
                        <td className="p-2 text-right font-mono text-[#7D301A]">{it.accepted_qty || 0}</td>
                        <td className="p-2 text-right font-mono text-[#7D301A]">{(it.rejected_qty || 0) + (it.damaged_qty || 0)}</td>
                        <td className="p-2 text-right font-mono">{it.remaining_qty ?? it.quantity}</td>
                        <td className="p-2 text-right font-mono">{it.total_inr}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Vendor Acknowledge & Schedule */}
            {roleMode === "vendor" && (po.status === "issued" || po.status === "acknowledged") && (
              <form onSubmit={handleAcknowledge} className="border-2 border-[#2C2624] p-4 bg-[#FEF7EC]/30 space-y-3">
                <h3 className="text-sm font-black uppercase">
                  {po.status === "issued" ? "Acknowledge Order & Schedule Delivery" : "Update Delivery Schedule"}
                </h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-[10px] font-black uppercase mb-1">Expected Delivery Date</label>
                    <input
                      type="date"
                      value={expDate}
                      onChange={(e) => setExpDate(e.target.value)}
                      className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                    />
                  </div>
                  <div>
                    <label className="block text-[10px] font-black uppercase mb-1">Dispatch / Vehicle Notes</label>
                    <input
                      type="text"
                      value={schedNotes}
                      onChange={(e) => setSchedNotes(e.target.value)}
                      placeholder="e.g. Morning tipper batch by 9 AM"
                      className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                    />
                  </div>
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-[#B94D24] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                >
                  {po.status === "issued" ? "✓ Acknowledge PO & Save Schedule" : "Update Schedule"}
                </button>
              </form>
            )}

            {/* Builder GRN Receipt Form */}
            {roleMode === "builder" && ["issued", "acknowledged", "part_delivered"].includes(po.status) && (
              <form onSubmit={handleGrnSubmit} className="border-2 border-[#2C2624] p-4 bg-[#FFE1C3]/70 space-y-3">
                <h3 className="text-sm font-black uppercase">Record Goods Receipt Note (GRN / Partial Delivery)</h3>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <input
                    type="text"
                    value={grnChallan}
                    onChange={(e) => setGrnChallan(e.target.value)}
                    placeholder="Delivery Challan No. (optional)"
                    className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                  />
                  <input
                    type="text"
                    value={grnNotes}
                    onChange={(e) => setGrnNotes(e.target.value)}
                    placeholder="Inspection notes (optional)"
                    className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                  />
                </div>
                <div className="space-y-2">
                  {grnLines.map((gl, idx) => (
                    <div key={gl.purchase_order_item_id} className="grid grid-cols-1 sm:grid-cols-5 gap-2 items-center bg-white p-2 border border-[#2C2624] text-xs">
                      <div className="font-black sm:col-span-1">
                        {gl.material_name}
                        <div className="text-[10px] font-mono text-[#2C2624]">Rem: {gl.remaining}</div>
                      </div>
                      <label className="text-[10px] font-black uppercase">
                        Received
                        <input
                          type="number"
                          min="0"
                          value={gl.received_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Number(e.target.value));
                            setGrnLines((prev) =>
                              prev.map((x, i) => (i === idx ? { ...x, received_qty: val, accepted_qty: Math.max(0, val - x.rejected_qty - x.damaged_qty) } : x))
                            );
                          }}
                          className="w-full p-1 border border-[#2C2624] font-mono mt-0.5"
                        />
                      </label>
                      <label className="text-[10px] font-black uppercase">
                        Accepted
                        <input
                          type="number"
                          min="0"
                          value={gl.accepted_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Number(e.target.value));
                            setGrnLines((prev) => prev.map((x, i) => (i === idx ? { ...x, accepted_qty: val } : x)));
                          }}
                          className="w-full p-1 border border-[#2C2624] font-mono mt-0.5"
                        />
                      </label>
                      <label className="text-[10px] font-black uppercase">
                        Rejected
                        <input
                          type="number"
                          min="0"
                          value={gl.rejected_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Number(e.target.value));
                            setGrnLines((prev) => prev.map((x, i) => (i === idx ? { ...x, rejected_qty: val } : x)));
                          }}
                          className="w-full p-1 border border-[#2C2624] font-mono mt-0.5"
                        />
                      </label>
                      <label className="text-[10px] font-black uppercase">
                        Damaged
                        <input
                          type="number"
                          min="0"
                          value={gl.damaged_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Number(e.target.value));
                            setGrnLines((prev) => prev.map((x, i) => (i === idx ? { ...x, damaged_qty: val } : x)));
                          }}
                          className="w-full p-1 border border-[#2C2624] font-mono mt-0.5"
                        />
                      </label>
                    </div>
                  ))}
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                >
                  ✓ Post Goods Receipt (GRN)
                </button>
              </form>
            )}

            {/* Recorded GRNs List */}
            {Array.isArray(po.grns) && po.grns.length > 0 && (
              <div className="space-y-2">
                <h3 className="text-sm font-black uppercase border-b-2 border-[#2C2624] pb-1">GRN History ({po.grns.length})</h3>
                {po.grns.map((g: any) => (
                  <div key={g.id} className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC] text-xs flex justify-between">
                    <div>
                      <span className="font-mono font-black">{g.grn_number}</span>
                      {g.delivery_challan_no ? ` • Challan: ${g.delivery_challan_no}` : ""}
                      {g.notes ? ` • ${g.notes}` : ""}
                    </div>
                    <span className="font-mono text-[#2C2624]">{g.received_at ? g.received_at.split("T")[0] : ""}</span>
                  </div>
                ))}
              </div>
            )}

            {/* Invoices & Payments */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="border-2 border-[#2C2624] p-4 space-y-3">
                <h3 className="text-sm font-black uppercase border-b border-[#2C2624] pb-1">Invoices ({po.invoices?.length || 0})</h3>
                {po.status !== "cancelled" && (
                  <form onSubmit={handleInvoiceSubmit} className="space-y-2 bg-[#FEF7EC] p-3 border border-[#2C2624]">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        required
                        value={invNo}
                        onChange={(e) => setInvNo(e.target.value)}
                        placeholder="Invoice No. *"
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="1"
                        required
                        value={invAmountInr}
                        onChange={(e) => setInvAmountInr(e.target.value)}
                        placeholder="Amount ₹ *"
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="date"
                        value={invDate}
                        onChange={(e) => setInvDate(e.target.value)}
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      />
                      <input
                        type="text"
                        value={invNotes}
                        onChange={(e) => setInvNotes(e.target.value)}
                        placeholder="Notes"
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      />
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="px-3 py-1.5 bg-[#2C2624] text-white text-[11px] font-black uppercase border border-[#2C2624]"
                    >
                      + Record Invoice
                    </button>
                  </form>
                )}
                {(po.invoices || []).map((inv: any) => (
                  <div key={inv.id} className="p-2.5 border border-[#2C2624] text-xs flex justify-between items-center gap-2">
                    <div>
                      <div className="font-mono font-black">{inv.invoice_number} — {inv.amount_inr}</div>
                      <div className="text-[10px] uppercase font-bold text-[#2C2624]">Status: {inv.status}</div>
                    </div>
                    {roleMode === "builder" && inv.status === "submitted" && (
                      <div className="flex gap-1">
                        <button
                          type="button"
                          onClick={() => handleReviewInvoice(inv.id, "approved")}
                          className="px-2 py-1 bg-[#FFE1C3] text-[#2C2624] text-[10px] font-black uppercase border border-[#2C2624]"
                        >
                          Approve
                        </button>
                        <button
                          type="button"
                          onClick={() => handleReviewInvoice(inv.id, "rejected")}
                          className="px-2 py-1 bg-[#FFE1C3] text-[#2C2624] text-[10px] font-black uppercase border border-[#2C2624]"
                        >
                          Reject
                        </button>
                      </div>
                    )}
                  </div>
                ))}
              </div>

              <div className="border-2 border-[#2C2624] p-4 space-y-3">
                <h3 className="text-sm font-black uppercase border-b border-[#2C2624] pb-1">Payments ({po.payments?.length || 0})</h3>
                {roleMode === "builder" && po.status !== "cancelled" && (
                  <form onSubmit={handlePaymentSubmit} className="space-y-2 bg-[#FEF7EC] p-3 border border-[#2C2624]">
                    <div className="grid grid-cols-2 gap-2">
                      <input
                        type="text"
                        required
                        value={payRef}
                        onChange={(e) => setPayRef(e.target.value)}
                        placeholder="UTR / Ref No. *"
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      />
                      <input
                        type="number"
                        step="0.01"
                        min="1"
                        required
                        value={payAmountInr}
                        onChange={(e) => setPayAmountInr(e.target.value)}
                        placeholder="Amount ₹ *"
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      />
                    </div>
                    <div className="grid grid-cols-2 gap-2">
                      <select
                        value={payMode}
                        onChange={(e) => setPayMode(e.target.value)}
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      >
                        <option value="bank_transfer">NEFT / RTGS / IMPS</option>
                        <option value="upi">UPI</option>
                        <option value="cheque">Cheque</option>
                        <option value="cash">Cash</option>
                      </select>
                      <select
                        value={payInvId}
                        onChange={(e) => setPayInvId(e.target.value)}
                        className="p-1.5 border border-[#2C2624] text-xs font-bold bg-white"
                      >
                        <option value="">Against PO (General)</option>
                        {(po.invoices || [])
                          .filter((x: any) => x.status !== "rejected")
                          .map((x: any) => (
                            <option key={x.id} value={x.id}>{x.invoice_number} ({x.amount_inr})</option>
                          ))}
                      </select>
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="px-3 py-1.5 bg-[#FFE1C3] text-[#2C2624] text-[11px] font-black uppercase border border-[#2C2624]"
                    >
                      + Record Payment
                    </button>
                  </form>
                )}
                {(po.payments || []).map((pay: any) => (
                  <div key={pay.id} className="p-2.5 border border-[#2C2624] text-xs flex justify-between items-center">
                    <div>
                      <div className="font-mono font-black">{pay.payment_reference} — {pay.amount_inr}</div>
                      <div className="text-[10px] uppercase font-bold text-[#2C2624]">{pay.payment_mode}</div>
                    </div>
                    <span className="font-mono text-[10px] text-[#2C2624]">{pay.paid_at ? pay.paid_at.split("T")[0] : ""}</span>
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
