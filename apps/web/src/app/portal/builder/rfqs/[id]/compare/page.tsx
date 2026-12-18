"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { API_BASE_URL, fetchApi } from "@/lib/api";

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

  const matrix = (Array.isArray(matrixData?.comparison_matrix) ? matrixData.comparison_matrix : []).map((quote: any) => {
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
    return {
      ...quote,
      line_items_by_requirement_id: { ...(quote.line_items_by_requirement_id || {}), ...byRequirementId },
      is_comparable: typeof quote.is_comparable === "boolean" ? quote.is_comparable : requirementItems.length > 0 && missingItems.length === 0,
      missing_items: Array.isArray(quote.missing_items) && quote.missing_items.length > 0 ? quote.missing_items : missingItems,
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
        closing_time: rfqDetail?.submission_deadline || rfqDetail?.closing_date || null,
      };

  const completeQuotes = matrix
    .filter((quote: any) => quote.is_comparable)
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
  const [authRequired, setAuthRequired] = useState<boolean>(false);
  const [data, setData] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [awardingId, setAwardingId] = useState<string | null>(null);
  const [awardSuccess, setAwardSuccess] = useState<any>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmAward, setConfirmAward] = useState<any>(null);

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
      await loadComparison(storedToken);
    }
    init();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [rfqId]);

  const performAward = async (quote: any) => {
    if (!token) {
      setAuthRequired(true);
      return;
    }
    setConfirmAward(null);
    setActionError(null);
    setAwardingId(quote.quote_id);
    try {
      const awardRes: any = await fetchApi(`/procurement/quotes/${quote.quote_id}/award`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ notes: "Purchase Order issued after builder review of quotation comparison" }),
      });
      setAwardSuccess(awardRes);
      await loadComparison(token);
    } catch (err: any) {
      setActionError(err.message || "Purchase Order could not be issued. Please try again.");
    } finally {
      setAwardingId(null);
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
  const comparableQuotes = matrix.filter((q) => q.is_comparable);
  const lowestTotalPaise =
    comparableQuotes.length > 0 ? Math.min(...comparableQuotes.map((q) => Number(q.total_paise) || 0)) : null;
  const summary = data?.summary || {};
  const summaryCards = [
    { label: "RFQ Reference", value: data?.rfq_number || rfqId },
    { label: "Vendors Invited", value: String(summary.invited_vendors ?? 0) },
    { label: "Quotations Received", value: String(summary.quotes_received ?? data?.quotes_count ?? 0) },
    { label: "Pending Responses", value: String(summary.pending_responses ?? 0) },
    { label: "Quotation Closing Time", value: formatDate(summary.closing_time) },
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
        Comparison availability: {matrix.length === 0
          ? "No quotations have been received yet. Share the invitation links and check back after vendors respond."
          : `${comparableQuotes.length} of ${matrix.length} received quotation(s) are complete and comparable line by line.`}
      </div>

      {awardSuccess && (
        <div className="p-6 bg-[#FFE1C3] border-2 border-[#2C2624] text-[#2C2624] flex flex-wrap items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="text-base font-black">✓ Purchase Order issued</div>
            <div className="text-xs font-bold">
              Purchase Order Number: <span className="font-mono font-black">{awardSuccess.po_number}</span>
            </div>
            <div className="text-xs font-bold">
              Committed Total: <span className="font-black">{awardSuccess.total_inr}</span>
            </div>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => handleDownloadPoPdf(awardSuccess.po_id, awardSuccess.po_number)}
              className="px-4 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
            >
              Download PO PDF
            </button>
            <Link
              href="/purchase-management"
              className="px-4 py-2 bg-white border-2 border-[#2C2624] text-[#2C2624] font-black uppercase text-xs hover:bg-[#FEF7EC]"
            >
              Go to Purchase Management &rarr;
            </Link>
          </div>
        </div>
      )}

      {actionError && (
        <div role="alert" className="p-3 bg-[#B94D24] border-2 border-[#2C2624] text-white text-xs font-black">
          ⚠️ {actionError}
        </div>
      )}

      {/* Lowest Comparable Quote Summary */}
      {data?.recommendation ? (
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
      ) : matrix.length > 0 ? (
        <div className="bg-[#FEF7EC] border-2 border-[#2C2624] p-4 text-xs font-bold text-[#2C2624]">
          No complete like-for-like quotation is available yet. Missing, unpriced or mismatched line items are marked below and are not ranked as the lowest comparable quotation.
        </div>
      ) : null}

      {matrix.length === 0 ? (
        <div className="bg-white border-4 border-[#2C2624] p-8 text-center space-y-3">
          <h2 className="text-lg font-black uppercase text-[#2C2624]">No quotations received yet</h2>
          <p className="text-xs font-bold text-[#2C2624]">
            Invite suppliers to this RFQ and share their secure invitation links. Quotations will appear here automatically once submitted.
          </p>
          <Link
            href="/purchase-management"
            className="inline-block px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
          >
            Back to Purchase Management
          </Link>
        </div>
      ) : (
        <div className="bg-white border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-x-auto">
          <table className="min-w-full divide-y-2 divide-[#2C2624] text-left text-xs">
            <thead className="bg-[#FEF7EC] text-[#2C2624]">
              <tr>
                <th className="px-4 py-3 font-black uppercase text-[10px] sticky left-0 bg-[#FEF7EC] z-10">
                  Comparison Parameter
                </th>
                {matrix.map((q) => (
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
                          Connect and Builds Supplier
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
                    </div>
                    <div className="mt-1 font-mono text-[10px] font-bold text-[#2C2624]/80">{q.quote_number}</div>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-[#2C2624]/40">
              {/* Line-by-line comparison */}
              {requirementItems.map((reqItem, idx) => {
                const lineRates = matrix.map((q) => {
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
                      <td colSpan={matrix.length + 1} className="px-4 py-2 font-black uppercase text-[10px] tracking-wide text-[#2C2624]">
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
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{formatDate(q.submitted_at)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Delivery Timeline</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.delivery_timeline || "Not specified"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Quote Validity</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{formatDate(q.valid_until)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Payment Terms</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.payment_terms || "30 days"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Item Subtotal (before GST)</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">{formatPaise(q.subtotal_paise)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Total GST</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">{formatPaise(q.tax_paise)}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-3 font-bold text-[#2C2624] sticky left-0 bg-white">Delivery Charges</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 font-mono text-[#2C2624]">{formatPaise(q.delivery_paise)}</td>
                ))}
              </tr>
              <tr className="bg-[#FFE1C3]/50">
                <td className="px-4 py-4 font-black text-[#2C2624] sticky left-0 bg-[#FFE1C3]">Total Landed Price (GST incl.)</td>
                {matrix.map((q) => (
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
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-3 text-[#2C2624] font-bold">{q.notes || "None"}</td>
                ))}
              </tr>
              <tr>
                <td className="px-4 py-4 font-black text-[#2C2624] sticky left-0 bg-white">Builder Decision</td>
                {matrix.map((q) => (
                  <td key={q.quote_id} className="px-4 py-4">
                    <button
                      type="button"
                      disabled={awardingId === q.quote_id}
                      onClick={() => {
                        setActionError(null);
                        setConfirmAward(q);
                      }}
                      className="w-full py-2 px-3 bg-[#B94D24] text-white border-2 border-[#2C2624] text-xs font-black uppercase hover:bg-[#7D301A] transition disabled:opacity-50"
                    >
                      {awardingId === q.quote_id ? "Issuing PO..." : "Review & Issue PO"}
                    </button>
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

      {/* Award Confirmation */}
      {confirmAward && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4 bg-[#2C2624]/60">
          <div
            role="dialog"
            aria-modal="true"
            aria-label="Confirm Purchase Order"
            className="w-full max-w-md bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4"
          >
            <h2 className="text-lg font-black uppercase text-[#2C2624]">Confirm Purchase Order</h2>
            <p className="text-xs font-bold text-[#2C2624]">
              You are about to issue a Purchase Order to <strong>{confirmAward.vendor_name}</strong> for{" "}
              <strong>{confirmAward.total_inr}</strong> based on quotation{" "}
              <span className="font-mono">{confirmAward.quote_number}</span>.
            </p>
            <p className="text-xs font-bold text-[#2C2624]">
              This records your supplier selection and creates the Purchase Order. Please confirm that rates, quantities, GST, delivery terms and validity have been reviewed.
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
                {awardingId === confirmAward.quote_id ? "Issuing PO..." : "Confirm & Issue PO"}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
