"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";
import { VendorVerificationTick, isVendorDisplayVerified } from "@/components/vendors/VendorVerificationTick";
import VendorCatalogManager from "@/components/vendor/VendorCatalogManager";
import VendorServiceListings from "@/components/vendor/VendorServiceListings";
import PurchaseOrderDetailModal from "@/components/procurement/PurchaseOrderDetailModal";

interface RFQItem {
  id: string;
  rfq_number: string;
  title: string;
  requirement_id: string;
  requirement_code?: string;
  project_name?: string;
  status: string;
  eligibility_mode?: string;
  eligibility_location?: string | null;
  access_type?: string;
  submission_closes_at?: string | null;
  collection_deadline?: string | null;
  collection_started_at?: string | null;
  line_items_count: number;
  delivery_address: string;
  created_at: string;
}

interface RFQLineItemDetail {
  id: string;
  material_name: string;
  quantity: number;
  unit: string;
  spec_notes?: string;
  requirement_line_item_id?: string;
}

interface QuoteLineInput {
  requirement_line_item_id?: string;
  material_name: string;
  quantity: number;
  unit: string;
  unit_price_inr: number;
  tax_rate_bps: number; // 1800 for 18%
  material_id?: string;
  category_id?: string;
  subcategory_id?: string;
  material_code?: string;
  brand?: string;
  manufacturer?: string;
  variant?: string;
  sku?: string;
  spec_notes?: string;
  remarks?: string;
}

export default function VendorPortalPage() {
  const [activeTab, setActiveTab] = useState<"rfqs" | "products" | "services" | "store" | "quotes" | "orders" | "whatsapp">("rfqs");
  const [token, setToken] = useState<string | null>(null);
  const [authUser, setAuthUser] = useState<any>(null);
  const [authRequired, setAuthRequired] = useState<boolean>(false);
  const [vendorId, setVendorId] = useState<string>("");
  const [isLoading, setIsLoading] = useState<boolean>(true);

  // RFQ listing & active selection
  const [rfqList, setRfqList] = useState<RFQItem[]>([]);
  const [pendingOnly, setPendingOnly] = useState(false);
  const [myQuotes, setMyQuotes] = useState<any[]>([]);
  const [myOrders, setMyOrders] = useState<any[]>([]);
  const [procurementHistory, setProcurementHistory] = useState<any[]>([]);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const [selectedPoId, setSelectedPoId] = useState<string | null>(null);
  const [selectedRfq, setSelectedRfq] = useState<any>(null);
  const [quoteItems, setQuoteItems] = useState<QuoteLineInput[]>([]);
  const [deliveryINR, setDeliveryINR] = useState<number>(0);
  const [otherChargesINR, setOtherChargesINR] = useState<number>(0);
  const [deliveryLocation, setDeliveryLocation] = useState<string>("");
  const [deliveryTerms, setDeliveryTerms] = useState<string>("");
  const [paymentTerms, setPaymentTerms] = useState<string>("Immediate on delivery");
  const [validUntil, setValidUntil] = useState<string>(() => {
    const d = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000);
    return d.toISOString().slice(0, 10);
  });
  const [deliveryTimeline, setDeliveryTimeline] = useState<string>("");
  const [quoteNotes, setQuoteNotes] = useState<string>("");
  const [isSubmittingQuote, setIsSubmittingQuote] = useState<boolean>(false);
  const [submittedQuoteResult, setSubmittedQuoteResult] = useState<any>(null);
  const [quoteSubmitError, setQuoteSubmitError] = useState<string | null>(null);
  const [isDecliningInvitation, setIsDecliningInvitation] = useState<boolean>(false);
  const [invitationActionError, setInvitationActionError] = useState<string | null>(null);

  // Store Profile State (loaded from /vendors/me)
  const [storeData, setStoreData] = useState({
    id: "",
    name: "",
    contact_person: "",
    phone: "",
    whatsapp_number: "",
    address: "",
    town: "Nagercoil",
    district: "",
    state: "Tamil Nadu",
    pincode: "629001",
    gstin: "",
    products_summary: "",
    description: "",
    logo_url: "",
    whatsapp_opt_in: true,
    is_verified: false,
    display_verified: false,
    business_verified: false,
    phone_confirmed_by_builder: false,
    phone_confirmed_by_vendor: false,
    verification_status: "pending",
    latest_verification: null as any,
  });
  const [isSavingStore, setIsSavingStore] = useState<boolean>(false);
  const [storeSaveMessage, setStoreSaveMessage] = useState<string | null>(null);
  const [storeSaveError, setStoreSaveError] = useState<string | null>(null);
  const [storeLogoError, setStoreLogoError] = useState<string | null>(null);
  const [verificationDocType, setVerificationDocType] = useState<string>("gst_cert");
  const [verificationDocUrl, setVerificationDocUrl] = useState<string>("");
  const [verificationNotes, setVerificationNotes] = useState<string>("");
  const [isSubmittingVerification, setIsSubmittingVerification] = useState<boolean>(false);
  const [verificationMessage, setVerificationMessage] = useState<string | null>(null);
  const [verificationError, setVerificationError] = useState<string | null>(null);
  const [selfCode, setSelfCode] = useState("");
  const [selfSent, setSelfSent] = useState(false);
  const [selfBusy, setSelfBusy] = useState(false);
  const [selfError, setSelfError] = useState("");
  const [selfMessage, setSelfMessage] = useState("");

  // WhatsApp notification consent & OTP lifecycle
  const [waProvider, setWaProvider] = useState<any>(null);
  const [waConsent, setWaConsent] = useState<any>(null);
  const [savedBusinessPhone, setSavedBusinessPhone] = useState<string>("");
  const [waBusy, setWaBusy] = useState<boolean>(false);
  const [waMessage, setWaMessage] = useState<string | null>(null);
  const [waError, setWaError] = useState<string | null>(null);

  // Authentication & Initial Loading (no hardcoded demo credentials)
  useEffect(() => {
    async function initAuth() {
      setIsLoading(true);
      try {
        const storedToken = typeof window !== "undefined" ? localStorage.getItem("nb_token") : null;
        const storedUserStr = typeof window !== "undefined" ? localStorage.getItem("nb_user") : null;
        const parsedUser = storedUserStr ? JSON.parse(storedUserStr) : null;

        if (!storedToken || !parsedUser) {
          setAuthRequired(true);
          setIsLoading(false);
          return;
        }

        const isVendorOrAdmin =
          parsedUser.role === "admin" ||
          parsedUser.role === "vendor" ||
          parsedUser.role === "vendor_admin" ||
          parsedUser.org_type === "vendor";

        if (!isVendorOrAdmin) {
          setAuthUser(parsedUser);
          setAuthRequired(true);
          setIsLoading(false);
          return;
        }

        setAuthUser(parsedUser);
        setToken(storedToken);
        await Promise.all([
          loadVendorProfile(storedToken),
          loadRfqs(storedToken),
          loadMyQuotes(storedToken),
          loadMyOrders(storedToken),
          loadProcurementHistory(storedToken),
          loadWhatsAppState(storedToken),
        ]);
      } catch (err) {
        console.error("Initialization error:", err);
      } finally {
        setIsLoading(false);
      }
    }
    initAuth();
  }, []);

  const loadMyQuotes = async (authToken?: string | null) => {
    const t = authToken || token;
    if (!t) return;
    try {
      const res: any = await fetchApi("/vendors/me/quotes", {
        headers: { Authorization: `Bearer ${t}` },
      });
      if (Array.isArray(res)) setMyQuotes(res);
    } catch (e) {
      console.error("Failed to load submitted quotes:", e);
    }
  };

  const loadMyOrders = async (authToken?: string | null) => {
    const t = authToken || token;
    if (!t) return;
    try {
      const res: any = await fetchApi("/procurement/purchase-orders", {
        headers: { Authorization: `Bearer ${t}` },
      });
      if (Array.isArray(res)) setMyOrders(res);
    } catch (e) {
      console.error("Failed to load purchase orders:", e);
    }
  };

  const loadProcurementHistory = async (authToken?: string | null) => {
    const t = authToken || token;
    if (!t) return;
    setHistoryLoading(true);
    try {
      const res: any = await fetchApi("/procurement/history?limit=100", {
        headers: { Authorization: `Bearer ${t}` },
      });
      setProcurementHistory(Array.isArray(res?.events) ? res.events : []);
      setHistoryError(null);
    } catch (e: any) {
      console.error("Failed to load procurement history:", e);
      setHistoryError(e?.message || "Could not load procurement history.");
    } finally {
      setHistoryLoading(false);
    }
  };

  // WhatsApp notification consent & OTP lifecycle
  const loadWhatsAppState = async (authToken?: string | null) => {
    const t = authToken || token;
    if (!t) return;
    const authHeaders = { Authorization: `Bearer ${t}` };
    try {
      const [prov, consent] = await Promise.all([
        fetchApi<any>("/notifications/whatsapp/provider-status", { headers: authHeaders }),
        fetchApi<any>("/notifications/whatsapp/consent", { headers: authHeaders }),
      ]);
      setWaProvider(prov);
      setWaConsent(consent);
      // Notification consent is not evidence that a phone or business was verified.
    } catch (e) {
      setWaConsent(null);
      console.warn("Could not load WhatsApp state:", e);
    }
  };

  const grantWaConsent = async () => {
    setWaBusy(true);
    setWaError(null);
    setWaMessage(null);
    try {
      const t = token;
      await fetchApi("/notifications/whatsapp/consent", {
        method: "POST",
        headers: t ? { Authorization: `Bearer ${t}` } : {},
        body: JSON.stringify({ phone: savedBusinessPhone, vendor_id: vendorId || undefined }),
      });
      // Refresh the current saved-number consent from the server.
      setWaMessage("WhatsApp notifications enabled.");
      await loadWhatsAppState(t);
    } catch (e: any) {
      setWaError(e?.message || "Could not enable WhatsApp notifications.");
    } finally {
      setWaBusy(false);
    }
  };

  const revokeWaConsent = async () => {
    setWaBusy(true);
    setWaError(null);
    setWaMessage(null);
    try {
      const t = token;
      await fetchApi("/notifications/whatsapp/consent/revoke", {
        method: "POST",
        headers: t ? { Authorization: `Bearer ${t}` } : {},
        body: JSON.stringify({ phone: savedBusinessPhone, vendor_id: vendorId || undefined }),
      });
      setWaMessage("WhatsApp notifications disabled.");
      await loadWhatsAppState(t);
    } catch (e: any) {
      setWaError(e?.message || "Could not disable WhatsApp notifications.");
    } finally {
      setWaBusy(false);
    }
  };

  // Fetch RFQs
  const loadRfqs = async (authToken?: string | null) => {
    try {
      const res: any = await fetchApi("/procurement/rfqs", {
        headers: authToken ? { Authorization: `Bearer ${authToken}` } : {},
      });
      if (Array.isArray(res)) {
        setRfqList(res);
        if (res.length > 0 && !selectedRfq) {
          selectRfqForQuoting(res[0], authToken);
        }
      }
    } catch (e) {
      console.error("Failed to load RFQs:", e);
    }
  };

  // Load Logged-in Vendor Profile
  const loadVendorProfile = async (authToken: string) => {
    try {
      const v: any = await fetchApi("/vendors/me", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      if (v && v.id) {
        setVendorId(v.id);
        setSavedBusinessPhone(v.phone || "");
        setStoreData({
          id: v.id,
          name: v.name || "",
          contact_person: v.contact_person || "",
          phone: v.phone || "",
          whatsapp_number: v.whatsapp_number || v.whatsapp || "",
          address: v.address || "",
          town: v.town || "Nagercoil",
          district: v.district || "",
          state: v.state || "Tamil Nadu",
          pincode: v.pincode || "629001",
          gstin: v.gstin || "",
          products_summary: v.products_summary || "",
          description: v.description || v.products_summary || "",
          logo_url: v.logo_url || v.logo || "",
          whatsapp_opt_in: v.whatsapp_opt_in ?? true,
          is_verified: v.is_verified ?? false,
          display_verified: isVendorDisplayVerified(v),
          business_verified: Boolean(v.business_verified ?? (v.is_verified || v.verification_status === "verified")),
          phone_confirmed_by_builder: v.phone_confirmed_by_builder === true,
          phone_confirmed_by_vendor: v.phone_confirmed_by_vendor === true,
          verification_status: v.verification_status || "pending",
          latest_verification: v.latest_verification || null,
        });
      }
    } catch (e) {
      console.warn("Could not load vendor profile:", e);
    }
  };

  // Select an RFQ to view detail and quote
  const currentQuote = (id: string) => myQuotes
    .filter(q => q.rfq_id === id && !["rejected", "cancelled", "withdrawn"].includes(String(q.status).toLowerCase()))
    .sort((a, b) => Number(b.revision_number) - Number(a.revision_number))[0];
  const pending = rfqList.filter(row => !currentQuote(row.id));
  const visibleRequests = pendingOnly ? pending : rfqList;
  const lastSelection = React.useRef(0);
  const selectRfqForQuoting = async (rfq: RFQItem, authToken?: string | null) => {
    const selection = ++lastSelection.current;
    try {
      const t = authToken || token;
      const detail: any = await fetchApi(`/procurement/rfqs/${rfq.id}`, {
        headers: t ? { Authorization: `Bearer ${t}` } : {},
      });
      const form: any = await fetchApi(`/procurement/public-form/${encodeURIComponent(rfq.id)}`, {
        headers: t ? { Authorization: `Bearer ${t}` } : {},
      });
      if (selection !== lastSelection.current) return;
      const saved = new Map<string, any>((form.line_items || []).map((item: any) => [item.requirement_line_item_id, item]));
      setSelectedRfq(detail);
      setQuoteSubmitError(null);
      setSubmittedQuoteResult(null);

      const priorQuote = form.revisions?.length ? {
        payment_terms: form.last_payment_terms, valid_until: form.last_valid_until,
        delivery_timeline: form.last_delivery_timeline, delivery_paise: Math.round(form.last_delivery_inr * 100),
        other_charges_paise: form.last_other_charges, delivery_location: form.last_delivery_location,
        delivery_terms: form.last_delivery_terms, notes: form.last_notes,
      } : currentQuote(rfq.id);
      if (priorQuote) {
        setPaymentTerms(priorQuote.payment_terms || "Immediate on delivery");
        setValidUntil(priorQuote.valid_until ? String(priorQuote.valid_until).slice(0, 10) : validUntil);
        setDeliveryTimeline(priorQuote.delivery_timeline || "");
        setDeliveryINR(priorQuote.delivery_paise != null ? Number(priorQuote.delivery_paise) / 100 : 0);
        setOtherChargesINR(priorQuote.other_charges_paise != null ? Number(priorQuote.other_charges_paise) / 100 : 0);
        setDeliveryLocation(priorQuote.delivery_location || "");
        setDeliveryTerms(priorQuote.delivery_terms || "");
        setQuoteNotes(priorQuote.notes || "");
      } else {
        setPaymentTerms("Immediate on delivery");
        setDeliveryTimeline("");
        setDeliveryINR(0);
        setOtherChargesINR(0);
        setDeliveryLocation("");
        setDeliveryTerms("");
        setQuoteNotes("");
      }

      // Pre-populate quotation inputs from real requirement line items without inventing prices
      if (detail && detail.items && detail.items.length > 0) {
        setQuoteItems(
          detail.items.map((it: any) => {
            const line = saved.get(it.requirement_line_item_id || it.id);
            return {
            requirement_line_item_id: it.requirement_line_item_id || it.id,
            material_name: it.material_name,
            quantity: it.quantity,
            unit: it.unit,
            unit_price_inr: line?.prefill_unit_price_inr ?? 0,
            tax_rate_bps: line?.prefill_tax_rate_bps ?? 1800,
            material_id: it.material_id || undefined,
            category_id: it.category_id || undefined,
            subcategory_id: it.subcategory_id || undefined,
            material_code: it.material_code || undefined,
            brand: line?.prefill_brand ?? it.brand ?? undefined,
            manufacturer: it.manufacturer || undefined,
            variant: it.variant || undefined,
            sku: it.sku || undefined,
            spec_notes: it.spec_notes || undefined,
            remarks: line?.prefill_remarks ?? "",
            };
          })
        );
      } else {
        setQuoteItems([]);
      }
    } catch (e) {
      if (selection === lastSelection.current) setQuoteSubmitError("Unable to load quotation details. Please try again.");
    }
  };

  const lineBase = (item: (typeof quoteItems)[number]) => item.quantity * Math.round(item.unit_price_inr * 100);
  const lineTax = (item: (typeof quoteItems)[number]) => Number(BigInt(lineBase(item)) * BigInt(item.tax_rate_bps) / BigInt(10000));
  const subtotalPaise = quoteItems.reduce((acc, item) => acc + lineBase(item), 0);
  const taxPaise = quoteItems.reduce((acc, item) => acc + lineTax(item), 0);

  const deliveryPaise = Math.round((deliveryINR || 0) * 100);
  const otherChargesPaise = Math.round((otherChargesINR || 0) * 100);
  const totalPaise = subtotalPaise + taxPaise + deliveryPaise + otherChargesPaise;

  const selectedQuoteHistory = selectedRfq
    ? myQuotes
        .filter((q: any) => q.rfq_id === selectedRfq.id)
        .sort((a: any, b: any) => Number(a.revision_number || 0) - Number(b.revision_number || 0))
    : [];

  const existingQuoteForSelected = selectedRfq ? currentQuote(selectedRfq.id) : null;

  const selectedVendorId = String(storeData.id || vendorId || "");
  const selectedInvitation = Array.isArray(selectedRfq?.invited_vendors)
    ? selectedRfq.invited_vendors.find((inv: any) => !selectedVendorId || String(inv.vendor_id || inv.id || "") === selectedVendorId) || selectedRfq.invited_vendors[0] || null
    : null;
  const selectedInvitationStatus = String(
    selectedRfq?.my_invitation_status ||
      selectedRfq?.invitation_status ||
      selectedInvitation?.status ||
      ""
  ).toLowerCase();
  const selectedRfqStatus = String(selectedRfq?.status || "").toLowerCase();
  const rfqOpenForVendorAction = ["open", "issued", "active", "submitted"].includes(selectedRfqStatus);
  const isInvitationDeclined = selectedInvitationStatus === "declined";
  const isInvitationRevoked = Boolean(selectedRfq?.revoked_at || selectedInvitation?.revoked_at || selectedInvitationStatus === "revoked");
  const isInvitationQuoted = Boolean(existingQuoteForSelected || selectedInvitationStatus === "quoted");
  const canDeclineInvitation = Boolean(
    selectedRfq &&
      selectedInvitation &&
      rfqOpenForVendorAction &&
      ["invited", "viewed", ""].includes(selectedInvitationStatus) &&
      !isInvitationDeclined &&
      !isInvitationRevoked &&
      !isInvitationQuoted
  );

  // Handle Quotation Submission
  const handleSubmitQuotation = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedRfq) return;
    setIsSubmittingQuote(true);
    setQuoteSubmitError(null);
    try {
      const payload = {
        rfq_id: selectedRfq.id,
        vendor_id: storeData.id || vendorId,
        valid_until: validUntil || undefined,
        payment_terms: paymentTerms,
        delivery_timeline: deliveryTimeline || undefined,
        delivery_paise: deliveryPaise,
        other_charges_paise: otherChargesPaise,
        delivery_location: deliveryLocation || undefined,
        delivery_terms: deliveryTerms || undefined,
        notes: quoteNotes,
        items: quoteItems.map((it) => ({
          requirement_line_item_id: it.requirement_line_item_id,
          material_id: it.material_id,
          category_id: it.category_id,
          subcategory_id: it.subcategory_id,
          material_name: it.material_name,
          material_code: it.material_code,
          brand: it.brand,
          manufacturer: it.manufacturer,
          variant: it.variant,
          sku: it.sku,
          spec_notes: it.spec_notes,
          quantity: it.quantity,
          unit: it.unit,
          unit_price_paise: Math.round(it.unit_price_inr * 100),
          tax_rate_bps: it.tax_rate_bps,
          tax_source: "vendor_declared",
          tax_notes: `Standard GST ${it.tax_rate_bps / 100}%`,
          remarks: it.remarks || undefined,
        })),
      };

      const res: any = await fetchApi("/procurement/quotes", {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: JSON.stringify(payload),
      });

      setSubmittedQuoteResult(res);
      // Reload RFQs & my quotes to update quotes count
      loadRfqs(token);
      loadMyQuotes(token);
    } catch (err: any) {
      setQuoteSubmitError(err?.message || "Could not submit quotation. Please review your values and retry.");
    } finally {
      setIsSubmittingQuote(false);
    }
  };

  const handleDeclineInvitation = async () => {
    if (!selectedRfq || isDecliningInvitation || isInvitationDeclined) return;

    const confirmed = window.confirm(
      "Decline this RFQ invitation? The builder will see that you cannot quote, and this RFQ will no longer appear as an active invitation."
    );
    if (!confirmed) return;

    setIsDecliningInvitation(true);
    setInvitationActionError(null);
    try {
      await fetchApi(`/procurement/rfqs/${encodeURIComponent(selectedRfq.id)}/decline`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: JSON.stringify({}),
      });

      setSelectedRfq((prev: any) =>
        prev
          ? {
              ...prev,
              my_invitation_status: "declined",
              invitation_status: "declined",
              invited_vendors: Array.isArray(prev.invited_vendors)
                ? prev.invited_vendors.map((inv: any) =>
                    !selectedVendorId || String(inv.vendor_id || inv.id || "") === selectedVendorId
                      ? { ...inv, status: "declined" }
                      : inv
                  )
                : prev.invited_vendors,
            }
          : prev
      );

      await loadRfqs(token);
      await loadMyQuotes(token);
    } catch (err: any) {
      setInvitationActionError(err?.message || "Failed to decline invitation.");
    } finally {
      setIsDecliningInvitation(false);
    }
  };

  const handleStoreLogoFile = (file: File | null) => {
    setStoreLogoError(null);
    if (!file) return;
    if (!file.type.startsWith("image/")) {
      setStoreLogoError("Logo must be an image file (PNG, JPG, WebP or SVG).");
      return;
    }
    if (file.size > 1024 * 1024) {
      setStoreLogoError("Logo image must be 1 MB or smaller.");
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      setStoreData((prev) => ({
        ...prev,
        logo_url: typeof reader.result === "string" ? reader.result : "",
      }));
    };
    reader.onerror = () => setStoreLogoError("Could not read the selected logo image.");
    reader.readAsDataURL(file);
  };

  // Handle Store Profile Save
  const handleSaveStore = async (e: React.FormEvent) => {
    e.preventDefault();
    setIsSavingStore(true);
    setStoreSaveMessage(null);
    setStoreSaveError(null);
    const phoneDigits = storeData.phone.trim().replace(/\D/g, "");
    if (phoneDigits && (phoneDigits.length < 10 || phoneDigits.length > 15)) {
      setStoreSaveError("Enter a valid business phone number (10-15 digits).");
      setIsSavingStore(false);
      return;
    }
    if (storeData.pincode.trim() && !/^\d{6}$/.test(storeData.pincode.trim())) {
      setStoreSaveError("PIN code must be 6 digits.");
      setIsSavingStore(false);
      return;
    }
    try {
      const res: any = await fetchApi("/vendors/me", {
        method: "PUT",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: JSON.stringify({
          name: storeData.name,
          contact_person: storeData.contact_person,
          phone: storeData.phone,
          whatsapp_number: storeData.whatsapp_number || undefined,
          address: storeData.address,
          town: storeData.town,
          district: storeData.district || undefined,
          state: storeData.state || undefined,
          pincode: storeData.pincode,
          gstin: storeData.gstin || undefined,
          products_summary: storeData.products_summary,
          description: storeData.description || storeData.products_summary,
          logo_url: storeData.logo_url || undefined,
          whatsapp_opt_in: storeData.whatsapp_opt_in
        }),
      });
      const updated = res?.vendor || res;
      if (updated && updated.id) {
        setStoreData((prev) => ({
          ...prev,
          name: updated.name ?? prev.name,
          contact_person: updated.contact_person ?? prev.contact_person,
          phone: updated.phone ?? prev.phone,
          address: updated.address ?? prev.address,
          town: updated.town ?? prev.town,
          whatsapp_number: updated.whatsapp_number ?? prev.whatsapp_number,
          district: updated.district ?? prev.district,
          state: updated.state ?? prev.state,
          pincode: updated.pincode ?? prev.pincode,
          gstin: updated.gstin ?? prev.gstin,
          products_summary: updated.products_summary ?? prev.products_summary,
          description: updated.description ?? prev.description,
          logo_url: updated.logo_url ?? prev.logo_url,
          whatsapp_opt_in: updated.whatsapp_opt_in ?? prev.whatsapp_opt_in,
          is_verified: updated.is_verified ?? prev.is_verified,
          verification_status: updated.verification_status ?? prev.verification_status,
          latest_verification: updated.latest_verification ?? prev.latest_verification,
        }));
      }
      if (token) {
        await loadVendorProfile(token);
        await loadWhatsAppState(token);
      }
      setStoreSaveMessage("Store profile and catalog details saved successfully.");
    } catch (err: any) {
      setStoreSaveError(err?.message || "Could not save store profile. Please review the highlighted values and retry.");
    } finally {
      setIsSavingStore(false);
    }
  };

  const selfVerifyPhone = async (action: "send" | "verify") => {
    if (!token) return;
    setSelfBusy(true); setSelfError(""); setSelfMessage("");
    try {
      const res: any = await fetchApi("/vendors/me/phone-verification/" + action, {
        method: "POST", headers: { Authorization: "Bearer " + token },
        body: JSON.stringify(action === "verify" ? { code: selfCode } : {}),
      });
      if (res.test_only) {
        setSelfSent(false); setSelfCode(""); setSelfMessage("Local test code accepted. No real verification badge was issued.");
      } else if (res.verified) {
        setSelfSent(false); setSelfCode(""); setSelfMessage("Vendor verified.");
        await loadVendorProfile(token);
      } else {
        setSelfSent(true);
        setSelfMessage(res.debug_code ? "Local test code: " + res.debug_code : "Verification code sent to your registered mobile number.");
      }
    } catch (e: any) { setSelfError(e?.message || "Verification failed. Please retry."); }
    finally { setSelfBusy(false); }
  };

  const handleSubmitVerification = async (e: React.FormEvent) => {
    e.preventDefault();
    setVerificationError(null);
    setVerificationMessage(null);
    if (!storeData.id) {
      setVerificationError("Supplier profile is still loading. Please retry.");
      return;
    }
    if (!verificationDocUrl.trim()) {
      setVerificationError("Add a verification document URL before submitting.");
      return;
    }
    setIsSubmittingVerification(true);
    try {
      await fetchApi(`/vendors/${storeData.id}/verification`, {
        method: "POST",
        headers: token ? { Authorization: `Bearer ${token}` } : {},
        body: JSON.stringify({
          document_type: verificationDocType,
          document_url: verificationDocUrl.trim(),
          notes: verificationNotes.trim() || undefined,
        }),
      });
      setVerificationMessage("Verification documents submitted. Admin review is pending.");
      setVerificationDocUrl("");
      setVerificationNotes("");
      if (token) await loadVendorProfile(token);
    } catch (err: any) {
      setVerificationError(err?.message || "Could not submit verification documents. Please retry.");
    } finally {
      setIsSubmittingVerification(false);
    }
  };

  // WhatsApp Shareable Link
  const getWhatsAppShareLink = (rfq: any) => {
    if (!rfq) return "#";
    const appUrl = typeof window !== "undefined" ? window.location.origin : "http://localhost:3000";
    const path = rfq.vendor_form_path || `/quote/${rfq.id}`;
    const text = `*CONNECT AND BUILD RFQ NOTICE*%0A%0A*RFQ No:* ${rfq.rfq_number || rfq.id}%0A*Project:* ${rfq.project_name || "General Procurement"}%0A*Delivery Location:* ${rfq.delivery_address || "As specified in RFQ"}%0A*Items:* ${rfq.line_items_count || (rfq.items ? rfq.items.length : 1)} items requested%0A%0A👉 *Submit Quotation online:*%0A${encodeURIComponent(`${appUrl}${path}`)}`;
    return `https://wa.me/?text=${text}`;
  };

  if (authRequired) {
    return (
      <div className="portal-shell min-h-[70vh] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-5">
          <div className="w-14 h-14 bg-[#FFE1C3] text-[#2C2624] border-2 border-[#2C2624] flex items-center justify-center text-2xl font-black mx-auto shadow-[3px_3px_0px_#2C2624]">
            🚛
          </div>
          <h1 className="text-2xl font-black uppercase text-[#2C2624]">
            {authUser ? "Supplier Account Required" : "Supplier Sign In Required"}
          </h1>
          <p className="text-xs font-bold text-[#2C2624]">
            {authUser
              ? `You are currently signed in as ${authUser.email} (${authUser.org_type || authUser.role}). Sign in with a Vendor account to manage your supplier profile and RFQ quotes.`
              : "Sign in with your Supplier / Vendor account to view invited RFQs, submit rates, and manage your supplier profile."}
          </p>
          <div className="space-y-2.5">
            <Link
              href="/auth?role=vendor&mode=login&next=/portal/vendor"
              className="block w-full py-3 bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
            >
              Sign In as Supplier &rarr;
            </Link>
            <Link
              href="/auth?role=vendor&mode=register&next=/portal/vendor"
              className="block w-full py-2.5 bg-white text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624]"
            >
              Register Your Supply Store
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="portal-shell max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8 space-y-6 selection:bg-[#FEF7EC] selection:text-[#2C2624]">
      {/* Top Header Banner */}
      <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
        <div>
          <div className="inline-flex items-center gap-2 bg-[#FFE1C3] text-[#2C2624] px-3 py-1 text-xs font-black uppercase tracking-wider border-2 border-[#2C2624] mb-2 shadow-[2px_2px_0px_#2C2624]">
            <span>🚛 SUPPLIER & VENDOR WORKSPACE</span>
            <span>•</span>
            <span>INDIA B2B</span>
          </div>
          <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-[#2C2624]">
            Vendor Quotations & Store Management
          </h1>
          <p className="text-xs sm:text-sm font-bold text-[#2C2624] mt-1">
            Browse open builder RFQs, submit transparent integer-paise quotations, and manage your verified supplier store.
          </p>
        </div>

        {/* Store Profile Badge / Quick Switcher */}
        <div className={`${storeData.display_verified ? "bg-green-50 border-green-700" : "bg-[#FFE1C3] border-[#2C2624]"} border-2 p-3 shadow-[3px_3px_0px_#2C2624] text-xs`}>
          <div className="font-black text-[#2C2624] uppercase flex items-center gap-1.5">
            <span>🏪 {storeData.name}</span>
            <VendorVerificationTick verified={storeData.display_verified} />
          </div>
          <div className="text-[#2C2624] font-bold text-[11px] mt-0.5">
            📍 {storeData.town} • Phone: {storeData.phone}
          </div>
        </div>
      </div>

      {/* Main Navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b-4 border-[#2C2624] pb-3">
        <button
          onClick={() => setActiveTab("rfqs")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "rfqs"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          📥 Active RFQs & Direct Quoting ({rfqList.length})
        </button>

        <button
          onClick={() => setActiveTab("products")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "products"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          📦 My Product Listings
        </button>

        <button
          onClick={() => setActiveTab("services")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "services"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          🛠️ My Service Listings
        </button>

        <button
          onClick={() => setActiveTab("store")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "store"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          🏪 My Store Listing & Products
        </button>

        <button
          onClick={() => setActiveTab("quotes")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "quotes"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          📄 My Submitted Quotes ({myQuotes.length})
        </button>

        <button
          onClick={() => setActiveTab("orders")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "orders"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          🚚 Purchase Orders ({myOrders.length})
        </button>

        <button
          onClick={() => setActiveTab("whatsapp")}
          className={`px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition ${
            activeTab === "whatsapp"
              ? "bg-[#FFE1C3] text-[#2C2624] translate-x-[1px] translate-y-[1px]"
              : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
          }`}
        >
          💬 WhatsApp Notifications
        </button>

        <Link href="/portal/vendor/sponsorship" className="px-5 py-2.5 font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] bg-[#E1F5FD] text-[#164D69] shadow-[3px_3px_0px_#2C2624] hover:bg-white">◆ Premium & Category Bidding</Link>
      </div>

      {/* TAB 1: ACTIVE RFQS & DIRECT QUOTING */}
      {activeTab === "rfqs" && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-6 items-start">
          {/* Left Column: RFQ Feed */}
          <div className="lg:col-span-5 space-y-4">
            <div className="bg-white border-4 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624]">
              <div className="flex items-center justify-between mb-3 border-b-2 border-[#2C2624] pb-2">
                <h2 className="text-sm font-black uppercase tracking-wider text-[#2C2624]">
                  Open Requests For Quote (RFQs)
                </h2>
                <span className="text-[10px] font-black bg-[#FEF7EC] border border-[#2C2624] px-1.5 py-0.5">
                  {rfqList.length} Active
                </span>
              </div>

              <label className="mb-3 flex items-center gap-2 text-xs font-bold">
                <input type="checkbox" checked={pendingOnly} onChange={e => setPendingOnly(e.target.checked)} />
                Awaiting my quotation ({pending.length})
              </label>
              {pendingOnly && !pending.length && !isLoading && <p role="status">No pending quotations.</p>}
              {isLoading ? (
                <div className="p-6 text-center text-xs font-black text-[#2C2624] animate-pulse">
                  Loading marketplace RFQs...
                </div>
              ) : rfqList.length === 0 ? (
                <div className="p-6 bg-[#FEF7EC] border-2 border-dashed border-[#2C2624] text-center text-xs font-bold text-[#2C2624]">
                  No active RFQs available at this moment. When builders post requirements, they will appear here immediately.
                </div>
              ) : (
                <div className="space-y-3 max-h-[600px] overflow-y-auto pr-1">
                  {visibleRequests.map((rfq) => {
                    const latest = currentQuote(rfq.id);
                    const isSelected = selectedRfq?.id === rfq.id;
                    return (
                      <div
                        key={rfq.id}
                        role="button" tabIndex={0} aria-pressed={isSelected}
                        onKeyDown={e => {
                          if (e.key === "Enter" || e.key === " ") {
                            e.preventDefault();
                            selectRfqForQuoting(rfq);
                          }
                        }}
                        onClick={() => selectRfqForQuoting(rfq)}
                        className={`p-3.5 border-2 border-[#2C2624] cursor-pointer transition ${
                          isSelected
                            ? "bg-[#FFE1C3] shadow-[4px_4px_0px_#2C2624] border-[#2C2624]"
                            : "bg-white hover:bg-[#FEF7EC] shadow-[2px_2px_0px_#2C2624]"
                        }`}
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div>
                            <div className="font-mono text-xs font-black text-[#2C2624]">
                              {rfq.rfq_number || rfq.id}
                            </div>
                            <div className="text-xs font-black text-[#2C2624] mt-0.5">
                              {rfq.title || "Material Procurement"}
                            </div>
                          </div>
                          <div className="flex flex-col items-end gap-1">
                            <span className="text-[10px] uppercase font-black px-1.5 py-0.5 bg-[#FFE1C3] border border-[#2C2624] text-[#2C2624]">
                              {rfq.status}
                            </span>
                            {rfq.eligibility_mode === "all_eligible" ? (
                              <span className="text-[9px] uppercase font-black px-1.5 py-0.5 bg-[#FFE1C3] border border-[#2C2624] text-[#2C2624]">
                                {rfq.eligibility_location ? `ELIGIBLE (${rfq.eligibility_location})` : "ALL ELIGIBLE"}
                              </span>
                            ) : (
                              <span className="text-[9px] uppercase font-black px-1.5 py-0.5 bg-white border border-[#2C2624] text-[#2C2624]">
                                INVITED
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="text-[11px] font-bold text-[#2C2624] mt-2 space-y-0.5">
                          <div>{latest ? `Submitted · Revision #${latest.revision_number || 1}` : "Awaiting quotation"}</div>
                          {rfq.submission_closes_at &&
                            <div>Submission closes {new Date(rfq.submission_closes_at).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", timeZoneName: "short" })}</div>}
                          <div>📍 {rfq.delivery_address || "Delivery location in RFQ"}</div>
                          {rfq.project_name && <div>🏗️ Project: {rfq.project_name}</div>}
                          {rfq.requirement_code && (
                            <div>🔖 Requisition: <span className="font-mono">{rfq.requirement_code}</span></div>
                          )}
                        </div>

                        <div className="mt-3 flex items-center justify-between text-[11px] font-black border-t border-[#2C2624] pt-2">
                          <span className="text-[#2C2624]">📦 {rfq.line_items_count || 1} items requested</span>
                          <span className="text-[#B94D24] hover:underline">
                            {isSelected ? "● Quoting Now" : "Quote This →"}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          </div>

          {/* Right Column: Detailed RFQ Line Items & Quotation Form */}
          <div className="lg:col-span-7">
            {submittedQuoteResult ? (() => {
              const outcome = submittedQuoteResult.submission_outcome || "created";
              const isUnchanged = outcome === "unchanged";
              const isRevised = outcome === "revised";
              return (
              <div className="bg-[#FFE1C3] border-4 border-[#2C2624] p-6 sm:p-8 shadow-[4px_4px_0px_#2C2624] space-y-4 text-[#2C2624]" aria-live="polite">
                <div className="inline-block bg-[#FFE1C3] text-[#2C2624] px-2.5 py-1 text-xs font-black uppercase border border-[#2C2624]">
                  {isUnchanged ? "NO CHANGES — QUOTATION UNCHANGED" : isRevised ? "REVISION SUBMITTED SUCCESSFULLY" : "SUCCESSFUL SUBMISSION"}
                </div>
                <h2 className="text-2xl font-black uppercase text-[#7D301A]">
                  {isUnchanged ? "Existing Quote Remains Active" : isRevised ? "Revised Quotation Sent to Builder!" : "Quotation Sent to Builder!"}
                </h2>
                <div className="bg-white border-2 border-[#2C2624] p-4 space-y-2 text-xs font-bold">
                  <div>Quotation Code: <span className="font-mono font-black text-[#B94D24] text-sm">{submittedQuoteResult.quote_number}</span></div>
                  <div>Calculated Landed Value: <span className="font-black text-base">{submittedQuoteResult.total_inr}</span></div>
                  <div>Target RFQ: <span className="font-mono font-bold">{selectedRfq?.rfq_number}</span></div>
                  <div>Payment Terms: <span className="font-bold">{submittedQuoteResult.payment_terms}</span></div>
                  <div>Submission Outcome: <span className="font-black uppercase">{outcome}</span></div>
                  <div>Revision Number: <span className="font-black">#{submittedQuoteResult.revision_number || (isRevised ? 2 : 1)}</span></div>
                </div>

                <p className="text-xs font-bold text-[#2C2624]">
                  {isUnchanged
                    ? "These values match your active quotation, so no duplicate quotation was created. Your existing submission stays active for builder review."
                    : isRevised
                    ? "Your revised price breakdown is now the latest submission. Earlier revisions remain preserved in quotation history."
                    : "The requisitioning builder has received your price breakdown. Once approved, you will receive a digital Purchase Order (PO)."}
                </p>

                <div className="flex flex-wrap gap-3 pt-2">
                  <button
                    onClick={() => {
                      setSubmittedQuoteResult(null);
                      setActiveTab("quotes");
                    }}
                    className="px-5 py-2.5 bg-[#2C2624] text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#2C2624] transition"
                  >
                    View My Submitted Quotes
                  </button>
                  <button
                    onClick={() => setSubmittedQuoteResult(null)}
                    className="px-5 py-2.5 bg-white text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition"
                  >
                    {isUnchanged ? "Edit Values & Resubmit" : "Submit Another Revision"}
                  </button>
                  <a
                    href={getWhatsAppShareLink(selectedRfq)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-5 py-2.5 bg-[#B94D24] text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#FFE1C3] transition"
                  >
                    📲 Share on WhatsApp
                  </a>
                </div>
              </div>
              );
            })() : selectedRfq ? (
              <form onSubmit={handleSubmitQuotation} className="bg-white border-4 border-[#2C2624] p-6 sm:p-8 shadow-[4px_4px_0px_#2C2624] space-y-6 text-[#2C2624]">
                {/* RFQ Meta Card */}
                <div className="border-b-2 border-[#2C2624] pb-4">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="font-mono text-sm font-black text-[#B94D24]">
                      {selectedRfq.rfq_number}
                    </div>
                    <a
                      href={getWhatsAppShareLink(selectedRfq)}
                      target="_blank"
                      rel="noreferrer"
                      className="inline-flex items-center gap-1.5 px-3 py-1 bg-[#B94D24] hover:bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase border border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                      title="Share RFQ link via WhatsApp"
                    >
                      📲 Share RFQ Link
                    </a>
                  </div>

                  <h2 className="text-xl font-black uppercase tracking-tight text-[#2C2624] mt-1">
                    {selectedRfq.title}
                  </h2>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs font-bold text-[#2C2624] mt-2">
                    <div>📍 <span className="font-black text-[#2C2624]">Delivery:</span> {selectedRfq.delivery_address}</div>
                    {selectedRfq.project_name && (
                      <div>🏗️ <span className="font-black text-[#2C2624]">Project:</span> {selectedRfq.project_name}</div>
                    )}
                    {selectedRfq.requirement_code && (
                      <div>🔖 <span className="font-black text-[#2C2624]">Requisition:</span> {selectedRfq.requirement_code}</div>
                    )}
                  </div>
                </div>

                {/* Requested Line Items with REAL quantities */}
                <div>
                  <h3 className="text-xs font-black uppercase tracking-wider text-[#2C2624] mb-3">
                    Requested Materials & Quantities (Specify Unit Prices)
                  </h3>

                  {quoteItems.length === 0 ? (
                    <div className="p-4 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624]">
                      No material line items found for this RFQ.
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {quoteItems.map((item, idx) => (
                        <div key={idx} className="bg-[#FEF7EC] border-2 border-[#2C2624] p-4 shadow-[2px_2px_0px_#2C2624]">
                          <div className="flex items-start justify-between gap-2 mb-2">
                            <div>
                              <div className="font-black text-xs text-[#2C2624] uppercase">{item.material_name}</div>
                              <div className="text-[11px] font-bold text-[#2C2624]">
                                Requested Quantity: <span className="font-black text-[#2C2624]">{item.quantity} {item.unit}</span>
                              </div>
                              {(item.material_code || item.brand || item.manufacturer || item.variant || item.sku || item.spec_notes) && (
                                <div className="text-[10px] font-bold text-[#2C2624] mt-0.5">
                                  Catalogue ref: {[item.material_code, item.brand, item.manufacturer, item.variant, item.sku].filter(Boolean).join(" · ") || "Linked requirement item"}
                                  {item.spec_notes ? ` — ${item.spec_notes}` : ""}
                                </div>
                              )}
                            </div>
                            <span className="text-[10px] bg-[#FEF7EC] border border-[#2C2624] px-1.5 py-0.5 font-black">
                              ITEM #{idx + 1}
                            </span>
                          </div>

                          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 pt-2 border-t border-[#2C2624]">
                            <div>
                              <label className="block text-[10px] font-black uppercase text-[#2C2624] mb-1">
                                Unit Price (₹ INR / {item.unit}) *
                              </label>
                              <input
                                type="number"
                                required
                                min="0"
                                step="0.01"
                                aria-label={`Rate for ${item.material_name}`}
                                value={item.unit_price_inr}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  setQuoteItems(quoteItems.map((q, i) => i === idx ? { ...q, unit_price_inr: val } : q));
                                }}
                                className="w-full px-2.5 py-1.5 bg-white text-[#2C2624] font-black border-2 border-[#2C2624] text-xs shadow-[1px_1px_0px_#2C2624]"
                              />
                            </div>

                            <div>
                              <label className="block text-[10px] font-black uppercase text-[#2C2624] mb-1">
                                GST Tax Rate
                              </label>
                              <select
                                value={item.tax_rate_bps}
                                onChange={(e) => {
                                  const val = Number(e.target.value);
                                  setQuoteItems(quoteItems.map((q, i) => i === idx ? { ...q, tax_rate_bps: val } : q));
                                }}
                                className="w-full px-2.5 py-1.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] text-xs shadow-[1px_1px_0px_#2C2624]"
                              >
                                <option value={1800}>18.00% (Standard GST)</option>
                                <option value={2800}>28.00% (High GST)</option>
                                <option value={1200}>12.00% (Intermediate)</option>
                                <option value={500}>5.00% (Concessional)</option>
                                <option value={0}>0.00% (Exempt)</option>
                              </select>
                            </div>

                            <div>
                              <label className="block text-[10px] font-black uppercase text-[#2C2624] mb-1">
                                Item Total (incl. GST)
                              </label>
                              <div className="px-2.5 py-1.5 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-mono font-black text-[#2C2624]">
                                ₹{((lineBase(item) + lineTax(item)) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                              </div>
                            </div>
                          </div>

                          <div className="pt-2">
                            <label className="block text-[10px] font-black uppercase text-[#2C2624] mb-1">
                              Line Remarks / Delivery Notes (optional)
                            </label>
                            <input
                              type="text"
                              value={item.remarks || ""}
                              onChange={(e) => {
                                const val = e.target.value;
                                setQuoteItems(quoteItems.map((q, i) => i === idx ? { ...q, remarks: val } : q));
                              }}
                              placeholder="Batch, packing or delivery note for this line"
                              className="w-full px-2.5 py-1.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] text-xs shadow-[1px_1px_0px_#2C2624]"
                            />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                {/* Logistics & Payment Terms */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 border-t-2 border-[#2C2624] pt-4">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Site Delivery & Freight (₹ INR) *
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={deliveryINR}
                      onChange={(e) => setDeliveryINR(Number(e.target.value))}
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Other Charges (₹ INR)
                    </label>
                    <input
                      type="number"
                      min="0"
                      step="0.01"
                      value={otherChargesINR}
                      onChange={(e) => setOtherChargesINR(Number(e.target.value))}
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Payment Terms *
                    </label>
                    <input
                      type="text"
                      value={paymentTerms}
                      onChange={(e) => setPaymentTerms(e.target.value)}
                      placeholder="e.g. Immediate on delivery, 30 days net"
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Expected Delivery Time
                    </label>
                    <input
                      type="text"
                      value={deliveryTimeline}
                      onChange={(e) => setDeliveryTimeline(e.target.value)}
                      placeholder="e.g. 7–10 days from PO"
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Quotation Valid Until
                    </label>
                    <input
                      type="date"
                      value={validUntil}
                      onChange={(e) => setValidUntil(e.target.value)}
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Delivery Location
                    </label>
                    <input
                      type="text"
                      value={deliveryLocation}
                      onChange={(e) => setDeliveryLocation(e.target.value)}
                      placeholder="e.g. Site store, Nagercoil"
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                      Delivery Terms
                    </label>
                    <input
                      type="text"
                      value={deliveryTerms}
                      onChange={(e) => setDeliveryTerms(e.target.value)}
                      placeholder="e.g. Ex-works, FOR site, unloading included"
                      className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                    Quotation Notes / Material Warranty
                  </label>
                  <textarea
                    rows={2}
                    value={quoteNotes}
                    onChange={(e) => setQuoteNotes(e.target.value)}
                    className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                  />
                </div>

                {/* Instant Integer Paise Calculation Breakdown */}
                <div className="bg-[#FEF7EC] p-4 border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] space-y-2 text-xs font-black">
                  <div className="flex justify-between text-[#2C2624]">
                    <span className="uppercase">Material Subtotal:</span>
                    <span className="font-mono text-sm">₹{(subtotalPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex justify-between text-[#2C2624]">
                    <span className="uppercase">Calculated GST:</span>
                    <span className="font-mono text-sm">₹{(taxPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex justify-between text-[#2C2624]">
                    <span className="uppercase">Freight / Site Delivery:</span>
                    <span className="font-mono text-sm">₹{(deliveryPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex justify-between text-[#2C2624]">
                    <span className="uppercase">Other Charges:</span>
                    <span className="font-mono text-sm">₹{(otherChargesPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</span>
                  </div>
                  <div className="flex justify-between text-base font-black text-[#2C2624] border-t-2 border-[#2C2624] pt-2">
                    <span className="uppercase">Total Landed Price:</span>
                    <span className="font-mono text-[#B94D24] text-lg">
                      ₹{(totalPaise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 })}
                    </span>
                  </div>
                </div>

                {/* Existing-quote notice */}
                {existingQuoteForSelected && (
                  <div className="bg-[#FFE1C3] border-2 border-[#2C2624] p-4 text-xs font-bold text-[#2C2624] shadow-[2px_2px_0px_#2C2624]">
                    <div>
                      You already submitted quotation{" "}
                      <span className="font-mono font-black text-[#B94D24]">{existingQuoteForSelected.quote_number}</span>{" "}
                      for this RFQ. You can submit a revised quote with changed prices or terms; an identical
                      re-submission is blocked.
                    </div>
                    {selectedQuoteHistory.length > 0 && (
                      <div className="mt-2 pt-2 border-t border-[#2C2624] space-y-1">
                        <div className="text-[10px] font-black uppercase">Your quotation history for this RFQ</div>
                        {selectedQuoteHistory.map((qh: any) => (
                          <div key={qh.id} className="flex flex-wrap justify-between gap-2 font-mono text-[11px]">
                            <span>
                              Rev {qh.revision_number || 1} · {qh.quote_number} · {String(qh.status || "").toUpperCase()}
                              {qh.is_latest ? " · CURRENT" : qh.superseded_by_quote_number ? ` · SUPERSEDED BY ${qh.superseded_by_quote_number}` : ""}
                            </span>
                            <span>₹{Number(qh.total_paise || 0) / 100 ? (Number(qh.total_paise || 0) / 100).toLocaleString("en-IN", { minimumFractionDigits: 2 }) : "0.00"}</span>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {isInvitationDeclined && (
                  <div role="status" className="bg-[#FEF7EC] border-2 border-[#2C2624] p-4 text-xs font-black uppercase text-[#2C2624] shadow-[2px_2px_0px_#2C2624]">
                    You declined this RFQ invitation. Status: declined.
                  </div>
                )}

                {invitationActionError && canDeclineInvitation && (
                  <div role="alert" className="bg-white border-2 border-[#7D301A] p-4 text-xs font-black uppercase text-[#7D301A] shadow-[2px_2px_0px_#2C2624]">
                    {invitationActionError}
                  </div>
                )}

                {quoteSubmitError && (
                  <div role="alert" className="bg-white border-2 border-[#B94D24] p-4 text-xs font-black text-[#7D301A] shadow-[2px_2px_0px_#2C2624]">
                    {quoteSubmitError}
                  </div>
                )}

                {canDeclineInvitation && (
                  <div className="flex justify-end">
                    <button
                      type="button"
                      onClick={handleDeclineInvitation}
                      disabled={isDecliningInvitation}
                      className="px-5 py-2.5 bg-white text-[#7D301A] font-black uppercase text-xs border-2 border-[#7D301A] shadow-[3px_3px_0px_#2C2624] hover:bg-[#7D301A] hover:text-white transition disabled:opacity-60"
                    >
                      {isDecliningInvitation ? "Declining..." : "Decline Invitation"}
                    </button>
                  </div>
                )}

                {quoteSubmitError && (
                  <div role="alert" className="bg-white border-2 border-[#B94D24] p-4 text-xs font-black text-[#7D301A] shadow-[2px_2px_0px_#2C2624]">
                    {quoteSubmitError}
                  </div>
                )}

                {/* Action Buttons */}
                <div className="flex flex-wrap items-center justify-between gap-3 pt-2">
                  <a
                    href={getWhatsAppShareLink(selectedRfq)}
                    target="_blank"
                    rel="noreferrer"
                    className="px-4 py-3 bg-[#B94D24] hover:bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition inline-flex items-center gap-1.5"
                  >
                    📲 Share WhatsApp Quotation Link
                  </a>

                  <button
                    type="submit"
                    disabled={isSubmittingQuote || quoteItems.length === 0 || isInvitationDeclined}
                    className="px-8 py-3.5 bg-[#FFE1C3] hover:bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none transition disabled:opacity-50"
                  >
                    {isSubmittingQuote
                      ? "Submitting Quotation..."
                      : existingQuoteForSelected
                        ? "Submit Revised Quote →"
                        : "Submit Commercial Quote →"}
                  </button>
                </div>
              </form>
            ) : (
              <div className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center text-xs font-bold text-[#2C2624]">
                Please select an active RFQ from the left to view line items and submit your quote.
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 1B: VENDOR PRODUCT LISTINGS */}
      {activeTab === "products" && token && (
        <VendorCatalogManager token={token} />
      )}

      {/* TAB 1C: VENDOR SERVICE LISTINGS */}
      {activeTab === "services" && token && (
        <VendorServiceListings token={token} />
      )}

      {/* TAB 2: STORE LISTING & PROFILE MANAGEMENT */}
      {activeTab === "store" && (
        <div className="max-w-3xl mx-auto">
          <form onSubmit={handleSaveStore} className="bg-white border-4 border-[#2C2624] p-6 sm:p-8 shadow-[4px_4px_0px_#2C2624] space-y-6 text-[#2C2624]">
            <div className="border-b-2 border-[#2C2624] pb-3 flex items-center justify-between">
              <div>
                <h2 className="text-xl font-black uppercase tracking-tight text-[#2C2624]">
                  Manage Store Listing & Products
                </h2>
                <p className="text-xs font-bold text-[#2C2624] mt-0.5">
                  Update your contact phone, WhatsApp link, and list of supplied materials visible to builders across India.
                </p>
              </div>
              <span className={`text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] ${
                storeData.display_verified
                  ? "bg-green-100 text-green-800"
                  : storeData.verification_status === "rejected"
                  ? "bg-[#B94D24] text-white"
                  : "bg-white text-[#2C2624]"
              }`}>
                {storeData.display_verified
                  ? String.fromCharCode(10003) + " Verified"
                  : storeData.verification_status === "rejected"
                  ? "Verification Rejected"
                  : storeData.verification_status === "correction_requested" ? "Correction Requested" : "Pending Verification"}
              </span>
            </div>

            {storeSaveMessage && (
              <div role="status" className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-black text-[#7D301A]">
                {storeSaveMessage}
              </div>
            )}
            {storeSaveError && (
              <div role="alert" className="p-3 bg-white border-2 border-[#B94D24] text-xs font-black text-[#7D301A]">
                {storeSaveError}
              </div>
            )}
            {storeData.logo_url && (
              <div className="flex items-center gap-3">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={storeData.logo_url} alt="Store logo" className="h-16 w-16 object-contain border-2 border-[#2C2624] bg-white p-1" />
                <button
                  type="button"
                  onClick={() => setStoreData((prev) => ({ ...prev, logo_url: "" }))}
                  className="text-[11px] font-black uppercase text-[#B94D24] underline"
                >
                  Remove Logo
                </button>
              </div>
            )}

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Store / Business Name *
                </label>
                <input
                  type="text"
                  required
                  value={storeData.name}
                  onChange={(e) => setStoreData({ ...storeData, name: e.target.value })}
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Contact Person *
                </label>
                <input
                  type="text"
                  required
                  value={storeData.contact_person}
                  onChange={(e) => setStoreData({ ...storeData, contact_person: e.target.value })}
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Contact Mobile Number *
                </label>
                <input
                  type="text"
                  required
                  value={storeData.phone}
                  onChange={(e) => setStoreData({ ...storeData, phone: e.target.value })}
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  WhatsApp Business Number
                </label>
                <input
                  type="tel"
                  value={storeData.whatsapp_number}
                  onChange={(e) => setStoreData({ ...storeData, whatsapp_number: e.target.value })}
                  placeholder="WhatsApp number for RFQ notices"
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Town / Locality *
                </label>
                <input
                  type="text"
                  required
                  value={storeData.town}
                  onChange={(e) => setStoreData({ ...storeData, town: e.target.value })}
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  District *
                </label>
                <input
                  type="text"
                  required
                  value={storeData.district}
                  onChange={(e) => setStoreData({ ...storeData, district: e.target.value })}
                  placeholder="e.g. Kanyakumari"
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  PIN Code *
                </label>
                <input
                  type="text"
                  inputMode="numeric"
                  required
                  value={storeData.pincode}
                  onChange={(e) => setStoreData({ ...storeData, pincode: e.target.value })}
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs font-mono"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  GSTIN (optional)
                </label>
                <input
                  type="text"
                  value={storeData.gstin}
                  onChange={(e) => setStoreData({ ...storeData, gstin: e.target.value.toUpperCase() })}
                  placeholder="15-character GSTIN"
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs uppercase"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Yard / Warehouse Physical Address *
                </label>
                <input
                  type="text"
                  required
                  value={storeData.address}
                  onChange={(e) => setStoreData({ ...storeData, address: e.target.value })}
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Materials & Products Supplied (Catalog Summary) *
                </label>
                <textarea
                  rows={3}
                  required
                  value={storeData.products_summary}
                  onChange={(e) => setStoreData({ ...storeData, products_summary: e.target.value })}
                  placeholder="e.g. Country Bricks, Wirecut Red Bricks, Solid Blocks, Fly Ash Bricks, Cement, M-Sand, Blue Metal"
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
                <p className="text-[11px] font-bold text-[#2C2624] mt-1">
                  Builders searching for these keywords will see your supplier profile and direct RFQs to you.
                </p>
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Business Description
                </label>
                <textarea
                  rows={3}
                  value={storeData.description}
                  onChange={(e) => setStoreData({ ...storeData, description: e.target.value })}
                  placeholder="Tell builders about your business, service area, delivery capability and experience."
                  className="w-full px-3 py-2.5 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Business Logo (optional, max 1 MB)
                </label>
                <input
                  type="file"
                  accept="image/png,image/jpeg,image/webp,image/svg+xml"
                  onChange={(e) => handleStoreLogoFile(e.target.files?.[0] || null)}
                  className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] text-xs"
                />
                {storeLogoError && (
                  <p role="alert" className="mt-1 text-[11px] font-black text-[#7D301A]">{storeLogoError}</p>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2 border-t-2 border-[#2C2624] pt-4">
              <input
                type="checkbox"
                id="wa_opt"
                checked={storeData.whatsapp_opt_in}
                onChange={(e) => setStoreData({ ...storeData, whatsapp_opt_in: e.target.checked })}
                className="w-4 h-4 accent-[#B94D24] border-2 border-[#2C2624]"
              />
              <label htmlFor="wa_opt" className="text-xs font-black text-[#2C2624] cursor-pointer">
                Receive instant RFQ notices & builder procurement orders via WhatsApp (Free)
              </label>
            </div>

            {/* Subscription / Lead Token Info Notice */}
            <div className="bg-[#FFE1C3] border-2 border-[#2C2624] p-4 text-xs font-bold space-y-1">
              <div className="font-black uppercase text-[#7D301A] flex items-center gap-1.5">
                <span>⭐ Supplier Leads & Verification Program</span>
              </div>
              <p className="text-[#2C2624]">
                Zero commission on deals. We offer direct ₹10 lead tokens or monthly unlimited subscriptions for top placement across Nagercoil, Marthandam, and Thuckalay.
              </p>
            </div>

            <div className="flex justify-end pt-2">
              <button
                type="submit"
                disabled={isSavingStore}
                className="px-8 py-3 bg-[#B94D24] hover:bg-[#7D301A] text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none transition disabled:opacity-50"
              >
                {isSavingStore ? "Saving Changes..." : "Save Store Changes →"}
              </button>
            </div>
          </form>

          <div className="mt-6 bg-white border-4 border-[#2C2624] p-6 sm:p-8 shadow-[4px_4px_0px_#2C2624] space-y-4 text-[#2C2624]">
            <div className="border-b-2 border-[#2C2624] pb-3 flex items-center justify-between gap-3 flex-wrap">
              <div>
                <h3 className="text-lg font-black uppercase tracking-tight text-[#2C2624]">
                  Supplier Verification Status
                </h3>
                <p className="text-xs font-bold text-[#2C2624] mt-0.5">
                  Track admin review of your GST, trade licence or electricity bill documents.
                </p>
              </div>
              <span className={`text-[10px] font-black uppercase px-2 py-1 border-2 border-[#2C2624] ${
                storeData.business_verified
                  ? "bg-[#FFE1C3]"
                  : storeData.verification_status === "rejected"
                  ? "bg-[#B94D24] text-white"
                  : "bg-white"
              }`}>
                {storeData.business_verified
                  ? "Approved"
                  : storeData.verification_status === "rejected"
                  ? "Rejected"
                  : storeData.verification_status === "correction_requested" ? "Correction Requested" : "Pending Review"}
              </span>
            </div>

            <div className={`border-2 p-4 space-y-3 ${storeData.display_verified ? "border-green-700 bg-green-50" : "border-[#2C2624] bg-white"}`}>
              <h4 className="text-sm font-black uppercase">{storeData.display_verified ? String.fromCharCode(10003) + " Verified" : "Verify your registered phone"}</h4>
              {storeData.display_verified ? <p className="text-sm">Your listing is already verified. {storeData.phone_confirmed_by_vendor ? "Registered phone confirmed by OTP." : storeData.phone_confirmed_by_builder ? "A builder confirmed your registered phone after contacting you." : "Business verification approved."} No additional contact verification is required for the directory badge.</p> : <>
                <p className="text-sm">Receive a one-time code on your saved business mobile number. Verification is independent of WhatsApp marketing consent.</p>
                <p className="font-mono text-sm font-bold">{savedBusinessPhone || "Save your mobile number first."}</p>
                <button type="button" disabled={selfBusy || !savedBusinessPhone} onClick={() => selfVerifyPhone("send")} className="border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-2 text-xs font-black uppercase disabled:opacity-50">{selfSent ? "Resend code" : "Send verification code"}</button>
                {selfSent && <div className="flex gap-2"><input aria-label="Verification code" inputMode="numeric" maxLength={6} value={selfCode} onChange={e => setSelfCode(e.target.value)} className="w-32 border-2 border-[#2C2624] p-2" /><button type="button" disabled={selfBusy || selfCode.length !== 6} onClick={() => selfVerifyPhone("verify")} className="border-2 border-[#2C2624] px-3 py-2 text-xs font-black uppercase">Verify</button></div>}
              </>}
              {selfMessage && <p role="status" className="text-sm text-green-800">{selfMessage}</p>}
              {selfError && <p role="alert" className="text-sm text-red-700">{selfError}</p>}
            </div>
            <h4 className="text-sm font-black uppercase">Optional business document review</h4>
            {storeData.latest_verification && (
              <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-bold space-y-1">
                <div>
                  Latest submission: <span className="uppercase font-black">{storeData.latest_verification.status}</span>
                  {storeData.latest_verification.document_type ? ` • ${storeData.latest_verification.document_type}` : ""}
                </div>
                {storeData.latest_verification.created_at && (
                  <div className="text-[#2C2624]/70">
                    Submitted: {String(storeData.latest_verification.created_at).slice(0, 10)}
                  </div>
                )}
                {storeData.latest_verification.status === "correction_requested" && <div role="alert" className="text-[#7D301A] font-black">Please submit corrected evidence using the form below.</div>}
                {storeData.latest_verification.reviewer_notes && (
                  <div>Reviewer notes: {storeData.latest_verification.reviewer_notes}</div>
                )}
                {storeData.latest_verification.rejection_reason && (
                  <div role="alert" className="text-[#7D301A] font-black">
                    Rejection reason: {storeData.latest_verification.rejection_reason}
                  </div>
                )}
              </div>
            )}

            {verificationMessage && (
              <div role="status" className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-black text-[#7D301A]">
                {verificationMessage}
              </div>
            )}
            {verificationError && (
              <div role="alert" className="p-3 bg-white border-2 border-[#B94D24] text-xs font-black text-[#7D301A]">
                {verificationError}
              </div>
            )}

            <form onSubmit={handleSubmitVerification} className="space-y-3">
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                    Document Type
                  </label>
                  <select
                    value={verificationDocType}
                    onChange={(e) => setVerificationDocType(e.target.value)}
                    className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] text-xs"
                  >
                    <option value="gst_cert">GST Certificate</option>
                    <option value="trade_license">Trade Licence</option>
                    <option value="electricity_bill">Electricity Bill</option>
                    <option value="profile_claim">Business Ownership Proof</option>
                    <option value="other">Other Supporting Document</option>
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                    Document URL *
                  </label>
                  <input
                    type="url"
                    required
                    value={verificationDocUrl}
                    onChange={(e) => setVerificationDocUrl(e.target.value)}
                    placeholder="https://..."
                    className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] text-xs"
                  />
                </div>
              </div>
              <div>
                <label className="block text-xs font-black uppercase tracking-wider text-[#2C2624] mb-1">
                  Notes for Reviewer
                </label>
                <textarea
                  rows={2}
                  value={verificationNotes}
                  onChange={(e) => setVerificationNotes(e.target.value)}
                  placeholder="Optional context for admin verification"
                  className="w-full px-3 py-2 bg-white text-[#2C2624] font-bold border-2 border-[#2C2624] text-xs"
                />
              </div>
              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={isSubmittingVerification}
                  className="px-6 py-2.5 bg-[#2C2624] text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#B94D24] disabled:opacity-50"
                >
                  {isSubmittingVerification ? "Submitting..." : "Submit Verification Documents"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* TAB 3: MY SUBMITTED QUOTES */}
      {activeTab === "quotes" && (
        <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex items-center justify-between">
            <div>
              <h2 className="text-xl font-black uppercase text-[#2C2624]">My Submitted Quotations</h2>
              <p className="text-xs font-bold text-[#2C2624] mt-1">
                Live record of quotations submitted by {storeData.name || "your store"}.
              </p>
            </div>
            <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2.5 py-1">
              {myQuotes.length} Quotes
            </span>
          </div>

          {myQuotes.length === 0 ? (
            <div className="p-6 bg-[#FEF7EC] border-2 border-dashed border-[#2C2624] text-center text-xs font-bold text-[#2C2624]">
              No quotations submitted yet. Select an RFQ in the first tab to submit your first quote.
            </div>
          ) : (
            <div className="space-y-3">
              {myQuotes.map((q) => (
                <div
                  key={q.id}
                  className="p-4 border-2 border-[#2C2624] bg-[#FEF7EC] flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                >
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2 py-0.5">
                        {q.quote_number}
                      </span>
                      {q.rfq_number && (
                        <span className="font-mono text-xs font-black bg-[#B94D24] text-white px-2 py-0.5 border border-[#2C2624]">
                          {q.rfq_number}
                        </span>
                      )}
                      <span
                        className={`text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] ${
                          q.status === "awarded" ? "bg-[#FFE1C3] text-[#2C2624]" : "bg-white text-[#2C2624]"
                        }`}
                      >
                        {q.status}
                      </span>
                      {q.submission_outcome && (
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] bg-white text-[#2C2624]">
                          {q.submission_outcome}
                        </span>
                      )}
                      <span className="text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] bg-white text-[#2C2624]">
                        Revision #{q.revision_number || 1}
                      </span>
                      {q.is_latest === false && (
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] bg-[#FFE1C3] text-[#7D301A]">
                          Superseded{q.superseded_by_quote_number ? ` by ${q.superseded_by_quote_number}` : ""}
                        </span>
                      )}
                    </div>
                    <div className="text-sm font-black uppercase text-[#2C2624] mt-1">
                      {q.rfq_title || q.project_name || "RFQ Quote"}
                    </div>
                    <div className="text-[11px] font-bold text-[#2C2624]">
                      Terms: {q.payment_terms || "Standard"} &bull; Submitted:{" "}
                      {q.created_at ? q.created_at.split("T")[0] : ""}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="text-lg font-mono font-black text-[#2C2624]">{q.total_inr}</div>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {/* TAB 5: VENDOR PURCHASE ORDERS & DELIVERY SCHEDULING */}
      {activeTab === "orders" && (
        <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex items-center justify-between">
            <div>
              <h2 className="text-xl font-black uppercase text-[#2C2624]">Awarded Purchase Orders</h2>
              <p className="text-xs font-bold text-[#2C2624] mt-1">
                Acknowledge orders, schedule dispatch dates, and track invoices &amp; payments.
              </p>
            </div>
            <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2.5 py-1">
              {myOrders.length} Orders
            </span>
          </div>
          {myOrders.length === 0 ? (
            <div className="p-6 bg-[#FEF7EC] border-2 border-dashed border-[#2C2624] text-center text-xs font-bold text-[#2C2624]">
              No Purchase Orders issued to your store yet.
            </div>
          ) : (
            <div className="space-y-3">
              {myOrders.map((po) => (
                <div key={po.id} className="p-4 border-2 border-[#2C2624] bg-[#FEF7EC] flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2 py-0.5">{po.po_number}</span>
                      <span className="text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] bg-[#FEF7EC]">{po.status}</span>
                      {po.expected_delivery_date && (
                        <span className="text-[10px] font-bold uppercase text-[#2C2624]">
                          ETA: {String(po.expected_delivery_date).split("T")[0]}
                        </span>
                      )}
                    </div>
                    <div className="text-sm font-black uppercase">{po.project_name || "Construction Order"}</div>
                    <div className="text-xs font-bold text-[#2C2624]">📍 {po.delivery_address} • Value: {po.total_inr}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => setSelectedPoId(po.id)}
                    className="px-4 py-2 bg-[#B94D24] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                  >
                    Acknowledge / Invoices &rarr;
                  </button>
                </div>
              ))}
            </div>
          )}

          <div className="pt-4 border-t-2 border-[#2C2624] space-y-3">
            <div className="flex items-center justify-between gap-3">
              <div>
                <h3 className="text-lg font-black uppercase text-[#2C2624]">Procurement History</h3>
                <p className="text-xs font-bold text-[#2C2624] mt-1">
                  RFQ, quotation revisions, award, delivery, GRN, invoice and payment trail for your orders.
                </p>
              </div>
              <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2.5 py-1">
                {procurementHistory.length} Events
              </span>
            </div>
            {historyLoading ? (
              <div className="p-4 bg-[#FEF7EC] border-2 border-dashed border-[#2C2624] text-center text-xs font-bold text-[#2C2624]">
                Loading procurement history...
              </div>
            ) : historyError ? (
              <div className="p-3 bg-white border-2 border-[#B94D24] text-xs font-bold text-[#7D301A]">
                {historyError}
              </div>
            ) : procurementHistory.length === 0 ? (
              <div className="p-4 bg-[#FEF7EC] border-2 border-dashed border-[#2C2624] text-center text-xs font-bold text-[#2C2624]">
                No procurement history yet. Events will appear as orders move through award and delivery.
              </div>
            ) : (
              <div className="space-y-2">
                {procurementHistory
                  .slice()
                  .sort((a, b) => String(b.at || "").localeCompare(String(a.at || "")))
                  .map((ev, idx) => (
                    <div
                      key={`${ev.po_id || "po"}-${ev.entity_type || "event"}-${ev.entity_id || idx}-${idx}`}
                      className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC] flex flex-col sm:flex-row sm:items-center justify-between gap-2"
                    >
                      <div className="space-y-0.5">
                        <div className="text-xs font-black uppercase text-[#2C2624]">
                          {String(ev.event || "event").replace(/_/g, " ")}
                          {ev.po_number ? ` • ${ev.po_number}` : ""}
                        </div>
                        <div className="text-[11px] font-bold text-[#2C2624]/80">
                          {ev.entity_type || "record"}
                          {ev.status ? ` • ${ev.status}` : ""}
                          {ev.reason ? ` • ${ev.reason}` : ""}
                          {ev.note ? ` • ${ev.note}` : ""}
                        </div>
                      </div>
                      <div className="text-[11px] font-mono font-bold text-[#2C2624] whitespace-nowrap">
                        {ev.at ? String(ev.at).split("T")[0] : ""}
                      </div>
                    </div>
                  ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* TAB 6: WHATSAPP NOTIFICATIONS & CONSENT */}
      {activeTab === "whatsapp" && (
        <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] space-y-5">
          <div className="border-b-2 border-[#2C2624] pb-3">
            <h2 className="text-xl font-black uppercase text-[#2C2624]">WhatsApp Notifications</h2>
            <p className="text-xs font-bold text-[#2C2624] mt-1">
              Verify your number and control consent for instant RFQ &amp; purchase-order alerts.
            </p>
          </div>

          <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624]">
            Provider: <span className="font-black uppercase">{waProvider?.provider || "—"}</span>
            {waProvider?.mock ? (waProvider.configured === false ? " (not configured; real OTP unavailable)" : " (local test only)") : ""} • Consent version:{" "}
            {waProvider?.consent_text_version || "—"}
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-4">
            <div className="space-y-2">
              <label className="block text-xs font-black uppercase">Registered Business Mobile</label>
              <p className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC] text-xs font-mono font-bold">{savedBusinessPhone || "Save your business mobile in Store Profile first."}</p>
              <div className="flex items-center gap-2 text-xs font-bold">
                <VendorVerificationTick verified={storeData.display_verified} />
                {storeData.phone_confirmed_by_vendor ? "Phone ownership confirmed by OTP." :
                  storeData.phone_confirmed_by_builder ? "Phone contact confirmed by a builder (not an OTP check)." :
                  storeData.business_verified ? "Business verified; phone ownership not confirmed by OTP." :
                  "No directory verification yet."}
              </div>
              {!storeData.display_verified && <div className="flex flex-wrap gap-2">
                <button type="button" disabled={selfBusy || !savedBusinessPhone} onClick={() => selfVerifyPhone("send")} className="border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-2 text-xs font-black uppercase disabled:opacity-50">{selfSent ? "Resend code" : "Send verification code"}</button>
                {selfSent && <div className="flex gap-2"><input aria-label="Verification code" inputMode="numeric" maxLength={6} value={selfCode} onChange={e => setSelfCode(e.target.value)} className="w-32 border-2 border-[#2C2624] p-2" /><button type="button" disabled={selfBusy || selfCode.length !== 6} onClick={() => selfVerifyPhone("verify")} className="border-2 border-[#2C2624] px-3 py-2 text-xs font-black uppercase">Verify</button></div>}
              </div>}
              {selfMessage && <p role="status" className="text-sm text-green-800">{selfMessage}</p>}
              {selfError && <p role="alert" className="text-sm text-red-700">{selfError}</p>}
            </div>

            <div className="space-y-2">
              <label className="block text-xs font-black uppercase">Consent Status</label>
              <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC] text-xs font-bold uppercase">
                {waConsent === null ? "Consent status unavailable" : waConsent.granted ? "Notifications enabled" : "Notifications disabled"}
                <p className="mt-1 normal-case font-medium">Consent alone never grants a verified vendor badge.</p>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={grantWaConsent}
                  disabled={waBusy || !savedBusinessPhone}
                  className="px-4 py-2 bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                >
                  Enable Notifications
                </button>
                <button
                  type="button"
                  onClick={revokeWaConsent}
                  disabled={waBusy || !savedBusinessPhone}
                  className="px-4 py-2 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                >
                  Disable
                </button>
              </div>
            </div>
          </div>

          {waMessage && (
            <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624]">{waMessage}</div>
          )}
          {waError && (
            <div className="p-3 bg-[#B94D24] border-2 border-[#2C2624] text-xs font-bold text-[#7D301A]">{waError}</div>
          )}
        </div>
      )}

      {selectedPoId && token && (
        <PurchaseOrderDetailModal
          poId={selectedPoId}
          token={token}
          roleMode="vendor"
          onClose={() => setSelectedPoId(null)}
          onUpdated={() => {
            loadMyOrders(token);
            loadProcurementHistory(token);
          }}
        />
      )}
    </div>
  );
}
