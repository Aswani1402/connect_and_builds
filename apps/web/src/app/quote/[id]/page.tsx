"use client";

import React, { useContext, useEffect, useRef, useState } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { fetchApi } from "@/lib/api";
import { ShortRfqQuoteContext } from "@/components/procurement/ShortRfqQuoteContext";

interface LineQuoteInput {
  rfq_line_item_id: string;
  requirement_line_item_id: string;
  material_name: string;
  brand: string;
  subcategory_name: string;
  quantity: number;
  unit: string;
  requirement_kind?: string;
  duration_text?: string | null;
  capacity_or_workers?: string | null;
  spec_notes?: string | null;
  unit_price_inr: string;
  tax_rate_bps: number;
  remarks: string;
  prefill_source_quote?: string | null;
}

function paise(input: string) {
  if (!input) return 0;
  if (!/^\d+(?:\.\d{0,2})?$/.test(input)) return NaN;
  const [rupees, fraction = ""] = input.split(".");
  const amount = Number(rupees + fraction.padEnd(2, "0"));
  return Number.isSafeInteger(amount) ? amount : NaN;
}

function gst(base: number, bps: number) {
  return Number.isSafeInteger(base) ? Number(BigInt(base) * BigInt(bps) / BigInt(10000)) : NaN;
}

export default function PublicVendorQuoteFormPage() {
  const params = useParams();
  const compactShare = useContext(ShortRfqQuoteContext);
  const formId = compactShare?.rfqId || (params.id as string);

  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [formInfo, setFormInfo] = useState<any>(null);
  const [inviteToken, setInviteToken] = useState<string>("");
  const [shareToken,setShareToken] = useState("");
  const [shareInvite,setShareInvite] = useState("");
  const [claimBusy,setClaimBusy] = useState(false);
  const [claimError,setClaimError] = useState("");
  const [resumingGuest, setResumingGuest] = useState(false);
  async function startSharedQuotation() {
    setClaimBusy(true); setClaimError("");
    try {
      const storeKey = "cb-rfq-guest-" + formId;
      let key = localStorage.getItem(storeKey) || "";
      if (!/^[a-f0-9]{64}$/.test(key)) {
        key = Array.from(crypto.getRandomValues(new Uint8Array(32)),b=>b.toString(16).padStart(2,"0")).join("");
        localStorage.setItem(storeKey,key);
      }
      const res:any = await fetchApi(`/procurement/public-form/${encodeURIComponent(formId)}/claim-share`,{
        method:"POST",body:JSON.stringify({share_token:shareToken,claim_key:key})
      });
      if (!res.invite_token) throw new Error("Could not start your private quotation.");
      setLoading(true);
      setShareInvite(res.invite_token);
    } catch(e:any) { setClaimError(e.message || "Could not start quotation. Try again."); }
    finally { setClaimBusy(false); }
  }
  const [invitedVendor, setInvitedVendor] = useState<any>(null);
  const [businessName, setBusinessName] = useState<string>("");
  const [contactPersonName, setContactPersonName] = useState<string>("");
  const [phone, setPhone] = useState<string>("");
  const [canSubmit, setCanSubmit] = useState<boolean>(false);
  const [submissionMode, setSubmissionMode] = useState<"signed_link" | "authenticated_vendor" | "eligible_vendor" | "read_only">("read_only");

  // Rate inputs
  const [lineItems, setLineItems] = useState<LineQuoteInput[]>([]);
  const [deliveryINR, setDeliveryINR] = useState("0");
  const [other, setOther] = useState("0");
  const [availability, setAvailability] = useState("");
  const [deliveryTimeline, setDeliveryTimeline] = useState<string>("Within 48 hours");
  const [paymentTerms, setPaymentTerms] = useState<string>("Immediate on delivery");
  const [validUntil, setValidUntil] = useState<string>("");
  const [notes, setNotes] = useState<string>("");

  const [submitting, setSubmitting] = useState(false);
  const submissionLock = useRef(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [reviewStep, setReviewStep] = useState(false);
  const [submittedQuote, setSubmittedQuote] = useState<any>(null);

  useEffect(() => {
    let cancelled = false;
    async function loadForm() {
      setLoading(true);
      setError(null);
      setSubmittedQuote(null);
      setReviewStep(false);
      setInviteToken("");
      setClaimError("");
      setResumingGuest(false);
      try {
        const searchParams =
          typeof window !== "undefined" ? new URLSearchParams(window.location.search) : null;
        const shared = compactShare?.code || searchParams?.get("s") || "";
        setShareToken(shared);
        let t = shared ? shareInvite : (searchParams?.get("t") || "");
        if (shared && !t) {
          // A returning guest must use the original private session, not create
          // another supplier or expose another supplier's quotation.
          const key = localStorage.getItem("cb-rfq-guest-" + formId) || "";
          if (!/^[a-f0-9]{64}$/.test(key)) return;
          setResumingGuest(true);
          try {
            const res: any = await fetchApi(`/procurement/public-form/${encodeURIComponent(formId)}/claim-share`, {
              method: "POST",
              body: JSON.stringify({ share_token: shared, claim_key: key }),
            });
            if (!res.invite_token) throw new Error("Could not reopen your private quotation.");
            t = res.invite_token;
          } catch (err: any) {
            if (!cancelled) setClaimError(err.message || "Could not reopen your private quotation.");
            return;
          }
        }
        if (cancelled) return;
        setInviteToken(t);

        const authToken =
          !shared && typeof window !== "undefined" ? localStorage.getItem("nb_token") || "" : "";
        const headers: Record<string, string> = authToken
          ? { Authorization: `Bearer ${authToken}` }
          : {};

        const endpoint = t
          ? `/procurement/public-form/${encodeURIComponent(formId)}?t=${encodeURIComponent(t)}`
          : `/procurement/public-form/${encodeURIComponent(formId)}`;
        const res: any = await fetchApi(endpoint, { headers });
        if (cancelled) return;
        setFormInfo(res);
        setCanSubmit(Boolean(res.can_submit));
        setSubmissionMode(res.submission_mode || "read_only");

        // The API returns history only for this verified invitation/vendor.
        // An existing submission is a receipt, not a new editable form.
        const latest = Array.isArray(res.revisions) ? res.revisions[0] : null;
        if (res.can_submit && res.submission_mode === "signed_link" && latest?.quote_number) {
          setSubmittedQuote({
            quote_number: latest.quote_number,
            total_inr: formatInr(Number(latest.total_paise)),
            revision_number: latest.revision_number,
            submission_outcome: "recorded",
          });
        }

        // Pre-populate line items with vendor's saved/previous rates if invited
        const items: LineQuoteInput[] = (res.line_items || []).map((it: any) => ({
          rfq_line_item_id: it.rfq_line_item_id,
          requirement_line_item_id: it.requirement_line_item_id,
          material_name: it.material_name,
          brand: it.prefill_brand || "",
          subcategory_name: it.subcategory_name || "General",
          requirement_kind: it.requirement_kind || "material",
          duration_text: it.duration_text || null,
          capacity_or_workers: it.capacity_or_workers || null,
          quantity: Number(it.quantity) || 1,
          unit: it.unit || "Unit",
          spec_notes: [it.selected_product_label, it.selected_variant_label, it.spec_notes].filter(Boolean).join(" · "),
          unit_price_inr: it.prefill_unit_price_inr ? String(it.prefill_unit_price_inr) : "",
          tax_rate_bps: it.prefill_tax_rate_bps != null ? Number(it.prefill_tax_rate_bps) : 1800,
          remarks: it.prefill_remarks || "",
          prefill_source_quote: it.prefill_source_quote || null,
        }));
        setLineItems(items);

        if (res.last_payment_terms) {
          setPaymentTerms(res.last_payment_terms);
        }
        if (typeof res.last_delivery_inr === "number" && res.last_delivery_inr > 0) {
          setDeliveryINR(String(res.last_delivery_inr));
        }

        // Default validity +15 days
        const d = new Date();
        d.setDate(d.getDate() + 15);
        setValidUntil(res.last_valid_until?.slice(0,10) || d.toISOString().split("T")[0]);
        setOther(String((res.last_other_charges || 0) / 100));
        setAvailability(res.last_delivery_terms || "");
        setNotes(res.last_notes || "");
        if (res.last_delivery_timeline) setDeliveryTimeline(res.last_delivery_timeline);

        if (res.invited_vendor && res.invited_vendor.id) {
          setInvitedVendor(res.invited_vendor);
          if (res.invited_vendor.vendor_source === "external") {
            setBusinessName(res.invited_vendor.name || "");
            const cp = String(res.invited_vendor.contact_person || "").trim();
            setContactPersonName(cp && cp !== String(res.invited_vendor.name || "").trim() ? cp : "");
            const ph = String(res.invited_vendor.phone || "").trim();
            setPhone(ph && ph.replace(/\D/g, "") !== "0000000000" ? ph : "");
          }
        } else {
          setInvitedVendor(null);
        }
      } catch (err: any) {
        if (!cancelled) setError(err.message || "Could not load vendor quotation form.");
      } finally {
        if (!cancelled) setLoading(false);
      }
    }
    loadForm();
    return () => { cancelled = true; };
  }, [formId, shareInvite, compactShare?.code]);

  const subtotalPaise = lineItems.reduce(
    (sum, it) => sum + paise(it.unit_price_inr) * it.quantity,
    0
  );
  const taxPaise = lineItems.reduce((sum, it) => {
    const lineSub = paise(it.unit_price_inr) * it.quantity;
    return sum + gst(lineSub, it.tax_rate_bps);
  }, 0);
  const deliveryPaise = paise(deliveryINR);
  const grandTotalPaise = subtotalPaise + taxPaise + deliveryPaise + paise(other);

  const formatInr = (paise: number) =>
    `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;

  const todayInputValue = () => {
    const d = new Date();
    const local = new Date(d.getTime() - d.getTimezoneOffset() * 60000);
    return local.toISOString().slice(0, 10);
  };

  const clearFieldError = (key: string) => {
    setFieldErrors((prev) => {
      if (!prev[key]) return prev;
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const validateQuoteForm = (): Record<string, string> => {
    const errs: Record<string, string> = {};
    const isExternalSupplier = invitedVendor?.vendor_source === "external";

    if (!canSubmit || !invitedVendor?.id) {
      setSubmitError("A valid supplier-specific signed link or vendor sign-in is required to submit a quotation.");
      return errs;
    }

    if (isExternalSupplier) {
      if (!businessName.trim()) errs.businessName = "Business or shop name is required.";
      if (!contactPersonName.trim()) errs.contactPersonName = "Contact person name is required.";
      const cleanedPhone = phone.trim();
      const digits = cleanedPhone.replace(/\D/g, "");
      if (!cleanedPhone) {
        errs.phone = "Phone number is required.";
      } else if (!/^\+?[0-9][0-9\s\-]{5,18}$/.test(cleanedPhone) || digits.length < 7 || digits.length > 15) {
        errs.phone = "Enter a valid phone number with 7 to 15 digits.";
      }
    }

    lineItems.forEach((it, idx) => {
      const rate = paise(it.unit_price_inr);
      if (!Number.isFinite(rate) || rate <= 0) {
        errs[`item_${idx}_rate`] = `Enter a unit rate greater than ₹0 for ${it.material_name}.`;
      }
    });

    if (!deliveryTimeline.trim()) {
      errs.deliveryTimeline = "Delivery timeline or lead time is required.";
    }
    if (!Number.isSafeInteger(grandTotalPaise)) {
      errs.deliveryINR = "Check all amounts. Use non-negative values with at most two decimal places.";
    }
    if (validUntil && validUntil < todayInputValue()) {
      errs.validUntil = "Quote validity date cannot be in the past.";
    }

    return errs;
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (submissionLock.current) return;
    setSubmitError(null);

    if (!canSubmit || !invitedVendor?.id) {
      setSubmitError("A valid supplier-specific signed link or vendor sign-in is required to submit a quotation.");
      return;
    }

    const errs = validateQuoteForm();
    if (Object.keys(errs).length > 0) {
      setFieldErrors(errs);
      setReviewStep(false);
      setSubmitError("Please fix the highlighted fields before reviewing your quotation.");
      return;
    }
    setFieldErrors({});

    if (!reviewStep) {
      setReviewStep(true);
      return;
    }

    const isExternalSupplier = invitedVendor.vendor_source === "external";

    submissionLock.current = true;
    setSubmitting(true);
    try {
      const payload: any = {
        rfq_id: formInfo.rfq_id,
        valid_until: validUntil || null,
        payment_terms: paymentTerms.trim() || "30 days net",
        delivery_timeline: deliveryTimeline.trim() || null,
        delivery_paise: deliveryPaise,
        notes: notes.trim() || null,
        delivery_terms: availability.trim() || null,
        other_charges_paise: paise(other),
        items: lineItems.map((it) => ({
          requirement_line_item_id: it.requirement_line_item_id,
          material_name: it.material_name,
          brand: it.brand.trim() || null,
          remarks: it.remarks.trim() || null,
          quantity: it.quantity,
          unit: it.unit,
          unit_price_paise: paise(it.unit_price_inr),
          tax_rate_bps: it.tax_rate_bps,
          tax_source: "vendor_declared",
          tax_notes: `GST ${it.tax_rate_bps / 100}%`,
        })),
      };

      if (inviteToken) {
        payload.invite_token = inviteToken;
        payload.vendor_id = invitedVendor.id;
      }
      if (isExternalSupplier) {
        payload.business_name = businessName.trim();
        payload.contact_person = contactPersonName.trim();
        payload.phone = phone.trim();
      }

      const authToken =
        !shareToken && typeof window !== "undefined" ? localStorage.getItem("nb_token") || "" : "";
      const headers: Record<string, string> = authToken
        ? { Authorization: `Bearer ${authToken}` }
        : {};

      const res: any = await fetchApi("/procurement/quotes", {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      setSubmittedQuote(res);
    } catch (err: any) {
      setSubmitError(err.message || "Failed to submit quotation.");
    } finally {
      submissionLock.current = false;
      setSubmitting(false);
    }
  };

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-20 text-center font-black uppercase text-xs">
        Loading Vendor Quotation Form...
      </div>
    );
  }

  if (shareToken && !inviteToken) {
    return <div className="max-w-xl mx-auto px-4 py-16">
      <section className="border-4 border-[#2C2624] bg-white p-8 space-y-5 text-center">
        <h1 className="text-2xl font-black uppercase">{resumingGuest ? "Your private quotation" : "Submit your quotation"}</h1>
        <p className="text-sm font-semibold">{resumingGuest
          ? "We could not reopen your existing session. If you already submitted a quotation, do not create another one. Retry the same session or close this window."
          : "A builder has shared a request for quotation. Start your private supplier quotation, enter your business details and rates. No account is required."}</p>
        <button type="button" onClick={startSharedQuotation} disabled={claimBusy} className="border-2 border-[#2C2624] bg-[#B94D24] px-6 py-3 text-white font-black uppercase">{claimBusy ? "Opening..." : resumingGuest ? "Retry opening quotation" : "Start quotation"}</button>
        {claimError && <p role="alert" className="text-sm font-bold text-red-700">{claimError}</p>}
        <p className="text-xs text-[#2C2624]/70">Use the same browser to return to your quotation. Do not share your private quotation session.</p>
      </section>
    </div>;
  }
  if (error || !formInfo) {
    return (
      <div className="max-w-xl mx-auto px-4 py-16">
        <div className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-4">
          <h1 className="text-xl font-black uppercase text-[#2C2624]">Quotation Form Not Found</h1>
          <p className="text-xs font-bold text-[#2C2624]">{error || "Invalid or expired RFQ link."}</p>
          <Link
            href="/"
            className="inline-block px-5 py-2.5 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624]"
          >
            Go to Home
          </Link>
        </div>
      </div>
    );
  }

  if (submittedQuote) {
    const submissionOutcome = submittedQuote.submission_outcome || "created";
    const isUnchanged = submissionOutcome === "unchanged";
    const isRevision = submissionOutcome === "revised";
    const isRecorded = submissionOutcome === "recorded";
    const isSignedLink = submissionMode === "signed_link";
    return (
      <div className="max-w-2xl mx-auto px-4 py-14">
        <div className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] space-y-6" aria-live="polite">
          <div className="inline-block bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs px-3 py-1 border-2 border-[#2C2624]">
            {isUnchanged
              ? "✓ NO CHANGES DETECTED — QUOTATION UNCHANGED"
              : isRevision
              ? "✓ REVISED QUOTATION SUBMITTED SUCCESSFULLY"
              : "✓ QUOTATION SUBMITTED SUCCESSFULLY"}
          </div>
          <h1 className="text-2xl sm:text-3xl font-black uppercase text-[#2C2624]">
            {isUnchanged
              ? "No Changes — Your Existing Quote Stays Active"
              : isRevision
              ? "Thank You! Your Revised Quote Is Recorded"
              : "Thank You! Your Quote Is Recorded"}
          </h1>
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <span className="font-bold text-[#2C2624] uppercase block">Quotation Reference</span>
              <span className="font-mono font-black text-base text-[#2C2624]">
                {submittedQuote.quote_number}
              </span>
            </div>
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <span className="font-bold text-[#2C2624] uppercase block">Total Quoted Landed Value</span>
              <span className="font-mono font-black text-base text-[#B94D24]">
                {submittedQuote.total_inr}
              </span>
            </div>
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <span className="font-bold text-[#2C2624] uppercase block">Submission Outcome</span>
              <span className="font-mono font-black text-base text-[#2C2624] uppercase">
                {isRecorded ? "Already submitted" : submissionOutcome}
              </span>
            </div>
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <span className="font-bold text-[#2C2624] uppercase block">Revision Number</span>
              <span className="font-mono font-black text-base text-[#2C2624]">
                #{submittedQuote.revision_number || (isRevision ? 2 : 1)}
              </span>
            </div>
          </div>
          <p className="text-xs font-bold text-[#2C2624]">
            {isUnchanged ? (
              <>
                These values are identical to your active quotation for <strong>{formInfo.title}</strong> ({formInfo.rfq_number}). No duplicate quotation or revision was created, and your existing quotation remains active for builder comparison.
              </>
            ) : isRevision ? (
              <>
                Your revised quotation for <strong>{formInfo.title}</strong> ({formInfo.rfq_number}) is now the latest submission visible to the builder. Earlier revisions remain preserved in quotation history.
              </>
            ) : isRecorded ? (
              <>
                This is your previously recorded quotation for <strong>{formInfo.title}</strong> ({formInfo.rfq_number}). Reopening this link does not submit it again.
              </>
            ) : (
              <>
                Your quotation for <strong>{formInfo.title}</strong> ({formInfo.rfq_number}) is now visible to the builder in Purchase Management for comparison and Purchase Order issuance.
              </>
            )}
          </p>
          {isSignedLink && (
            <div role="status" className="border-2 border-[#2C2624] bg-[#F2FAF2] p-4 text-center space-y-1">
              <p className="text-base font-black text-green-800">You can now close this window.</p>
              <p className="text-xs font-bold">Your quotation is saved. No further submission is required.</p>
            </div>
          )}
          <div className="pt-2 flex flex-wrap items-center gap-3">
            {!isSignedLink && <button
              type="button"
              onClick={() => {
                setSubmittedQuote(null);
                setReviewStep(false);
              }}
              className="px-4 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#FEF7EC]"
            >
              {isUnchanged ? "Edit Values & Resubmit" : "Submit Revised Quotation"}
            </button>}
            {submissionMode === "signed_link" ? (
              <>
              <Link
                href="/"
                className="px-4 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
              >
                Go to Home
              </Link>
              {canSubmit && <button
                type="button"
                onClick={() => { setSubmittedQuote(null); setReviewStep(false); }}
                className="px-2 py-2 text-[#2C2624] font-bold text-xs underline underline-offset-2"
              >Revise this quotation (optional)</button>}
              </>
            ) : (
              <Link
                href="/portal/vendor"
                className="px-4 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
              >
                View My Submitted Quotations
              </Link>
            )}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-10 space-y-6">
      <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-6">
        {/* Form Header */}
        <div className="border-b-3 border-[#2C2624] pb-4 flex flex-col sm:flex-row justify-between sm:items-start gap-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <span className="bg-[#B94D24] text-white font-black uppercase text-[10px] px-2 py-0.5 border border-[#2C2624]">
                VENDOR QUOTATION FORM
              </span>
              <span className="bg-[#2C2624] text-white font-mono font-black text-[10px] px-2 py-0.5">
                {formInfo.rfq_number}
              </span>
              <span className="bg-white text-[#2C2624] font-mono font-black text-[10px] px-2 py-0.5 border border-[#2C2624]">
                {formInfo.requirement_code}
              </span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-[#2C2624] mt-2">
              {formInfo.title}
            </h1>
            <p className="text-xs font-bold text-[#2C2624] mt-1">
              Requested by: {formInfo.builder_org_name}
              {formInfo.project_name ? ` • Project: ${formInfo.project_name}` : ""}
              {formInfo.project_code ? ` (${formInfo.project_code})` : ""}
            </p>
            <p className="text-[11px] font-bold text-[#2C2624]/80 mt-1">
              Quotation reference will be generated after submission. Fields marked * are mandatory. * Required field
            </p>
          </div>
        </div>

        {!!formInfo.revisions?.length && <section className="space-y-2 border-2 border-[#2C2624] bg-white p-4 text-xs">
          <h2 className="font-black uppercase">Your quotation history</h2>
          {formInfo.revisions.map((row:any)=><div key={row.quote_number} className="flex flex-wrap justify-between gap-2">
            <strong>Revision {row.revision_number} · {row.quote_number}</strong>
            <span>{new Date(row.created_at).toLocaleString()}</span>
            <span>{formatInr(row.total_paise)}</span>
          </div>)}
        </section>}
        {/* Delivery Metadata */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 text-xs">
          <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
            <span className="font-black uppercase text-[#2C2624] block">Site Delivery Address</span>
            <span className="font-bold text-[#2C2624] mt-1 block">📍 {formInfo.delivery_address}</span>
          </div>
          <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
            <span className="font-black uppercase text-[#2C2624] block">Required Delivery Date</span>
            <span className="font-bold text-[#2C2624] mt-1 block">
              📅 {formInfo.delivery_date ? String(formInfo.delivery_date).split("T")[0] : "As mutually agreed"}
            </span>
            <span className="font-black uppercase text-[#2C2624] block mt-2">Quotation Closing Date</span>
            <span className="font-bold text-[#2C2624] mt-0.5 block">
              {formInfo.submission_closes_at
                ? new Date(formInfo.submission_closes_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", timeZoneName: "short" })
                : formInfo.submission_deadline ? String(formInfo.submission_deadline).slice(0,10) : "Not specified"}
            </span>
            <span className="text-[11px] text-[#2C2624] block mt-1">{formInfo.instructions}</span>
          </div>
        </div>

        {formInfo.token_warning && (
          <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#7D301A]">
            ⚠️ {formInfo.token_warning}
          </div>
        )}

        {submitError && (
          <div role="alert" className="p-3 bg-[#B94D24] border-3 border-[#2C2624] text-xs font-black uppercase text-white">
            ⚠️ {submitError}
          </div>
        )}

        <form onSubmit={handleSubmit} className="space-y-6">
          {reviewStep ? (
            <div className="border-3 border-[#2C2624] p-4 bg-[#FEF7EC] space-y-4">
              <div className="border-b-2 border-[#2C2624] pb-2 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-black uppercase tracking-wider">Review Your Quotation</span>
                <span className="text-[10px] font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                  Step 2 of 2
                </span>
              </div>
              <p className="text-xs font-bold text-[#2C2624]">
                Please check all details below. Use &ldquo;Edit Quotation&rdquo; to change any value. Your quotation is submitted only when you tap &ldquo;Confirm &amp; Submit Quotation&rdquo;.
              </p>

              <div className="border-2 border-[#2C2624] bg-white p-3 space-y-1 text-xs">
                <div className="text-[11px] font-black uppercase text-[#2C2624]">Supplier Details</div>
                {invitedVendor?.vendor_source === "external" ? (
                  <>
                    <div><span className="font-bold">Business / Shop:</span> {businessName.trim()}</div>
                    <div><span className="font-bold">Contact Person:</span> {contactPersonName.trim()}</div>
                    <div><span className="font-bold">Phone:</span> {phone.trim()}</div>
                  </>
                ) : (
                  <>
                    <div><span className="font-bold">Supplier:</span> {invitedVendor?.name}</div>
                    <div><span className="font-bold">Contact:</span> {invitedVendor?.contact_person || invitedVendor?.name} • {invitedVendor?.phone}</div>
                  </>
                )}
              </div>

              <div className="border-2 border-[#2C2624] bg-white overflow-x-auto">
                <table className="w-full text-left text-xs">
                  <thead className="bg-[#2C2624] text-white uppercase text-[10px]">
                    <tr>
                      <th className="p-2">Item</th>
                      <th className="p-2">Qty</th>
                      <th className="p-2">Rate (₹, GST excl.)</th>
                      <th className="p-2">GST</th>
                      <th className="p-2">Line Total (incl. GST)</th>
                    </tr>
                  </thead>
                  <tbody>
                    {lineItems.map((item, idx) => {
                      const lineSub = paise(item.unit_price_inr) * item.quantity;
                      const lineTax = gst(lineSub, item.tax_rate_bps);
                      return (
                        <tr key={idx} className="border-t border-[#2C2624]/30 font-bold">
                          <td className="p-2">
                            {item.material_name}
                            {item.brand.trim() ? ` (${item.brand.trim()})` : ""}
                            {item.remarks.trim() ? ` — ${item.remarks.trim()}` : ""}
                          </td>
                          <td className="p-2 font-mono">{item.quantity} {item.unit}</td>
                          <td className="p-2 font-mono">{formatInr(paise(item.unit_price_inr))}</td>
                          <td className="p-2 font-mono">{item.tax_rate_bps / 100}% ({formatInr(lineTax)})</td>
                          <td className="p-2 font-mono">{formatInr(lineSub + lineTax)}</td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                <div className="border-2 border-[#2C2624] bg-white p-3 space-y-1">
                  <div>Availability / delivery terms · {availability || "Not specified"}</div>
                  <div>Additional charges · {formatInr(paise(other))}</div>
                  <div><span className="font-bold">Delivery Timeline:</span> {deliveryTimeline.trim()}</div>
                  <div><span className="font-bold">Payment Terms:</span> {paymentTerms.trim() || "30 days net"}</div>
                  <div><span className="font-bold">Quote Valid Until:</span> {validUntil || "Not specified"}</div>
                </div>
                <div className="border-2 border-[#2C2624] bg-white p-3 space-y-1">
                  <div><span className="font-bold">Delivery Charges (as quoted):</span> {formatInr(deliveryPaise)}</div>
                  <div><span className="font-bold">Additional Notes:</span> {notes.trim() || "None"}</div>
                </div>
              </div>

              <div className="bg-[#2C2624] text-white p-3 text-xs space-y-1">
                <div>Subtotal (before GST): <span className="font-mono font-black">{formatInr(subtotalPaise)}</span></div>
                <div>GST: <span className="font-mono font-black">{formatInr(taxPaise)}</span></div>
                <div>Delivery Charges: <span className="font-mono font-black">{formatInr(deliveryPaise)}</span></div>
                <div className="text-base font-mono font-black text-[#FFE1C3]">
                  Grand Total (GST-inclusive, delivery included): {formatInr(grandTotalPaise)}
                </div>
              </div>
            </div>
          ) : (
            <>
          {/* 1. Vendor Details */}
          <div className="border-3 border-[#2C2624] p-4 bg-white space-y-4">
            <div className="flex flex-wrap justify-between items-center gap-2 border-b-2 border-[#2C2624] pb-2">
              <span className="text-xs font-black uppercase tracking-wider">1. Supplier / Vendor Identity</span>
              {canSubmit && invitedVendor ? (
                <span className="bg-[#FFE1C3] text-[#2C2624] font-black text-[10px] uppercase px-2.5 py-1 border-2 border-[#2C2624]">
                  {invitedVendor.vendor_source === "external"
                    ? "🔓 EXTERNAL SUPPLIER LINK"
                    : submissionMode === "signed_link"
                    ? "🔒 VERIFIED INVITED SUPPLIER LINK"
                    : "✓ AUTHENTICATED VENDOR ACCOUNT"}
                </span>
              ) : (
                <span className="bg-[#FFE1C3] text-[#2C2624] font-black text-[10px] uppercase px-2.5 py-1 border-2 border-[#2C2624]">
                  READ-ONLY PREVIEW
                </span>
              )}
            </div>

            {canSubmit && invitedVendor ? (
              invitedVendor.vendor_source === "external" ? (
                <div className="space-y-3">
                  <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624]">
                    You are submitting as an external / connected supplier. No Connect and Build sign-in is needed — just confirm your business name, contact person and phone number. The builder will see these details with your quotation.
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div>
                      <label htmlFor="business-name" className="block text-xs font-black uppercase mb-1">
                        Business / Shop Name *
                      </label>
                      <input
                        id="business-name"
                        type="text"
                        aria-required="true"
                        aria-invalid={Boolean(fieldErrors.businessName)}
                        maxLength={255}
                        value={businessName}
                        onChange={(e) => {
                          setBusinessName(e.target.value);
                          clearFieldError("businessName");
                        }}
                        placeholder="e.g. Sri Balaji Traders"
                        className={`w-full bg-white border-3 p-2.5 font-bold text-xs text-[#2C2624] ${fieldErrors.businessName ? "border-[#B94D24]" : "border-[#2C2624]"}`}
                      />
                      {fieldErrors.businessName && (
                        <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors.businessName}</p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="contact-person" className="block text-xs font-black uppercase mb-1">
                        Contact Person Name *
                      </label>
                      <input
                        id="contact-person"
                        type="text"
                        aria-required="true"
                        aria-invalid={Boolean(fieldErrors.contactPersonName)}
                        maxLength={255}
                        value={contactPersonName}
                        onChange={(e) => {
                          setContactPersonName(e.target.value);
                          clearFieldError("contactPersonName");
                        }}
                        placeholder="Your full name"
                        className={`w-full bg-white border-3 p-2.5 font-bold text-xs text-[#2C2624] ${fieldErrors.contactPersonName ? "border-[#B94D24]" : "border-[#2C2624]"}`}
                      />
                      {fieldErrors.contactPersonName && (
                        <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors.contactPersonName}</p>
                      )}
                    </div>
                    <div>
                      <label htmlFor="contact-phone" className="block text-xs font-black uppercase mb-1">
                        Phone Number *
                      </label>
                      <input
                        id="contact-phone"
                        type="tel"
                        inputMode="tel"
                        aria-required="true"
                        aria-invalid={Boolean(fieldErrors.phone)}
                        maxLength={50}
                        value={phone}
                        onChange={(e) => {
                          setPhone(e.target.value);
                          clearFieldError("phone");
                        }}
                        placeholder="e.g. 98421 00001"
                        className={`w-full bg-white border-3 p-2.5 font-bold text-xs text-[#2C2624] ${fieldErrors.phone ? "border-[#B94D24]" : "border-[#2C2624]"}`}
                      />
                      {fieldErrors.phone && (
                        <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors.phone}</p>
                      )}
                    </div>
                  </div>
                </div>
              ) : (
                <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                  <div>
                    <div className="font-black uppercase text-[#2C2624] text-sm">
                      {invitedVendor.name} {invitedVendor.is_verified ? "✓" : ""}
                    </div>
                    <div className="font-bold text-[#2C2624] mt-0.5">
                      Contact: {invitedVendor.contact_person || invitedVendor.name} &bull; Phone: {invitedVendor.phone} &bull; Town: {invitedVendor.town}
                    </div>
                    <div className="text-[10px] font-bold uppercase text-[#2C2624] mt-1">
                      Registered Connect and Build supplier — identity verified by invitation
                    </div>
                  </div>
                  <span className="font-mono text-[10px] font-black bg-white border border-[#2C2624] px-2 py-1">
                    ID: {invitedVendor.id}
                  </span>
                </div>
              )
            ) : (
              <div className="p-4 bg-[#FFE1C3] border-2 border-[#2C2624] space-y-2 text-xs">
                <p className="font-black uppercase text-[#2C2624]">
                  Submission Locked — Read-Only View
                </p>
                <p className="font-bold text-[#2C2624]">
                  {formInfo.token_warning ||
                    "Quotation submission requires an open RFQ, an active supplier invitation, and either your supplier-specific signed link or a verified vendor login."}
                </p>
                <div className="pt-1">
                  <Link
                    href={`/auth?role=vendor&mode=login&next=${encodeURIComponent(`/quote/${formId}${inviteToken ? `?t=${encodeURIComponent(inviteToken)}` : ""}`)}`}
                    className="inline-block px-4 py-1.5 bg-[#2C2624] text-white font-black uppercase text-[10px] border-2 border-[#2C2624]"
                  >
                    Vendor Sign In →
                  </Link>
                </div>
              </div>
            )}
          </div>

          {/* 2. Material Line Items Rate Entry */}
          <div className="border-3 border-[#2C2624] p-4 bg-white space-y-4">
            <div className="border-b-2 border-[#2C2624] pb-2 flex justify-between items-center">
              <span className="text-xs font-black uppercase tracking-wider">
                2. Enter Unit Rates &amp; GST ({lineItems.length} Material Items)
              </span>
            </div>

            <div className="space-y-4">
              {lineItems.map((item, idx) => {
                const lineSubPaise = paise(item.unit_price_inr) * item.quantity;
                const lineTaxPaise = gst(lineSubPaise, item.tax_rate_bps);
                const lineTotalPaise = lineSubPaise + lineTaxPaise;

                return (
                  <div
                    key={item.requirement_line_item_id || idx}
                    className="border-2 border-[#2C2624] p-4 bg-white shadow-[2px_2px_0px_#2C2624] space-y-3"
                  >
                    <div className="flex flex-wrap justify-between items-start gap-2">
                      <div>
                        <span className="bg-[#2C2624] text-white text-[10px] font-black uppercase px-2 py-0.5">
                          ITEM #{idx + 1}
                        </span>
                        <h3 className="text-sm font-black uppercase text-[#2C2624] mt-1">{item.material_name}</h3>
                        <p className="text-[11px] font-bold text-[#2C2624]">
                          {item.requirement_kind && item.requirement_kind !== "material"
                            ? `Kind: ${item.requirement_kind.toUpperCase()} • `
                            : ""}
                          Category: {item.subcategory_name}
                          {item.capacity_or_workers ? ` • Capacity/Workers: ${item.capacity_or_workers}` : ""}
                          {item.duration_text ? ` • Duration: ${item.duration_text}` : ""}
                          {item.spec_notes ? ` • Spec: ${item.spec_notes}` : ""}
                        </p>
                        {item.prefill_source_quote && (
                          <span className="inline-block mt-1 text-[10px] font-black uppercase bg-[#FFE1C3] text-[#2C2624] px-2 py-0.5 border border-[#2C2624]">
                            ↻ Pre-filled from {item.prefill_source_quote} (editable)
                          </span>
                        )}
                      </div>
                      <div className="bg-[#B94D24] text-white font-mono font-black text-xs px-3 py-1 border-2 border-[#2C2624]">
                        REQ QTY: {item.quantity} {item.unit}
                      </div>
                    </div>

                    <div className="grid grid-cols-1 sm:grid-cols-4 gap-3 pt-2 border-t border-[#2C2624]">
                      <div>
                        <label className="block text-[10px] font-black uppercase mb-1">
                          Unit Rate (₹ per {item.unit}, GST exclusive) *
                        </label>
                        <input
                          type="number"
                          min="0.01"
                          step="0.01"
                          aria-required="true"
                          aria-invalid={Boolean(fieldErrors[`item_${idx}_rate`])}
                          value={item.unit_price_inr || ""}
                          onChange={(e) => {
                            const updated = [...lineItems];
                            updated[idx].unit_price_inr = e.target.value;
                            setLineItems(updated);
                            clearFieldError(`item_${idx}_rate`);
                          }}
                          placeholder="e.g. 385"
                          className={`w-full bg-white border-2 p-2 font-mono font-bold text-xs text-[#2C2624] ${fieldErrors[`item_${idx}_rate`] ? "border-[#B94D24]" : "border-[#2C2624]"}`}
                        />
                        {fieldErrors[`item_${idx}_rate`] && (
                          <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors[`item_${idx}_rate`]}</p>
                        )}
                      </div>

                      <div>
                        <label className="block text-[10px] font-black uppercase mb-1">GST Rate</label>
                        <select
                          value={item.tax_rate_bps}
                          onChange={(e) => {
                            const updated = [...lineItems];
                            updated[idx].tax_rate_bps = parseInt(e.target.value, 10);
                            setLineItems(updated);
                          }}
                          className="w-full bg-white border-2 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624]"
                        >
                          <option value={0}>0% GST</option>
                          <option value={500}>5% GST</option>
                          <option value={1200}>12% GST</option>
                          <option value={1800}>18% GST</option>
                          <option value={2800}>28% GST</option>
                        </select>
                      </div>

                      <div>
                        <label className="block text-[10px] font-black uppercase mb-1">Brand / Make</label>
                        <input
                          type="text"
                          value={item.brand}
                          onChange={(e) => {
                            const updated = [...lineItems];
                            updated[idx].brand = e.target.value;
                            setLineItems(updated);
                          }}
                          placeholder="e.g. UltraTech / Dalmia / Tata"
                          className="w-full bg-white border-2 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624]"
                        />
                      </div>

                      <div>
                        <label className="block text-[10px] font-black uppercase mb-1">Line Remarks</label>
                        <input
                          type="text"
                          value={item.remarks}
                          onChange={(e) => {
                            const updated = [...lineItems];
                            updated[idx].remarks = e.target.value;
                            setLineItems(updated);
                          }}
                          placeholder="Optional batch/spec note"
                          className="w-full bg-white border-2 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624]"
                        />
                      </div>

                      <div className="bg-[#FEF7EC] border-2 border-[#2C2624] p-2 flex flex-col justify-center">
                        <span className="text-[10px] font-black uppercase text-[#2C2624]">Line Total (incl. GST)</span>
                        <span className="font-mono font-black text-sm text-[#2C2624]">
                          {formatInr(lineTotalPaise)}
                        </span>
                        <span className="text-[10px] font-bold text-[#2C2624]/70">
                          Subtotal {formatInr(lineSubPaise)} + GST {formatInr(lineTaxPaise)}
                        </span>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 text-xs font-black">
            <label>Availability / delivery terms
              <input className="mt-1 block w-full border-2 border-black p-2" value={availability}
                placeholder="Stock and lead time" maxLength={255} onChange={e=>setAvailability(e.target.value)} />
            </label>
            <label>Additional charges (₹)
              <input className="mt-1 block w-full border-2 border-black p-2" min="0" step="0.01" type="number"
                value={other} onChange={e=>setOther(e.target.value)} />
            </label>
          </div>
          {/* 3. Delivery & Commercial Terms */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            <div>
              <label htmlFor="delivery-charges" className="block text-xs font-black uppercase mb-1">Delivery Charges (₹)</label>
              <input
                id="delivery-charges"
                type="number"
                min="0"
                step="0.01"
                aria-invalid={Boolean(fieldErrors.deliveryINR)}
                value={deliveryINR}
                onChange={(e) => {
                  setDeliveryINR(e.target.value);
                  clearFieldError("deliveryINR");
                }}
                className={`w-full bg-white border-3 p-2.5 font-mono font-bold text-xs text-[#2C2624] ${fieldErrors.deliveryINR ? "border-[#B94D24]" : "border-[#2C2624]"}`}
              />
              {fieldErrors.deliveryINR && (
                <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors.deliveryINR}</p>
              )}
            </div>

            <div>
              <label htmlFor="payment-terms" className="block text-xs font-black uppercase mb-1">Payment Terms</label>
              <input
                id="payment-terms"
                type="text"
                value={paymentTerms}
                onChange={(e) => setPaymentTerms(e.target.value)}
                className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624]"
              />
            </div>

            <div>
              <label htmlFor="valid-until" className="block text-xs font-black uppercase mb-1">Quote Valid Until</label>
              <input
                id="valid-until"
                type="date"
                min={todayInputValue()}
                aria-invalid={Boolean(fieldErrors.validUntil)}
                value={validUntil}
                onChange={(e) => {
                  setValidUntil(e.target.value);
                  clearFieldError("validUntil");
                }}
                className={`w-full bg-white border-3 p-2 font-bold text-xs text-[#2C2624] ${fieldErrors.validUntil ? "border-[#B94D24]" : "border-[#2C2624]"}`}
              />
              {fieldErrors.validUntil && (
                <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors.validUntil}</p>
              )}
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
            <div>
              <label htmlFor="delivery-timeline" className="block text-xs font-black uppercase mb-1">
                Delivery Timeline / Lead Time *
              </label>
              <input
                id="delivery-timeline"
                type="text"
                aria-required="true"
                aria-invalid={Boolean(fieldErrors.deliveryTimeline)}
                value={deliveryTimeline}
                onChange={(e) => {
                  setDeliveryTimeline(e.target.value);
                  clearFieldError("deliveryTimeline");
                }}
                placeholder="e.g. Within 48 hours of PO"
                className={`w-full bg-white border-3 p-2.5 font-bold text-xs text-[#2C2624] ${fieldErrors.deliveryTimeline ? "border-[#B94D24]" : "border-[#2C2624]"}`}
              />
              {fieldErrors.deliveryTimeline && (
                <p className="text-[11px] font-bold text-[#B94D24] mt-1">{fieldErrors.deliveryTimeline}</p>
              )}
            </div>

            <div>
              <label htmlFor="additional-notes" className="block text-xs font-black uppercase mb-1">
                Additional Commercial Notes
              </label>
              <input
                id="additional-notes"
                type="text"
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="e.g. Unloading included; validity conditions"
                className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624]"
              />
            </div>
          </div>
            </>
          )}

          {/* Summary Total Box */}
          <div className="p-4 bg-[#2C2624] text-white border-3 border-[#2C2624] flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4">
            <div className="text-xs space-y-0.5">
              <div>
                Subtotal (before GST): {formatInr(subtotalPaise)} &bull; GST: {formatInr(taxPaise)} &bull; Delivery: {formatInr(deliveryPaise)}
              </div>
              <div className="text-[11px] text-white/80">
                Includes GST, delivery and {formatInr(paise(other))} in additional charges.
              </div>
              <div className="text-lg font-black text-[#FFE1C3] font-mono">
                Grand Total (GST-inclusive): {formatInr(grandTotalPaise)}
              </div>
            </div>
            <div className="flex flex-wrap gap-2">
              {reviewStep && (
                <button
                  type="button"
                  onClick={() => setReviewStep(false)}
                  disabled={submitting}
                  className="px-4 py-3 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-white hover:bg-[#FEF7EC] disabled:opacity-50"
                >
                  ← Edit Quotation
                </button>
              )}
              <button
                type="submit"
                disabled={submitting || !canSubmit}
                className="px-6 py-3 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-white shadow-[3px_3px_0px_#fff] hover:translate-x-[1px] hover:translate-y-[1px] transition disabled:opacity-50"
              >
                {!canSubmit
                  ? "Read-Only Preview (Link Required)"
                  : submitting
                  ? "Submitting Quote..."
                  : reviewStep
                  ? "Confirm & Submit Quotation →"
                  : "Review Quotation →"}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
