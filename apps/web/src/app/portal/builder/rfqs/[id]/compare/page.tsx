"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { API_BASE_URL, fetchApi } from "@/lib/api";
import { formatRfqTime, isRfqOpenStatus } from "@/lib/rfq-history";

const formatPaise = (paise: number) =>
  `₹${((Number(paise) || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

const formatDate = (value: any) => {
  if (!value) return "—";
  const s = String(value);
  if (/^\d{4}-\d{2}-\d{2}/.test(s)) return s.slice(0, 10);
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? s : d.toLocaleDateString("en-IN", { day: "2-digit", month: "short", year: "numeric" });
};

const normalizeText = (value: any) => String(value ?? "").trim().toLowerCase();
const statusOf = (q: any) => normalizeText(q?.status);

function buildComparisonFallback(matrixData: any, rfqDetail: any) {
  const rawRequirementItems: any[] = Array.isArray(rfqDetail?.items)
    ? rfqDetail.items
    : Array.isArray(rfqDetail?.line_items)
    ? rfqDetail.line_items
    : [];
  const requirementItems = rawRequirementItems.map((item: any, index: number) => ({
    requirement_line_item_id: item.requirement_line_item_id || item.id || `req-item-${index}`,
    material_name: item.material_name || item.name || `Item ${index + 1}`,
    quantity: Number(item.quantity) || 0,
    unit: item.unit || "",
    spec_notes: item.spec_notes || null,
    duration_text: item.duration_text || null,
    capacity_or_workers: item.capacity_or_workers || null,
  }));

  const EXCLUDED_STATUSES = new Set(["rejected", "cancelled", "withdrawn", "draft"]);
  const isActiveQuote = (q: any) => !EXCLUDED_STATUSES.has(statusOf(q));
  const quoteTs = (q: any) => {
    const t = q?.created_at ? new Date(q.created_at).getTime() : q?.submitted_at ? new Date(q.submitted_at).getTime() : 0;
    return Number.isFinite(t) ? t : 0;
  };
  const latestByVendor: Record<string, any> = {};
  const rawQuotes = Array.isArray(matrixData?.comparison_matrix) ? matrixData.comparison_matrix : [];
  rawQuotes.forEach((quote: any) => {
    if (!isActiveQuote(quote)) return;
    const key = String(quote.vendor_id || quote.vendor_name || "");
    const cur = latestByVendor[key];
    if (!cur || quoteTs(quote) > quoteTs(cur) || (quoteTs(quote) === quoteTs(cur) && String(quote.quote_id) > String(cur.quote_id))) {
      latestByVendor[key] = quote;
    }
  });
  const latestIds = new Set(Object.values(latestByVendor).map((q: any) => String(q.quote_id)));

  const matrix = rawQuotes.map((quote: any) => {
    const quoteItems: any[] = Array.isArray(quote.items) ? quote.items : Object.values(quote.line_items || {});
    const byRequirementId: Record<string, any> = {};
    quoteItems.forEach((line: any) => {
      if (line?.requirement_line_item_id) byRequirementId[line.requirement_line_item_id] = line;
    });
    const missingItems: string[] = [];
    requirementItems.forEach((reqItem) => {
      const line =
        byRequirementId[reqItem.requirement_line_item_id] ||
        quoteItems.find(
          (candidate: any) =>
            normalizeText(candidate.material_name) === normalizeText(reqItem.material_name) &&
            normalizeText(candidate.unit) === normalizeText(reqItem.unit)
        );
      if (!line || !(Number(line.unit_price_paise) > 0)) {
        missingItems.push(`${reqItem.material_name} (not quoted)`);
      } else if (
        (reqItem.unit && normalizeText(line.unit) !== normalizeText(reqItem.unit)) ||
        (reqItem.quantity && Number(line.quantity) !== Number(reqItem.quantity))
      ) {
        missingItems.push(`${reqItem.material_name} (quantity/unit mismatch)`);
      }
    });
    const active = isActiveQuote(quote);
    const latestForVendor = latestByVendor[String(quote.vendor_id || quote.vendor_name || "")];
    const isLatestRevision = typeof quote.is_latest_revision === "boolean" ? quote.is_latest_revision : latestIds.has(String(quote.quote_id));
    const isSuperseded = typeof quote.is_superseded === "boolean" ? quote.is_superseded : active && !isLatestRevision;
    return {
      ...quote,
      status: quote.status || null,
      line_items_by_requirement_id: { ...(quote.line_items_by_requirement_id || {}), ...byRequirementId },
      is_comparable: typeof quote.is_comparable === "boolean" ? quote.is_comparable : requirementItems.length > 0 && missingItems.length === 0,
      missing_items: Array.isArray(quote.missing_items) && quote.missing_items.length > 0 ? quote.missing_items : missingItems,
      is_latest_revision: isLatestRevision,
      is_superseded: isSuperseded,
      superseded_by_quote_id: quote.superseded_by_quote_id || (isSuperseded && latestForVendor ? latestForVendor.quote_id : null),
      superseded_by_quote_number: quote.superseded_by_quote_number || (isSuperseded && latestForVendor ? latestForVendor.quote_number : null),
      can_award: typeof quote.can_award === "boolean" ? quote.can_award : active && isLatestRevision && statusOf(quote) !== "awarded",
    };
  });

  const quotesReceived = matrix.length;
  const invitedVendors = Array.isArray(rfqDetail?.invited_vendors)
    ? rfqDetail.invited_vendors.length
    : typeof rfqDetail?.invited_vendors_count === "number"
    ? rfqDetail.invited_vendors_count
    : matrixData?.summary?.invited_vendors ?? 0;
  const summary = matrixData?.summary && typeof matrixData.summary.invited_vendors === "number"
    ? matrixData.summary
    : {
        invited_vendors: invitedVendors,
        quotes_received: quotesReceived,
        pending_responses: Math.max(0, invitedVendors - quotesReceived),
        closing_time: rfqDetail?.submission_closes_at || rfqDetail?.submission_deadline || rfqDetail?.closing_date || null,
      };

  const completeQuotes = matrix
    .filter((quote: any) => quote.is_comparable && quote.can_award !== false && !quote.is_superseded)
    .sort((a: any, b: any) => (Number(a.total_paise) || 0) - (Number(b.total_paise) || 0));
  const existingRecommendation = matrixData?.recommendation || null;
  const recommendation =
    existingRecommendation && completeQuotes.some((quote: any) => quote.quote_id === existingRecommendation.recommended_quote_id)
      ? existingRecommendation
      : completeQuotes.length > 0
      ? {
          recommended_quote_id: completeQuotes[0].quote_id,
          vendor_name: completeQuotes[0].vendor_name,
          lowest_total_inr: completeQuotes[0].total_inr,
          reason: "Lowest landed commercial price among complete, like-for-like quotations (for builder review only).",
        }
      : null;

  return {
    ...matrixData,
    status: matrixData?.status || rfqDetail?.status,
    requirement_items: Array.isArray(matrixData?.requirement_items) && matrixData.requirement_items.length > 0
      ? matrixData.requirement_items
      : requirementItems,
    comparison_matrix: matrix,
    summary,
    recommendation,
  };
}

export default function CompareQuotesPage() {
  const params = useParams();
  const router = useRouter();
  const rfqId = params.id as string;

  const [token, setToken] = useState<string>("");
  const [role, setRole] = useState<string>("");
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [authRequired, setAuthRequired] = useState<boolean>(false);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [awardingId, setAwardingId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmAward, setConfirmAward] = useState<any>(null);
  const [rejectTarget, setRejectTarget] = useState<any>(null);
  const [rejectingId, setRejectingId] = useState<string | null>(null);
  const [rejectReason, setRejectReason] = useState("");
  const [sortMode, setSortMode] = useState<string>("lowest_total");
  const [filterMode, setFilterMode] = useState<string>("all");

  const loadComparison = async (authToken: string) => {
    setLoading(true);
    setLoadError(null);
    try {
      const matrixData: any = await fetchApi(`/procurement/quotes/compare/${rfqId}`, {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      const matrixRows: any[] = Array.isArray(matrixData?.comparison_matrix) ? matrixData.comparison_matrix : [];
      const needsFallback =
        !matrixData?.summary ||
        !Array.isArray(matrixData?.requirement_items) ||
        matrixData.requirement_items.length === 0 ||
        matrixRows.some((quote: any) => typeof quote.is_comparable !== "boolean");
      if (needsFallback) {
        const rfqDetail = await fetchApi(`/procurement/rfqs/${rfqId}`, {
          headers: { Authorization: `Bearer ${authToken}` },
        }).catch(() => null);
        setData(buildComparisonFallback(matrixData, rfqDetail));
      } else {
        setData(matrixData);
      }
    } catch (err: any) {
      setLoadError(err.message || "Could not load quotation comparison.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    async function init() {
      const storedToken = localStorage.getItem("nb_token") || "";
      const storedUserStr = localStorage.getItem("nb_user");
      const parsed = storedUserStr ? JSON.parse(storedUserStr) : null;
      const isBuilderUser = parsed
        ? ["buyer", "approver", "admin"].includes(parsed.role) || parsed.org_type === "builder"
        : false;

      if (!storedToken || !isBuilderUser) {
        setAuthRequired(true);
        setLoading(false);
        return;
      }

      setToken(storedToken);
      setRole(String(parsed?.role || ""));
      await loadComparison(storedToken);
    }
    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rfqId]);

  const historicalDecision = !isRfqOpenStatus(data?.status) ||
    (Array.isArray(data?.purchase_orders) && data.purchase_orders.length > 0);
  const decisionAction = (quote: any): "issue" | "request" | "approve" | "wait" => {
    if (historicalDecision || role === "viewer") return "wait";
    if (Number(quote.required_approvals || 0) === 0) return "issue";
    const request = quote.approval_request;
    if (request?.approval_status === "ready") return "issue";
    if (request?.approval_status === "pending") {
      return role === "approver" && !request.approved_by_me ? "approve" : "wait";
    }
    if (request) return "wait";
    return ["buyer", "builder"].includes(role) ? "request" : "wait";
  };
  const decisionLabel = (quote: any) => {
    const action = decisionAction(quote);
    if (action === "request") return "Request Approval";
    if (action === "approve") return "Review & Approve";
    if (action === "issue") return "Review & Issue PO";
    if (quote.approval_request?.approval_status === "stale") return "Review latest quotation";
    return quote.approval_request ? "Awaiting approvals" : "Approval request needed";
  };

  const performAward = async (quote: any) => {
    if (historicalDecision) return;
    if (!token) {
      setAuthRequired(true);
      return;
    }
    setConfirmAward(null);
    setActionError(null);
    setActionNotice(null);
    setAwardingId(quote.quote_id);
    try {
      const action = decisionAction(quote);
      if (action === "wait") return;
      const endpoint = action === "request" ? "approval-request" : action === "approve" ? "approval-decisions" : "award";
      await fetchApi(`/procurement/quotes/${quote.quote_id}/${endpoint}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(action === "issue"
          ? { notes: "Purchase Order issued after builder review of quotation comparison" }
          : { reason: "Quotation reviewed against rates, quantities, GST, delivery and validity." }),
      });
      setActionNotice(action === "request" ? "Approval requested. No Purchase Order has been created."
        : action === "approve" ? "Your approval was recorded. The PO may be issued only once every required approval is received."
        : "Purchase Order created successfully.");
      await loadComparison(token);
    } catch (err: any) {
      setActionError(err.message || "Could not complete your decision. Please try again.");
    } finally {
      setAwardingId(null);
    }
  };

  const performReject = async (quote: any) => {
    if (historicalDecision) return;
    if (!token) {
      setAuthRequired(true);
      return;
    }
    setRejectingId(quote.quote_id);
    setActionError(null);
    try {
      await fetchApi(`/procurement/quotes/${encodeURIComponent(quote.quote_id)}/reject`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ reason: rejectReason.trim() || null }),
      });
      setRejectTarget(null);
      setRejectReason("");
      await loadComparison(token);
    } catch (err: any) {
      setActionError(err.message || "Quotation could not be rejected. Please try again.");
    } finally {
      setRejectingId(null);
    }
  };

  const handleDownloadPoPdf = async (poId: string, poNumber: string) => {
    setActionError(null);
    try {
      const res = await fetch(`${API_BASE_URL}/procurement/purchase-orders/${encodeURIComponent(poId)}/pdf`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `${poNumber || "purchase-order"}.pdf`;
      a.click();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setActionError(`Could not download the Purchase Order PDF: ${err.message}`);
    }
  };

  if (loading) return <div className="py-20 text-center text-sm font-bold text-[#2C2624]">Loading quotation comparison...</div>;

  if (authRequired) {
    return (
      <div className="max-w-lg mx-auto px-4 py-16">
        <div className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-4">
          <h1 className="text-xl font-black uppercase text-[#2C2624]">Builder Sign In Required</h1>
          <p className="text-xs font-bold text-[#2C2624]">
            Sign in with your Builder account to compare supplier quotations and issue Purchase Orders for this RFQ.
          </p>
          <Link
            href={`/auth?role=builder&mode=login&next=${encodeURIComponent(`/portal/builder/rfqs/${rfqId}/compare`)}`}
            className="inline-block px-5 py-2.5 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
          >
            Sign In to Compare &amp; Award &rarr;
          </Link>
        </div>
      </div>
    );
  }

  if (loadError) {
    return (
      <div className="max-w-lg mx-auto px-4 py-16">
        <div className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-4">
          <h1 className="text-xl font-black uppercase text-[#2C2624]">Unable to Load Comparison</h1>
          <p className="text-xs font-bold text-[#B94D24]">{loadError}</p>
          <Link
            href="/purchase-management"
            className="inline-block px-4 py-2 bg-[#2C2624] text-white font-black text-xs uppercase border-2 border-[#2C2624]"
          >
            &larr; Back to Purchase Management
          </Link>
        </div>
      </div>
    );
  }

  const matrix: any[] = Array.isArray(data?.comparison_matrix) ? data.comparison_matrix : [];
  const requirementItems: any[] = Array.isArray(data?.requirement_items) ? data.requirement_items : [];
  const comparableQuotes = matrix.filter((q) => q.is_comparable && q.can_award !== false && !q.is_superseded);
  const lowestTotalPaise =
    comparableQuotes.length > 0 ? Math.min(...comparableQuotes.map((q) => Number(q.total_paise) || 0)) : null;
  const displayedMatrix = matrix
    .filter((q) => {
      if (filterMode === "comparable") return Boolean(q.is_comparable);
      if (filterMode === "incomplete") return !q.is_comparable;
      if (filterMode === "current") return !q.is_superseded;
      return true;
    })
    .slice()
    .sort((a, b) => {
      if (sortMode === "vendor") return String(a.vendor_name || "").localeCompare(String(b.vendor_name || ""));
      if (sortMode === "newest") {
        const ta = a.submitted_at ? new Date(a.submitted_at).getTime() : 0;
        const tb = b.submitted_at ? new Date(b.submitted_at).getTime() : 0;
        return (Number.isFinite(tb) ? tb : 0) - (Number.isFinite(ta) ? ta : 0);
      }
      if (sortMode === "subtotal") return (Number(a.subtotal_paise) || 0) - (Number(b.subtotal_paise) || 0);
      return (Number(a.total_paise) || 0) - (Number(b.total_paise) || 0);
    });
  const purchaseOrders: any[] = Array.isArray(data?.purchase_orders) ? data.purchase_orders : [];
  const supersededCount = matrix.filter((q) => q.is_superseded).length;
  const summary = data?.summary || {};
  const summaryCards = [
    { label: "RFQ Reference", value: data?.rfq_number || rfqId },
    { label: "Vendors Invited", value: String(summary.invited_vendors ?? 0) },
    { label: "Quotations Received", value: String(summary.quotes_received ?? data?.quotes_count ?? 0) },
    { label: "Pending Responses", value: String(summary.pending_responses ?? 0) },
    { label: "Quotation Closing Time", value: formatRfqTime(summary.closing_time) },
    { label: "RFQ Status", value: String(data?.status || "—").toUpperCase() },
  ];

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-6">
      <div className="flex flex-wrap justify-between items-start gap-4">
        <div>
          <span className="text-xs font-mono font-bold text-[#2C2624] bg-[#FFE1C3] px-2 py-0.5 border border-[#2C2624]">
            {data?.rfq_number || rfqId}
          </span>
          <h1 className="text-2xl sm:text-3xl font-black text-[#2C2624] mt-1">Compare Quotations</h1>
          <p className="text-sm font-bold text-[#2C2624]/80">
            Compare supplier rates, taxes, delivery and terms side by side. The lowest quotation is highlighted for review only — the builder decides which supplier to award.
          </p>
        </div>
        <button
          type="button"
          onClick={() => router.push(`/portal/builder/rfqs/${encodeURIComponent(rfqId)}`)}
          className="px-4 py-2 border-2 border-[#2C2624] text-xs font-black uppercase hover:bg-[#FEF7EC]"
        >
          ← Back to RFQ
        </button>
      </div>

      {/* RFQ Summary */}
      <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
        {summaryCards.map((card) => (
          <div key={card.label} className="bg-white border-2 border-[#2C2624] p-3 shadow-[2px_2px_0px_#2C2624]">
            <div className="text-[10px] font-black uppercase tracking-wide text-[#2C2624]/70">{card.label}</div>
            <div className="text-sm font-black text-[#2C2624] mt-1 break-words">{card.value}</div>
          </div>
        ))}
      </div>

      <div className="text-xs font-bold text-[#2C2624] bg-[#FEF7EC] border-2 border-[#2C2624] p-3">
        Comparison availability: {purchaseOrders.length > 0
          ? "Award completed. Review the awarded quotation and previous revisions below."
          : historicalDecision
          ? "This RFQ is closed. Recorded quotations and decisions remain available for review."
          : matrix.length === 0
          ? "No quotations have been received yet. Share the invitation links and check back after vendors respond."
          : `${comparableQuotes.length} of ${matrix.length} received quotation(s) are complete and comparable line by line.`}
      </div>

      {purchaseOrders.map((po) => (
        <div key={po.po_id} className="p-6 bg-[#FFE1C3] border-2 border-[#2C2624] text-[#2C2624] flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-base font-black">Purchase Order</div>
            <div className="text-xs font-bold">
              Purchase Order Number: <span className="font-mono font-black">{po.po_number}</span>
            </div>
            <div className="text-xs font-bold">
              PO Status: <span className="font-black uppercase">{String(po.status || "—").replace(/_/g, " ")}</span>
            </div>
            <div className="text-xs font-bold">
              Total: <span className="font-black">{po.total_inr || formatPaise(po.total_paise)}</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => handleDownloadPoPdf(po.po_id, po.po_number)}
              className="px-4 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
            >
              Download PO PDF
            </button>
            <Link
              href={`/portal/builder?open_po=${encodeURIComponent(po.po_id)}`}
              className="px-4 py-2 bg-white border-2 border-[#2C2624] text-[#2C2624] font-black uppercase text-xs hover:bg-[#FEF7EC]"
            >
              View Purchase Order &rarr;
            </Link>
          </div>
        </div>
      ))}

      {actionNotice && (
        <div role="status" className="border-2 border-[#2C2624] bg-green-50 p-3 my-3 text-xs font-bold text-green-900">{actionNotice}</div>
      )}
      {actionError && (
        <div role="alert" className="p-3 bg-[#B94D24] border-2 border-[#2C2624] text-white text-xs font-black">
          ⚠️ {actionError}
        </div>
      )}

      {/* Lowest Comparable Quote Summary */}
      {data?.recommendation && !historicalDecision ? (
        <div className="bg-[#FEF7EC] border-2 border-[#2C2624] p-4 flex flex-wrap justify-between items-center gap-3">
          <div>
            <div className="text-[10px] font-black uppercase tracking-wide text-[#2C2624]/70">
              Lowest Comparable Quotation (for review)
            </div>
            <div className="text-base font-black text-[#2C2624] mt-0.5">
              {data.recommendation.vendor_name} — {data.recommendation.lowest_total_inr}
            </div>
            <p className="text-xs font-bold text-[#2C2624]/80 mt-0.5">{data.recommendation.reason}</p>
          </div>
        </div>
      ) : !historicalDecision && matrix.length > 0 && purchaseOrders.length === 0 ? (
        <div className="bg-[#FEF7EC] border-2 border-[#2C2624] p-4 text-xs font-bold text-[#2C2624]">
          No complete like-for-like quotation is available yet. Missing, unpriced or mismatched line items are marked below and are not ranked as the lowest comparable quotation.
        </div>
      ) : null}

      {matrix.length === 0 ? (
        <div className="bg-white border-4 border-[#2C2624] p-8 text-center space-y-3">
          <h2 className="text-lg font-black uppercase text-[#2C2624]">No quotations received yet</h2>
          <p className="text-xs font-bold text-[#2C2624]">
            {historicalDecision ? "No quotations were recorded for this RFQ." : "Quotations will appear here when vendors submit while invitations are open."}
          </p>
          <Link
            href="/purchase-management"
            className="inline-block px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
          >
            Back to Purchase Management
          </Link>
        </div>
      ) : (
        <>
          <div className="bg-white border-2 border-[#2C2624] p-3 shadow-[2px_2px_0px_#2C2624] flex flex-wrap items-end gap-4">
            <label className="flex flex-col gap-1 text-[10px] font-black uppercase tracking-wide text-[#2C2624]/70">
              Sort quotations
              <select
                aria-label="Sort quotations"
                value={sortMode}
                onChange={(e) => setSortMode(e.target.value)}
                className="text-xs font-bold text-[#2C2624] bg-[#FEF7EC] border-2 border-[#2C2624] px-2 py-1.5"
              >
                <option value="lowest_total">Lowest total landed price</option>
                <option value="subtotal">Lowest item subtotal</option>
                <option value="newest">Newest submission</option>
                <option value="vendor">Vendor name (A–Z)</option>
              </select>
            </label>
            <label className="flex flex-col gap-1 text-[10px] font-black uppercase tracking-wide text-[#2C2624]/70">
              Filter quotations
              <select
                aria-label="Filter quotations"
                value={filterMode}
                onChange={(e) => setFilterMode(e.target.value)}
                className="text-xs font-bold text-[#2C2624] bg-[#FEF7EC] border-2 border-[#2C2624] px-2 py-1.5"
              >
                <option value="all">All quotations ({matrix.length})</option>
                <option value="comparable">Complete &amp; comparable only</option>
                <option value="incomplete">Incomplete / missing items only</option>
                <option value="current">Latest revisions only{supersededCount > 0 ? ` (${supersededCount} superseded hidden)` : ""}</option>
              </select>
            </label>
            <div className="text-[10px] font-bold text-[#2C2624]/70 pb-1">
              Showing {displayedMatrix.length} of {matrix.length} quotation(s). Sorting and filtering are view-only and never change stored quotations.
            </div>
          </div>
          {displayedMatrix.length === 0 ? (
            <div className="bg-white border-2 border-[#2C2624] p-6 text-center space-y-2">
              <div className="text-sm font-black uppercase text-[#2C2624]">No quotations match this filter</div>
              <button
                type="button"
                onClick={() => setFilterMode("all")}
                className="px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
              >
                Show all quotations
              </button>
            </div>
          ) : (
        <div className="bg-white border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-x-auto">
          <table className="min-w-full divide-y-2 divide-[#2C2624] text-left text-xs">
            <thead className="bg-[#FEF7EC] text-[#2C2624]">
              <tr>
                <th className="px-4 py-3 font-black uppercase text-[10px] sticky left-0 bg-[#FEF7EC] z-10">
                  Comparison Parameter
                </th>
                {displayedMatrix.map((q) => (
                  <th key={q.quote_id} className="px-4 py-3 min-w-[230px] align-top">
                    <div className="text-sm font-black text-[#2C2624]">{q.vendor_name}</div>
                    <div className="text-[11px] font-bold text-[#2C2624]/80 mt-0.5">
                      {[q.vendor_town, q.contact_person].filter(Boolean).join(" • ") || "Location not provided"}
                    </div>
                    <div className="mt-1 space-y-1">
                      {q.vendor_source === "external" ? (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#FFE1C3] text-[#2C2624] px-1.5 py-0.5 border border-[#2C2624]">
                          External / Connected Supplier
                        </span>
                      ) : (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#2C2624] text-white px-1.5 py-0.5">
                          Connect and Build Supplier
                        </span>
                      )}
                      {q.vendor_source !== "external" && (
                        <div className="text-[10px] font-bold text-[#2C2624]/80">
                          {q.is_verified ? "Verified supplier" : "Directory listed (verification pending)"}
                        </div>
                      )}
                      {q.contact_phone && (
                        <div className="text-[10px] font-bold text-[#2C2624] normal-case">Phone: {q.contact_phone}</div>
                      )}
                      {q.external_vendor_ref && (
                        <div className="text-[10px] font-bold text-[#2C2624]/80">External ref: {q.external_vendor_ref}</div>
                      )}
                      {!q.is_comparable && (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#B94D24] text-white px-1.5 py-0.5">
                          Incomplete comparison
                        </span>
                      )}
                      {statusOf(q) === "awarded" && (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#2C2624] text-white px-1.5 py-0.5">
                          Awarded
                        </span>
                      )}
                      {statusOf(q) === "rejected" && (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#B94D24] text-white px-1.5 py-0.5">
                          Rejected
                        </span>
                      )}
                      {statusOf(q) === "cancelled" && (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#2C2624] text-white px-1.5 py-0.5">
                          Cancelled
                        </span>
                      )}
                      {(q.is_expired || q.effective_status === "expired") && (
                        <span className="inline-block text-[9px] font-black uppercase bg-[#FFE1C3] text-[#2C2624] px-1.5 py-0.5 border border-[#2C2624]">
                          Expired
                        </span>
                      )}
                      <span className="inline-block text-[9px] font-black uppercase bg-white text-[#2C2624] px-1.5 py-0.5 border border-[#2C2624]">
                        Revision {q.revision_number || 1}
                      </span>
                      {q.is_superseded && (
                        <span
                          className="inline-block text-[9px] font-black uppercase bg-[#FFE1C3] text-[#2C2624] px-1.5 py-0.5 border border-[#2C2624]"
                          title="An earlier submission from this supplier has been replaced by a newer revision"
                        >
                          Superseded revision
                          {q.superseded_by_quote_number ? ` → ${q.superseded_by_quote_number}` : ""}
                        </span>
                      )}
                    </div>
                    <div className="mt-1 font-mono text-[10px] font-bold text-[#2C2624]/80">{q.quote_number}</div>
                    {q.rejection_reason && (
                      <div className="mt-1 text-[10px] font-bold text-[#7D301A]">Rejection reason: {q.rejection_reason}</div>
                    )}
                    {Array.isArray(data?.revisions_by_vendor?.[q.vendor_id]) &&
                      data.revisions_by_vendor[q.vendor_id].length > 0 && (
                        <div className="mt-2 border-t border-[#2C2624]/40 pt-1 space-y-0.5">
                          <div className="text-[9px] font-black uppercase text-[#2C2624]/70">Revision History</div>
                          {data.revisions_by_vendor[q.vendor_id].map((rev: any) => (
                            <div
                              key={rev.quote_id}
                              className={`text-[9px] font-bold ${
                                String(rev.quote_id) === String(q.quote_id) ? "text-[#B94D24]" : "text-[#2C2624]/80"
                              }`}
                            >
                              Rev {rev.revision_number} • {rev.quote_number || rev.quote_id} • {rev.total_inr} •{" "}
                              {String(rev.status || "—").toUpperCase()}
                              {rev.rejection_reason ? ` — ${rev.rejection_reason}` : ""}
                            </div>
                          ))}
                        </div>
                      )}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#2C2624]/40">
              {/* Line-by-line comparison */}
              {requirementItems.map((reqItem, idx) => {
                const lineRates = displayedMatrix.map((q) => {
                  const line =
                    q.line_items_by_requirement_id?.[reqItem.requirement_line_item_id] ||
                    q.line_items?.[reqItem.material_name] ||
                    null;
                  return { q, line };
                });
                const pricedRates = lineRates
                  .map((x) => (x.line && Number(x.line.unit_price_paise) > 0 ? Number(x.line.unit_price_paise) : null))
                  .filter((x): x is number => x !== null);
                const lowestLineRate = pricedRates.length > 0 ? Math.min(...pricedRates) : null;

                return (
                  <React.Fragment key={reqItem.requirement_line_item_id || idx}>
                    <tr className="bg-[#FEF7EC]">
                      <td colSpan={displayedMatrix.length + 1} className="px-4 py-2 font-black uppercase text-[10px] tracking-wide text-[#2C2624]">
                        Item #{idx + 1}: {reqItem.material_name}
                        {(reqItem.spec_notes || reqItem.duration_text || reqItem.capacity_or_workers)
                          ? ` — ${[reqItem.spec_notes, reqItem.duration_text, reqItem.capacity_or_workers].filter(Boolean).join(" • ")}`
                          : ""}
                        {` • Requested: ${reqItem.quantity} ${reqItem.unit}`}
                      </td>
                    </tr>
                    <tr>
                      <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">
                        Unit Rate (GST exclusive)
                      </td>
                      {lineRates.map(({ q, line }) =>
                        line && Number(line.unit_price_paise) > 0 ? (
                          <td
                            key={q.quote_id}
                            className={`px-4 py-3 font-mono font-bold ${
                              lowestLineRate !== null && Number(line.unit_price_paise) === lowestLineRate
                                ? "bg-[#FFE1C3] text-[#2C2624]"
                                : "text-[#2C2624]"
                            }`}
                          >
                            {formatPaise(line.unit_price_paise)} / {line.unit}
                            {lowestLineRate !== null && Number(line.unit_price_paise) === lowestLineRate && (
                              <span className="block text-[9px] font-black uppercase text-[#2C2624]/80">Lowest rate</span>
                            )}
                          </td>
                        ) : (
                          <td key={q.quote_id} className="px-4 py-3 bg-[#FEF7EC] text-[#B94D24] font-black">
                            Not quoted
                          </td>
                        )
                      )}
                    </tr>
                    <tr>
                      <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">
                        GST % &amp; Amount
                      </td>
                      {lineRates.map(({ q, line }) => (
                        <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">
                          {line ? `${line.tax_rate_percent}% (${formatPaise(line.tax_paise)})` : "—"}
                        </td>
                      ))}
                    </tr>
                    <tr>
                      <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">
                        Brand / Line Total (incl. GST)
                      </td>
                      {lineRates.map(({ q, line }) => (
                        <td key={q.quote_id} className="px-4 py-3 text-[#2C2624]">
                          {line ? (
                            <>
                              <div className="font-mono font-bold">{formatPaise(line.total_paise)}</div>
                              <div className="text-[10px] font-bold text-[#2C2624]/70">{line.brand || "Brand not specified"}</div>
                            </>
                          ) : (
                            <span className="text-[#B94D24] font-black">Not quoted</span>
                          )}
                        </td>
                      ))}
                    </tr>
                  </React.Fragment>
                );
              })}

              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Submitted On</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{formatDate(q.submitted_at)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Delivery Timeline</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.delivery_timeline || "Not specified"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Quote Validity</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{formatDate(q.valid_until)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Payment Terms</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.payment_terms || "30 days"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Item Subtotal (before GST)</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">{formatPaise(q.subtotal_paise)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Total GST</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">{formatPaise(q.tax_paise)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Delivery Charges</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">{formatPaise(q.delivery_paise)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Other Charges</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">
                    {formatPaise(q.other_charges_paise || 0)}
                  </td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Delivery Location</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.delivery_location || "Not specified"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Availability / delivery terms</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.delivery_terms || "Not specified"}</td>
                ))}
              </tr>
              <tr className="bg-[#FFE1C3]/50">
                <td className="px-4 py-4 font-black text-[#2C2624] sticky left-0 bg-[#FFE1C3]">Total Landed Price (GST incl.)</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-4">
                    <div
                      className={`font-mono text-base font-black ${
                        q.is_comparable && lowestTotalPaise !== null && Number(q.total_paise) === lowestTotalPaise
                          ? "text-[#2C2624]"
                          : "text-[#2C2624]"
                      }`}
                    >
                      {q.total_inr}
                    </div>
                    {q.is_comparable && lowestTotalPaise !== null && Number(q.total_paise) === lowestTotalPaise && (
                      <span className="inline-block mt-1 text-[9px] font-black uppercase bg-[#2C2624] text-white px-1.5 py-0.5">
                        Lowest comparable total
                      </span>
                    )}
                    {!q.is_comparable && (
                      <div className="mt-1 text-[10px] font-bold text-[#B94D24]">
                        Missing/unpriced: {(q.missing_items || []).join(", ") || "line item mismatch"}
                      </div>
                    )}
                  </td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Additional Terms / Notes</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.notes || "None"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-4 font-black text-[#2C2624] sticky left-0 bg-white">Builder Decision</td>
                {displayedMatrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-4">
                    {historicalDecision ? <p className="text-xs font-bold">Historical record · {statusOf(q)}</p> : <button
                      type="button"
                      disabled={
                        awardingId === q.quote_id ||
                        decisionAction(q) === "wait" ||
                        q.can_award === false ||
                        q.is_superseded ||
                        q.is_expired ||
                        statusOf(q) === "awarded" ||
                        statusOf(q) === "rejected" ||
                        statusOf(q) === "cancelled"
                      }
                      onClick={() => {
                        setActionError(null);
                        setConfirmAward(q);
                      }}
                      className="w-full py-2 px-3 bg-[#B94D24] text-white border-2 border-[#2C2624] text-xs font-black uppercase hover:bg-[#7D301A] transition disabled:opacity-50"
                    >
                      {awardingId === q.quote_id
                        ? "Saving..."
                        : statusOf(q) === "awarded"
                        ? "Already awarded"
                        : statusOf(q) === "rejected"
                        ? "Rejected"
                        : statusOf(q) === "cancelled"
                        ? "Cancelled"
                        : q.is_superseded
                        ? "Superseded revision"
                        : q.is_expired
                        ? "Expired quotation"
                        : q.can_award === false
                        ? "Not awardable"
                        : decisionLabel(q)}
                    </button>}
                    {!historicalDecision && Number(q.required_approvals || 0) > 0 && (
                      <div className="mt-2 text-[10px] font-bold">
                        {q.approval_request
                          ? `${q.approval_request.approvals_recorded}/${q.required_approvals} approvals · ${q.approval_request.approval_status}`
                          : `Requires ${q.required_approvals} authorized approver(s)`}
                        <Link href="/portal/builder/approvals" className="block underline mt-1">View approval queue →</Link>
                      </div>
                    )}
                    {!historicalDecision && !q.is_superseded &&
                      !q.is_expired &&
                      statusOf(q) !== "awarded" &&
                      statusOf(q) !== "rejected" &&
                      statusOf(q) !== "cancelled" && (
                        <button
                          type="button"
                          disabled={rejectingId === q.quote_id}
                          onClick={() => {
                            setActionError(null);
                            setRejectReason("");
                            setRejectTarget(q);
                          }}
                          className="w-full mt-1 py-1.5 px-3 bg-white text-[#2C2624] border-2 border-[#2C2624] text-[10px] font-black uppercase hover:bg-[#FEF7EC] disabled:opacity-50"
                        >
                          {rejectingId === q.quote_id ? "Rejecting..." : "Reject Quotation"}
                        </button>
                      )}
                    {q.awarded_at && (
                      <p className="text-[10px] font-bold text-[#2C2624]/70 mt-1">
                        Awarded {formatDate(q.awarded_at)}
                      </p>
                    )}
                    {q.rejected_at && (
                      <p className="text-[10px] font-bold text-[#7D301A] mt-1">
                        Rejected {formatDate(q.rejected_at)}
                        {q.rejection_reason ? ` — ${q.rejection_reason}` : ""}
                      </p>
                    )}
                    {q.is_superseded && (
                      <p className="text-[10px] font-bold text-[#2C2624]/70 mt-1">
                        This older revision is kept for history only. Award the latest revision from this supplier
                        {q.superseded_by_quote_number ? ` (${q.superseded_by_quote_number})` : ""} instead.
                      </p>
                    )}
                    {!q.is_comparable && (
                      <p className="text-[10px] font-bold text-[#2C2624]/70 mt-1">
                        This quotation has missing or mismatched line items. Verify with the supplier before issuing a PO.
                      </p>
                    )}
                  </td>
                ))}
              </tr>
            </tbody>
          </table>
        </div>
          )}
        </>
      )}

      {/* Award Confirmation */}
      {confirmAward && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-[#2C2624]/60">
          <div
            role="dialog"
            aria-modal="true"
            aria-label={decisionLabel(confirmAward)}
            className="w-full max-w-md bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4"
          >
            <h2 className="text-lg font-black uppercase text-[#2C2624]">{decisionLabel(confirmAward)}</h2>
            <p className="text-xs font-bold text-[#2C2624]">
              You are about to {decisionAction(confirmAward) === "request" ? "request approval for" : decisionAction(confirmAward) === "approve" ? "approve" : "issue a Purchase Order to"} <strong>{confirmAward.vendor_name}</strong> for{" "}
              <strong>{confirmAward.total_inr}</strong> based on quotation{" "}
              <span className="font-mono">{confirmAward.quote_number}</span>.
            </p>
            <p className="text-xs font-bold text-[#2C2624]">
              {decisionAction(confirmAward) === "issue"
                ? "This records your supplier selection and creates the Purchase Order."
                : "This records the decision for this exact quotation revision, without creating a Purchase Order."}
              {" "}Please confirm that rates, quantities, GST, delivery terms and validity have been reviewed.
            </p>
            <div className="flex flex-wrap gap-3 justify-end">
              <button
                type="button"
                onClick={() => setConfirmAward(null)}
                className="px-4 py-2 bg-white border-2 border-[#2C2624] text-xs font-black uppercase text-[#2C2624] hover:bg-[#FEF7EC]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={awardingId === confirmAward.quote_id}
                onClick={() => performAward(confirmAward)}
                className="px-4 py-2 bg-[#B94D24] border-2 border-[#2C2624] text-xs font-black uppercase text-white hover:bg-[#7D301A] disabled:opacity-50"
              >
                {awardingId === confirmAward.quote_id ? "Saving..." : decisionAction(confirmAward) === "issue" ? "Confirm & Issue PO" : decisionAction(confirmAward) === "approve" ? "Confirm Approval" : "Confirm Request"}
              </button>
            </div>
          </div>
        </div>
      )}

      {rejectTarget && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-[#2C2624]/60">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Reject Quotation"
            className="w-full max-w-md bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4"
          >
            <h2 className="text-lg font-black uppercase text-[#2C2624]">Reject Quotation</h2>
            <p className="text-xs font-bold text-[#2C2624]">
              Reject <strong>{rejectTarget.vendor_name}</strong>&apos;s quotation{" "}
              <span className="font-mono">{rejectTarget.quote_number}</span> ({rejectTarget.total_inr})? The quotation and
              its revision history remain preserved for audit.
            </p>
            <textarea
              rows={3}
              value={rejectReason}
              onChange={(e) => setRejectReason(e.target.value)}
              placeholder="Rejection reason (optional, recorded in history)"
              className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold"
            />
            <div className="flex flex-wrap gap-3 justify-end">
              <button
                type="button"
                onClick={() => setRejectTarget(null)}
                className="px-4 py-2 bg-white border-2 border-[#2C2624] text-xs font-black uppercase text-[#2C2624] hover:bg-[#FEF7EC]"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={rejectingId === rejectTarget.quote_id}
                onClick={() => performReject(rejectTarget)}
                className="px-4 py-2 bg-[#B94D24] border-2 border-[#2C2624] text-xs font-black uppercase text-white hover:bg-[#7D301A] disabled:opacity-50"
              >
                {rejectingId === rejectTarget.quote_id ? "Rejecting..." : "Confirm Rejection"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
