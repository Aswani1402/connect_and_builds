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
  const [acceptNotes, setAcceptNotes] = useState("");
  const [rejectReason, setRejectReason] = useState("");

  // Delivery tracking update
  const [deliveryStatus, setDeliveryStatus] = useState("processing");
  const [deliveryTrackingRef, setDeliveryTrackingRef] = useState("");
  const [deliveryCarrier, setDeliveryCarrier] = useState("");
  const [deliveryVehicleNotes, setDeliveryVehicleNotes] = useState("");
  const [deliveryExpectedDate, setDeliveryExpectedDate] = useState("");
  const [deliveryNote, setDeliveryNote] = useState("");
  const [deliveryQty, setDeliveryQty] = useState<Record<string, number>>({});

  // Builder GRN form
  const [grnChallan, setGrnChallan] = useState("");
  const [grnNotes, setGrnNotes] = useState("");
  const [grnReceivedDate, setGrnReceivedDate] = useState(() => new Date().toISOString().slice(0, 10));
  const [grnIdempotencyKey, setGrnIdempotencyKey] = useState("");
  const [grnRequestException, setGrnRequestException] = useState(false);
  const [grnExceptionReason, setGrnExceptionReason] = useState("");
  const [grnReviewNotes, setGrnReviewNotes] = useState("");
  const [grnLines, setGrnLines] = useState<
    Array<{
      purchase_order_item_id: string;
      material_name: string;
      remaining: number;
      received_qty: number;
      accepted_qty: number;
      rejected_qty: number;
      damaged_qty: number;
      remarks: string;
    }>
  >([]);

  const newIdempotencyKey = () => {
    if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
      return `grn-${crypto.randomUUID()}`;
    }
    return `grn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  };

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
      const dt = data.delivery_tracking || {};
      setDeliveryStatus(data.delivery_status && data.delivery_status !== "pending" ? data.delivery_status : "processing");
      setDeliveryTrackingRef(dt.tracking_ref || "");
      setDeliveryCarrier(dt.carrier || "");
      setDeliveryVehicleNotes(dt.vehicle_notes || "");
      setDeliveryExpectedDate(
        dt.expected_delivery_date
          ? String(dt.expected_delivery_date).split("T")[0]
          : data.expected_delivery_date
            ? String(data.expected_delivery_date).split("T")[0]
            : ""
      );
      setDeliveryQty(
        Object.fromEntries(
          (data.items || []).map((it: any) => [
            it.id,
            Number(
              (dt.last_delivered_quantities || []).find((x: any) => x.purchase_order_item_id === it.id)?.delivered_qty ??
                it.remaining_qty ??
                it.quantity ??
                0
            ),
          ])
        )
      );
      setGrnLines(
        (data.items || []).map((it: any) => ({
          purchase_order_item_id: it.id,
          material_name: it.material_name,
          remaining: Number(it.remaining_qty ?? it.quantity),
          received_qty: 0,
          accepted_qty: 0,
          rejected_qty: 0,
          damaged_qty: 0,
          remarks: "",
        }))
      );
      setGrnIdempotencyKey((prev) => prev || newIdempotencyKey());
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

  const handleVendorAccept = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/accept`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          expected_delivery_date: expDate || null,
          delivery_schedule_notes: schedNotes || null,
          notes: acceptNotes || null,
        }),
      });
      setMsg("Purchase Order accepted. You can now post processing and delivery updates.");
      setAcceptNotes("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Acceptance failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleVendorReject = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!rejectReason.trim()) {
      setError("A rejection reason is required.");
      return;
    }
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/reject`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason: rejectReason.trim() }),
      });
      setMsg("Purchase Order rejected.");
      setRejectReason("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Rejection failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleDeliveryUpdate = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      const items = Object.entries(deliveryQty).map(([id, qty]) => ({
        purchase_order_item_id: id,
        delivered_qty: Math.max(0, Math.round(Number(qty) || 0)),
      }));
      await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/delivery`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          status: deliveryStatus,
          tracking_ref: deliveryTrackingRef || null,
          carrier: deliveryCarrier || null,
          vehicle_notes: deliveryVehicleNotes || null,
          expected_delivery_date: deliveryExpectedDate || null,
          note: deliveryNote || null,
          items,
        }),
      });
      setMsg(`Delivery status updated to ${deliveryStatus.replace(/_/g, " ")}.`);
      setDeliveryNote("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Delivery update failed.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleGrnSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);
    setMsg(null);
    const activeLines = grnLines.filter((l) => Number(l.received_qty) > 0 || Number(l.accepted_qty) > 0 || Number(l.rejected_qty) > 0 || Number(l.damaged_qty) > 0);
    if (activeLines.length === 0) {
      setError("Enter received quantities before posting a GRN.");
      return;
    }
    for (const l of activeLines) {
      const rcv = Number(l.received_qty);
      const acc = Number(l.accepted_qty);
      const rej = Number(l.rejected_qty);
      const dmg = Number(l.damaged_qty);
      if ([rcv, acc, rej, dmg].some((n) => !Number.isInteger(n) || n < 0)) {
        setError("All GRN quantities must be non-negative whole numbers.");
        return;
      }
      if (rcv <= 0) {
        setError(`Received quantity for ${l.material_name} must be greater than zero.`);
        return;
      }
      if (acc + rej + dmg !== rcv) {
        setError(`For ${l.material_name}, accepted + rejected + damaged must equal received quantity.`);
        return;
      }
    }
    if (grnRequestException && !grnExceptionReason.trim()) {
      setError("An over-receipt exception reason is required.");
      return;
    }
    setSubmitting(true);
    try {
      const items = activeLines.map((l) => ({
        purchase_order_item_id: l.purchase_order_item_id,
        received_qty: Number(l.received_qty),
        accepted_qty: Number(l.accepted_qty),
        rejected_qty: Number(l.rejected_qty),
        damaged_qty: Number(l.damaged_qty),
        remarks: l.remarks || null,
      }));
      const res: any = await fetchApi(`/procurement/purchase-orders/${encodeURIComponent(poId)}/grn`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          received_date: grnReceivedDate || null,
          delivery_challan_no: grnChallan || null,
          notes: grnNotes || null,
          idempotency_key: grnIdempotencyKey || newIdempotencyKey(),
          request_over_receipt_exception: grnRequestException,
          over_receipt_reason: grnExceptionReason || null,
          items,
        }),
      });
      if (res.exception_status === "pending") {
        setMsg(`GRN ${res.grn_number} held for over-receipt exception review.`);
      } else {
        setMsg(`GRN ${res.grn_number} recorded. PO status is now ${res.po_status}.`);
      }
      setGrnChallan("");
      setGrnNotes("");
      setGrnRequestException(false);
      setGrnExceptionReason("");
      setGrnIdempotencyKey(newIdempotencyKey());
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "Failed to record GRN.");
    } finally {
      setSubmitting(false);
    }
  };

  const handleGrnExceptionReview = async (grnId: string, decision: "approved" | "rejected") => {
    setSubmitting(true);
    setError(null);
    setMsg(null);
    try {
      const res: any = await fetchApi(
        `/procurement/purchase-orders/${encodeURIComponent(poId)}/grns/${encodeURIComponent(grnId)}/exception`,
        {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify({ decision, notes: grnReviewNotes || null }),
        }
      );
      setMsg(
        decision === "approved"
          ? `GRN ${res.grn_number} exception approved and receipts applied.`
          : `GRN ${res.grn_number} exception rejected; quantities not applied.`
      );
      setGrnReviewNotes("");
      await loadDetail();
      onUpdated();
    } catch (e: any) {
      setError(e.message || "GRN exception review failed.");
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
                Vendor: {po.vendor?.name} • Status: <span className="uppercase text-[#2C2624] font-black">{po.status}</span> • Delivery:{" "}
                <span className="uppercase font-black">{(po.delivery_status || "pending").replace(/_/g, " ")}</span> • Revision:{" "}
                <span className="font-black">{po.revision || 1}</span> • Value: {po.total_inr}
              </p>
            )}
            {po && (
              <p className="text-[11px] font-bold text-[#2C2624]/75 mt-1">
                {po.requirement_code ? `Requirement: ${po.requirement_code}` : "Requirement: —"} • RFQ: {po.rfq_number || "—"}
                {po.quote_number ? ` • Quote: ${po.quote_number}` : ""} • Source:{" "}
                {po.order_origin === "external_api" ? `External API (${po.source_system || "API"})` : "Connect and Builds portal"}
                {po.external_po_id ? ` • External PO Reference: ${po.external_po_id}` : ""}
              </p>
            )}
            {po && (
              <p className="text-[11px] font-bold text-[#2C2624]/75 mt-1">
                Delivery Address: {po.delivery_address || "—"}
                {po.expected_delivery_date ? ` • Expected: ${String(po.expected_delivery_date).slice(0, 10)}` : ""}
                {po.delivery_schedule_notes ? ` • Schedule: ${po.delivery_schedule_notes}` : ""}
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
            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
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
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-2 text-[11px] font-bold">
              <div className="p-2 border-2 border-[#2C2624] bg-white">
                <div className="text-[9px] uppercase font-black">Subtotal</div>
                <div className="font-mono">₹{((po.subtotal_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
              </div>
              <div className="p-2 border-2 border-[#2C2624] bg-white">
                <div className="text-[9px] uppercase font-black">Tax</div>
                <div className="font-mono">₹{((po.tax_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
              </div>
              <div className="p-2 border-2 border-[#2C2624] bg-white">
                <div className="text-[9px] uppercase font-black">Transport</div>
                <div className="font-mono">₹{((po.delivery_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
              </div>
              <div className="p-2 border-2 border-[#2C2624] bg-white">
                <div className="text-[9px] uppercase font-black">Other Charges</div>
                <div className="font-mono">₹{((po.other_charges_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</div>
              </div>
              <div className="p-2 border-2 border-[#2C2624] bg-[#FEF7EC]">
                <div className="text-[9px] uppercase font-black">Total</div>
                <div className="font-mono">{po.total_inr}</div>
              </div>
            </div>

            {/* Parties & Commercial Terms */}
            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs font-bold">
              <div className="p-3 border-2 border-[#2C2624] bg-white space-y-1">
                <div className="text-[10px] font-black uppercase">Vendor Details</div>
                <div>{po.vendor?.name}</div>
                {po.vendor?.contact_person && <div>Contact: {po.vendor.contact_person}</div>}
                {po.vendor?.phone && <div>Phone: {po.vendor.phone}</div>}
                {po.vendor?.gstin && <div>GSTIN: {po.vendor.gstin}</div>}
                {po.vendor?.address && (
                  <div>
                    {po.vendor.address}
                    {po.vendor.town ? `, ${po.vendor.town}` : ""}
                  </div>
                )}
              </div>
              <div className="p-3 border-2 border-[#2C2624] bg-white space-y-1">
                <div className="text-[10px] font-black uppercase">Builder / Buyer Details</div>
                <div>{po.builder?.name || "—"}</div>
                {po.builder?.contact_person && <div>Contact: {po.builder.contact_person}</div>}
                {po.builder?.phone && <div>Phone: {po.builder.phone}</div>}
                {po.builder?.gstin && <div>GSTIN: {po.builder.gstin}</div>}
                {po.builder?.address && <div>{po.builder.address}</div>}
              </div>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-[11px] font-bold">
              <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                <div className="text-[9px] uppercase font-black">Payment Terms</div>
                <div>{po.payment_terms || "—"}</div>
              </div>
              <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                <div className="text-[9px] uppercase font-black">Quoted Delivery Terms</div>
                <div>{po.quoted_delivery_terms || "—"}</div>
              </div>
              <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                <div className="text-[9px] uppercase font-black">Quoted Location / Timeline</div>
                <div>
                  {po.quoted_delivery_location || "—"}
                  {po.quoted_delivery_timeline ? ` • ${po.quoted_delivery_timeline}` : ""}
                </div>
              </div>
            </div>
            {(po.vendor_accepted_at || po.vendor_rejected_at) && (
              <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC] text-xs font-bold">
                {po.vendor_accepted_at && (
                  <div>
                    Vendor accepted on {new Date(po.vendor_accepted_at).toLocaleString("en-IN")}
                    {po.expected_delivery_date ? ` • Expected delivery ${String(po.expected_delivery_date).slice(0, 10)}` : ""}
                  </div>
                )}
                {po.vendor_rejected_at && (
                  <div className="text-[#7D301A]">
                    Vendor rejected on {new Date(po.vendor_rejected_at).toLocaleString("en-IN")}: {po.vendor_rejection_reason || "No reason recorded"}
                  </div>
                )}
              </div>
            )}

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
                      <th className="p-2 text-left">Material / Catalogue Reference</th>
                      <th className="p-2 text-right">Ordered</th>
                      <th className="p-2 text-right">Accepted</th>
                      <th className="p-2 text-right">Rejected / Damaged</th>
                      <th className="p-2 text-right">Remaining</th>
                      <th className="p-2 text-right">Unit / Tax</th>
                      <th className="p-2 text-right">Line Total</th>
                    </tr>
                  </thead>
                  <tbody>
                    {(po.items || []).map((it: any) => (
                      <tr key={it.id} className="border-t border-[#2C2624] font-bold align-top">
                        <td className="p-2">
                          <div>{it.material_name}</div>
                          <div className="text-[10px] font-mono text-[#2C2624]/75">
                            {[
                              it.material_code ? `Code: ${it.material_code}` : null,
                              it.brand ? `Brand: ${it.brand}` : null,
                              it.manufacturer ? `Mfr: ${it.manufacturer}` : null,
                              it.variant ? `Variant: ${it.variant}` : null,
                              it.sku ? `SKU: ${it.sku}` : null,
                            ]
                              .filter(Boolean)
                              .join(" • ") || "Catalogue reference not recorded"}
                          </div>
                          {it.spec_notes && <div className="text-[10px] text-[#2C2624]/75">Spec: {it.spec_notes}</div>}
                        </td>
                        <td className="p-2 text-right font-mono">{it.quantity} {it.unit}</td>
                        <td className="p-2 text-right font-mono text-[#7D301A]">{it.accepted_qty || 0}</td>
                        <td className="p-2 text-right font-mono text-[#7D301A]">{(it.rejected_qty || 0) + (it.damaged_qty || 0)}</td>
                        <td className="p-2 text-right font-mono">{it.remaining_qty ?? it.quantity}</td>
                        <td className="p-2 text-right font-mono text-[10px]">
                          <div>{it.unit_price_inr}</div>
                          <div>{it.tax_rate || "0%"}</div>
                        </td>
                        <td className="p-2 text-right font-mono">{it.total_inr}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Vendor Accept / Reject */}
            {roleMode === "vendor" &&
              ["issued", "acknowledged"].includes(po.status) &&
              !po.vendor_accepted_at &&
              po.status !== "rejected" &&
              po.status !== "cancelled" && (
                <div className="border-2 border-[#2C2624] p-4 bg-[#FEF7EC]/30 space-y-4">
                  <h3 className="text-sm font-black uppercase">Respond to Purchase Order</h3>
                  <form onSubmit={handleVendorAccept} className="space-y-3 border-2 border-[#2C2624] p-3 bg-white">
                    <div className="text-xs font-black uppercase">Accept Order &amp; Confirm Schedule</div>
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
                        <label className="block text-[10px] font-black uppercase mb-1">Dispatch / Delivery Notes</label>
                        <input
                          type="text"
                          value={schedNotes}
                          onChange={(e) => setSchedNotes(e.target.value)}
                          placeholder="e.g. Vehicle / batch / dispatch plan"
                          className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                        />
                      </div>
                    </div>
                    <input
                      type="text"
                      value={acceptNotes}
                      onChange={(e) => setAcceptNotes(e.target.value)}
                      placeholder="Acceptance remarks (optional)"
                      className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                    />
                    <button
                      type="submit"
                      disabled={submitting}
                      className="px-4 py-2 bg-[#B94D24] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                    >
                      ✓ Accept Purchase Order
                    </button>
                  </form>
                  <form onSubmit={handleVendorReject} className="space-y-2 border-2 border-[#2C2624] p-3 bg-[#FFE1C3]/60">
                    <div className="text-xs font-black uppercase">Reject Order</div>
                    <div className="flex flex-col sm:flex-row gap-2">
                      <input
                        type="text"
                        value={rejectReason}
                        onChange={(e) => setRejectReason(e.target.value)}
                        placeholder="Rejection reason (required)"
                        className="flex-1 p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                        required
                      />
                      <button
                        type="submit"
                        disabled={submitting || !rejectReason.trim()}
                        className="px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] disabled:opacity-50"
                      >
                        Reject PO
                      </button>
                    </div>
                  </form>
                </div>
              )}

            {/* Vendor Schedule Update after acceptance */}
            {roleMode === "vendor" && po.vendor_accepted_at && ["issued", "acknowledged"].includes(po.status) && (
              <form onSubmit={handleAcknowledge} className="border-2 border-[#2C2624] p-4 bg-[#FEF7EC]/30 space-y-3">
                <h3 className="text-sm font-black uppercase">Update Delivery Schedule</h3>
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
                  Update Schedule
                </button>
              </form>
            )}

            {/* Delivery Tracking */}
            <div className="border-2 border-[#2C2624] p-4 bg-white space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-black uppercase">Delivery Tracking</h3>
                <span className="text-[10px] font-black uppercase px-2 py-1 border-2 border-[#2C2624] bg-[#FFE1C3]">
                  {(po.delivery_status || "pending").replace(/_/g, " ")}
                </span>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 text-xs font-bold">
                <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                  <div className="text-[9px] uppercase font-black">Tracking Reference</div>
                  <div className="font-mono">{po.delivery_tracking?.tracking_ref || "—"}</div>
                </div>
                <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                  <div className="text-[9px] uppercase font-black">Carrier / Vehicle</div>
                  <div>
                    {po.delivery_tracking?.carrier || "—"}
                    {po.delivery_tracking?.vehicle_notes ? ` • ${po.delivery_tracking.vehicle_notes}` : ""}
                  </div>
                </div>
                <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                  <div className="text-[9px] uppercase font-black">Expected / Dispatched / Delivered</div>
                  <div className="font-mono text-[11px]">
                    {po.delivery_tracking?.expected_delivery_date
                      ? String(po.delivery_tracking.expected_delivery_date).slice(0, 10)
                      : "—"}
                    {po.delivery_tracking?.dispatched_at ? ` • ${new Date(po.delivery_tracking.dispatched_at).toLocaleDateString("en-IN")}` : ""}
                    {po.delivery_tracking?.delivered_at ? ` • ${new Date(po.delivery_tracking.delivered_at).toLocaleDateString("en-IN")}` : ""}
                  </div>
                </div>
              </div>
              {Array.isArray(po.delivery_tracking?.last_delivered_quantities) && po.delivery_tracking.last_delivered_quantities.length > 0 && (
                <div className="text-[11px] font-bold">
                  <span className="uppercase font-black text-[10px]">Last reported delivery quantities:</span>{" "}
                  {po.delivery_tracking.last_delivered_quantities
                    .map((d: any) => `${d.material_name || d.purchase_order_item_id}: ${d.delivered_qty}`)
                    .join(" • ")}
                </div>
              )}
              {Array.isArray(po.delivery_tracking?.history) && po.delivery_tracking.history.length > 0 && (
                <div className="space-y-1 max-h-40 overflow-y-auto">
                  <div className="text-[10px] font-black uppercase">Delivery Status History</div>
                  {po.delivery_tracking.history.map((h: any) => (
                    <div key={h.id} className="text-[11px] font-bold border-l-2 border-[#2C2624] pl-2">
                      <span className="uppercase font-black">{(h.status || "").replace(/_/g, " ")}</span>
                      <span className="font-mono"> • {h.created_at ? new Date(h.created_at).toLocaleString("en-IN") : ""}</span>
                      {h.note ? ` — ${h.note}` : ""}
                      {h.tracking_ref ? ` • Ref: ${h.tracking_ref}` : ""}
                      {h.actor_role ? ` • by ${h.actor_role}` : ""}
                    </div>
                  ))}
                </div>
              )}

              {(roleMode === "builder" || (roleMode === "vendor" && po.vendor_accepted_at)) &&
                ["issued", "acknowledged", "part_delivered"].includes(po.status) && (
                  <form onSubmit={handleDeliveryUpdate} className="border-2 border-[#2C2624] p-3 bg-[#FEF7EC]/40 space-y-3">
                    <h4 className="text-xs font-black uppercase">
                      {roleMode === "vendor" ? "Post Processing / Dispatch / Delivery Update" : "Update Delivery Status"}
                    </h4>
                    <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                      <label className="text-[10px] font-black uppercase">
                        Delivery Status
                        <select
                          value={deliveryStatus}
                          onChange={(e) => setDeliveryStatus(e.target.value)}
                          className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white mt-0.5"
                        >
                          {(roleMode === "vendor"
                            ? ["confirmed", "processing", "ready_for_dispatch", "dispatched", "in_transit", "partially_delivered", "delivery_issue"]
                            : [
                                "confirmed",
                                "processing",
                                "ready_for_dispatch",
                                "dispatched",
                                "in_transit",
                                "partially_delivered",
                                "delivery_issue",
                                "cancelled",
                              ]
                          ).map((s) => (
                            <option key={s} value={s}>
                              {s.replace(/_/g, " ")}
                            </option>
                          ))}
                        </select>
                      </label>
                      <label className="text-[10px] font-black uppercase">
                        Tracking Reference {["dispatched", "in_transit"].includes(deliveryStatus) ? "(required)" : ""}
                        <input
                          type="text"
                          value={deliveryTrackingRef}
                          onChange={(e) => setDeliveryTrackingRef(e.target.value)}
                          className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white mt-0.5"
                        />
                      </label>
                      <label className="text-[10px] font-black uppercase">
                        Expected Delivery Date
                        <input
                          type="date"
                          value={deliveryExpectedDate}
                          onChange={(e) => setDeliveryExpectedDate(e.target.value)}
                          className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white mt-0.5"
                        />
                      </label>
                    </div>
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                      <input
                        type="text"
                        value={deliveryCarrier}
                        onChange={(e) => setDeliveryCarrier(e.target.value)}
                        placeholder="Carrier / transporter name"
                        className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                      />
                      <input
                        type="text"
                        value={deliveryVehicleNotes}
                        onChange={(e) => setDeliveryVehicleNotes(e.target.value)}
                        placeholder="Vehicle / dispatch notes"
                        className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                      />
                    </div>
                    <input
                      type="text"
                      value={deliveryNote}
                      onChange={(e) => setDeliveryNote(e.target.value)}
                      placeholder="Status update note"
                      className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                    />
                    <div className="space-y-1">
                      <div className="text-[10px] font-black uppercase">Delivered Quantities (optional)</div>
                      {(po.items || []).map((it: any) => (
                        <div key={it.id} className="flex items-center gap-2 text-xs font-bold">
                          <span className="flex-1">
                            {it.material_name} <span className="text-[10px] font-mono">(ordered {it.quantity})</span>
                          </span>
                          <input
                            type="number"
                            min="0"
                            step="1"
                            value={deliveryQty[it.id] ?? 0}
                            onChange={(e) =>
                              setDeliveryQty((prev) => ({ ...prev, [it.id]: Math.max(0, Number(e.target.value) || 0) }))
                            }
                            className="w-24 p-1 border border-[#2C2624] font-mono"
                          />
                        </div>
                      ))}
                    </div>
                    <button
                      type="submit"
                      disabled={submitting}
                      className="px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#B94D24] disabled:opacity-50"
                    >
                      Save Delivery Update
                    </button>
                  </form>
                )}
            </div>

            {/* Order Event Timeline */}
            {Array.isArray(po.events) && po.events.length > 0 && (
              <div className="border-2 border-[#2C2624] p-3 bg-[#FEF7EC]/30 space-y-1">
                <h3 className="text-sm font-black uppercase border-b border-[#2C2624] pb-1">Order Timeline</h3>
                {po.events.map((ev: any) => (
                  <div key={ev.id} className="text-[11px] font-bold border-l-2 border-[#2C2624] pl-2">
                    <span className="uppercase font-black">{String(ev.event_type || "").replace(/_/g, " ")}</span>
                    <span className="font-mono"> • {ev.created_at ? new Date(ev.created_at).toLocaleString("en-IN") : ""}</span>
                    {ev.reason ? ` — ${ev.reason}` : ev.notes ? ` — ${ev.notes}` : ""}
                    {ev.actor_role ? ` • by ${ev.actor_role}` : ""}
                  </div>
                ))}
              </div>
            )}

            {/* Builder GRN Receipt Form */}
            {roleMode === "builder" && ["issued", "acknowledged", "part_delivered"].includes(po.status) && (
              <form onSubmit={handleGrnSubmit} className="border-2 border-[#2C2624] p-4 bg-[#FFE1C3]/70 space-y-3">
                <h3 className="text-sm font-black uppercase">Record Goods Receipt Note (GRN / Partial Delivery)</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-[10px] font-black uppercase mb-1">Received Date</label>
                    <input
                      type="date"
                      value={grnReceivedDate}
                      onChange={(e) => setGrnReceivedDate(e.target.value)}
                      className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                    />
                  </div>
                  <input
                    type="text"
                    value={grnChallan}
                    onChange={(e) => setGrnChallan(e.target.value)}
                    placeholder="Delivery Challan No. (optional)"
                    className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white sm:mt-4"
                  />
                  <input
                    type="text"
                    value={grnNotes}
                    onChange={(e) => setGrnNotes(e.target.value)}
                    placeholder="Inspection notes (optional)"
                    className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white sm:mt-4"
                  />
                </div>
                <div className="text-[10px] font-mono font-bold text-[#2C2624]/75">
                  Idempotency key: {grnIdempotencyKey || "generated on submit"}
                </div>
                <div className="space-y-2">
                  {grnLines.map((gl, idx) => (
                    <div key={gl.purchase_order_item_id} className="grid grid-cols-2 sm:grid-cols-6 gap-2 items-center bg-white p-2 border border-[#2C2624] text-xs">
                      <div className="font-black sm:col-span-1 col-span-2">
                        {gl.material_name}
                        <div className="text-[10px] font-mono text-[#2C2624]">Remaining: {gl.remaining}</div>
                      </div>
                      <label className="text-[10px] font-black uppercase">
                        Received
                        <input
                          type="number"
                          min="0"
                          step="1"
                          value={gl.received_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Math.round(Number(e.target.value) || 0));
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
                          step="1"
                          value={gl.accepted_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Math.round(Number(e.target.value) || 0));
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
                          step="1"
                          value={gl.rejected_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Math.round(Number(e.target.value) || 0));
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
                          step="1"
                          value={gl.damaged_qty}
                          onChange={(e) => {
                            const val = Math.max(0, Math.round(Number(e.target.value) || 0));
                            setGrnLines((prev) => prev.map((x, i) => (i === idx ? { ...x, damaged_qty: val } : x)));
                          }}
                          className="w-full p-1 border border-[#2C2624] font-mono mt-0.5"
                        />
                      </label>
                      <label className="text-[10px] font-black uppercase">
                        Remarks
                        <input
                          type="text"
                          value={gl.remarks}
                          onChange={(e) => {
                            const val = e.target.value;
                            setGrnLines((prev) => prev.map((x, i) => (i === idx ? { ...x, remarks: val } : x)));
                          }}
                          placeholder="Condition / shortage note"
                          className="w-full p-1 border border-[#2C2624] font-bold mt-0.5"
                        />
                      </label>
                    </div>
                  ))}
                </div>
                <div className="border-2 border-[#2C2624] bg-white p-3 space-y-2 text-xs font-bold">
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={grnRequestException}
                      onChange={(e) => setGrnRequestException(e.target.checked)}
                    />
                    Request over-receipt exception (quantities above ordered will not apply until approved)
                  </label>
                  {grnRequestException && (
                    <input
                      type="text"
                      value={grnExceptionReason}
                      onChange={(e) => setGrnExceptionReason(e.target.value)}
                      placeholder="Over-receipt exception reason (required)"
                      className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                      required
                    />
                  )}
                </div>
                <button
                  type="submit"
                  disabled={submitting}
                  className="px-4 py-2 bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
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
                  <div key={g.id} className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC] text-xs space-y-2">
                    <div className="flex flex-wrap justify-between gap-2">
                      <div className="font-bold">
                        <span className="font-mono font-black">{g.grn_number}</span>
                        {g.received_date ? ` • Received: ${String(g.received_date).slice(0, 10)}` : ""}
                        {g.delivery_challan_no ? ` • Challan: ${g.delivery_challan_no}` : ""}
                        {g.notes ? ` • ${g.notes}` : ""}
                      </div>
                      <span className="font-mono text-[#2C2624]">{g.received_at ? new Date(g.received_at).toLocaleString("en-IN") : ""}</span>
                    </div>
                    <div className="text-[10px] font-black uppercase">
                      Exception: <span className="font-mono">{g.exception_status || "none"}</span>
                      {g.exception_reason ? ` — ${g.exception_reason}` : ""}
                      {g.exception_review_notes ? ` • Review notes: ${g.exception_review_notes}` : ""}
                    </div>
                    {Array.isArray(g.items) && g.items.length > 0 && (
                      <div className="overflow-x-auto">
                        <table className="w-full text-[11px] border border-[#2C2624]">
                          <thead className="bg-[#2C2624] text-white uppercase text-[9px]">
                            <tr>
                              <th className="p-1 text-left">Item</th>
                              <th className="p-1 text-right">Ordered</th>
                              <th className="p-1 text-right">Received</th>
                              <th className="p-1 text-right">Accepted</th>
                              <th className="p-1 text-right">Rejected</th>
                              <th className="p-1 text-right">Damaged</th>
                              <th className="p-1 text-right">Shortage</th>
                              <th className="p-1 text-right">Excess</th>
                              <th className="p-1 text-left">Remarks</th>
                            </tr>
                          </thead>
                          <tbody>
                            {g.items.map((gi: any) => (
                              <tr key={gi.id || gi.purchase_order_item_id} className="border-t border-[#2C2624] font-bold">
                                <td className="p-1">{gi.material_name || gi.purchase_order_item_id}</td>
                                <td className="p-1 text-right font-mono">{gi.ordered_qty ?? "—"}</td>
                                <td className="p-1 text-right font-mono">{gi.received_qty}</td>
                                <td className="p-1 text-right font-mono text-[#7D301A]">{gi.accepted_qty}</td>
                                <td className="p-1 text-right font-mono">{gi.rejected_qty}</td>
                                <td className="p-1 text-right font-mono">{gi.damaged_qty}</td>
                                <td className="p-1 text-right font-mono">{gi.shortage_qty ?? 0}</td>
                                <td className="p-1 text-right font-mono">{gi.excess_qty ?? 0}</td>
                                <td className="p-1">{gi.remarks || "—"}</td>
                              </tr>
                            ))}
                          </tbody>
                        </table>
                      </div>
                    )}
                    {roleMode === "builder" && g.exception_status === "pending" && (
                      <div className="flex flex-col sm:flex-row gap-2 pt-1">
                        <input
                          type="text"
                          value={grnReviewNotes}
                          onChange={(e) => setGrnReviewNotes(e.target.value)}
                          placeholder="Exception review note (optional)"
                          className="flex-1 p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
                        />
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleGrnExceptionReview(g.id, "approved")}
                          className="px-3 py-2 bg-[#FFE1C3] text-[#2C2624] text-[10px] font-black uppercase border-2 border-[#2C2624]"
                        >
                          Approve Exception
                        </button>
                        <button
                          type="button"
                          disabled={submitting}
                          onClick={() => handleGrnExceptionReview(g.id, "rejected")}
                          className="px-3 py-2 bg-[#2C2624] text-white text-[10px] font-black uppercase border-2 border-[#2C2624]"
                        >
                          Reject Exception
                        </button>
                      </div>
                    )}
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
