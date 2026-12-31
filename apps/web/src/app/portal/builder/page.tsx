"use client";

import RfqSubmissionTimingControl, { submissionTimingPayload, submissionTimingLabel, validateSubmissionTiming, type RfqSubmissionTiming } from "@/components/procurement/RfqSubmissionTimingControl";

import React, { useState, useEffect, useRef } from "react";
import Link from "next/link";
import RfqCollectionWindow from "@/components/procurement/RfqCollectionWindow";
import { filterRfqHistory, formatRfqTime, isRfqSubmissionOpen, rfqDisplayStatus, rfqSubmissionTimestamp, type RfqHistoryFilter } from "@/lib/rfq-history";
import { API_BASE_URL, fetchApi } from "@/lib/api";
import BuilderProfileSummary from "./BuilderProfileSummary";
import RequirementFormView from "@/components/procurement/RequirementFormView";
import SharedRfqLinkPanel from "@/components/procurement/SharedRfqLinkPanel";
import PurchaseOrderDetailModal from "@/components/procurement/PurchaseOrderDetailModal";
import VendorInviteLinksPanel from "@/components/procurement/VendorInviteLinksPanel";

type ActiveTab = "overview" | "projects" | "requests" | "rfqs" | "pos" | "history";

interface ProjectItem {
  id: string;
  name: string;
  project_code: string;
  site_address: string;
  town: string;
  state?: string;
  pincode: string;
  budget_inr: string;
  status: string;
  requirements_count?: number;
  pos_count?: number;
  created_at: string;
}

interface DashboardMetrics {
  active_projects: number;
  purchase_requests: number;
  rfqs_awaiting: number;
  quotes_received: number;
  comparison_pending: number;
  approvals_pending: number;
  pos_issued: number;
  deliveries_pending: number;
}

interface ReqLineItemInput {
  material_id: string;
  material_name: string;
  subcategory_name: string;
  quantity: number;
  unit: string;
  spec_notes: string;
  search_query: string;
  search_results: any[];
  is_searching: boolean;
}

const CANCELLABLE_RFQ_STATUSES = new Set(["open", "issued", "active", "submitted"]);

function isRfqCancellable(status: unknown) {
  return CANCELLABLE_RFQ_STATUSES.has(String(status || "").trim().toLowerCase());
}

export default function BuilderPortalPage() {
  const [activeTab, setActiveTab] = useState<ActiveTab>("overview");
  const [token, setToken] = useState<string>("");
  const [user, setUser] = useState<any>(null);
  const [isLoggedIn, setIsLoggedIn] = useState<boolean>(false);

  // Authentication inputs
  const [email, setEmail] = useState<string>("buyer@kbuilders.in");
  const [password, setPassword] = useState<string>("Buyer@Kbuild2026");

  // Dashboard Data
  const [metrics, setMetrics] = useState<DashboardMetrics | null>(null);
  const [projects, setProjects] = useState<ProjectItem[]>([]);
  const [requirements, setRequirements] = useState<any[]>([]);
  const [rfqs, setRfqs] = useState<any[]>([]);
  const [rfqFilter, setRfqFilter] = useState<RfqHistoryFilter>("all");
  const [rfqQuery, setRfqQuery] = useState("");
  const [rfqLoadError, setRfqLoadError] = useState<string | null>(null);
  const [rfqNow, setRfqNow] = useState(Date.now);
  const activeRfqs = filterRfqHistory(rfqs, "active", "", rfqNow);
  const historicalRfqs = filterRfqHistory(rfqs, "history", "", rfqNow);
  const visibleRfqs = filterRfqHistory(rfqs, rfqFilter, rfqQuery, rfqNow);
  useEffect(() => {
    const timer = window.setInterval(() => setRfqNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const [pos, setPos] = useState<any[]>([]);
  const [recentActivity, setRecentActivity] = useState<any[]>([]);
  const [loading, setLoading] = useState<boolean>(true);

  // Selected Project for Detail Modal/View
  const [selectedProject, setSelectedProject] = useState<any>(null);
  const [loadingProjectDetail, setLoadingProjectDetail] = useState<boolean>(false);
  const [selectedPoId, setSelectedPoId] = useState<string | null>(null);

  // Procurement history & audit trail
  const [historyData, setHistoryData] = useState<any>(null);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [historyQuery, setHistoryQuery] = useState<string>("");
  const [historyStatus, setHistoryStatus] = useState<string>("");
  const [expandedHistoryPoId, setExpandedHistoryPoId] = useState<string | null>(null);
  const [historyError, setHistoryError] = useState<string | null>(null);

  // Create Project Form
  const [showCreateProject, setShowCreateProject] = useState<boolean>(false);
  const [newProjectName, setNewProjectName] = useState<string>("");
  const [newSiteAddress, setNewSiteAddress] = useState<string>("");
  const [newTown, setNewTown] = useState<string>("Nagercoil");
  const [newPincode, setNewPincode] = useState<string>("629001");
  const [newBudgetINR, setNewBudgetINR] = useState<string>("2500000");
  const [createProjectError, setCreateProjectError] = useState<string | null>(null);
  const [isCreatingProject, setIsCreatingProject] = useState<boolean>(false);

  // Create Purchase Requirement Form
  const [showCreateRequirement, setShowCreateRequirement] = useState<boolean>(false);
  const [reqProjectId, setReqProjectId] = useState<string>("");
  const [reqTitle, setReqTitle] = useState<string>("");
  const [reqDeliveryAddress, setReqDeliveryAddress] = useState<string>("");
  const [reqDeliveryDate, setReqDeliveryDate] = useState<string>("");
  const [reqItems, setReqItems] = useState<ReqLineItemInput[]>([
    {
      material_id: "",
      material_name: "",
      subcategory_name: "General",
      quantity: 100,
      unit: "Bags",
      spec_notes: "",
      search_query: "",
      search_results: [],
      is_searching: false,
    }
  ]);
  const [createReqError, setCreateReqError] = useState<string | null>(null);
  const [isCreatingReq, setIsCreatingReq] = useState<boolean>(false);

  // Selected Requirement for Detail View
  const [selectedRequirement, setSelectedRequirement] = useState<any>(null);
  const [loadingReqDetail, setLoadingReqDetail] = useState<boolean>(false);

  // Amal Webhook / Import Modal
  const [showAmalModal, setShowAmalModal] = useState<boolean>(false);
  const [amalIndentId, setAmalIndentId] = useState<string>("");
  const [amalProjectCode, setAmalProjectCode] = useState<string>("");
  const [amalTitle, setAmalTitle] = useState<string>("");
  const [amalSiteAddress, setAmalSiteAddress] = useState<string>("");
  const [amalDeliveryDate, setAmalDeliveryDate] = useState<string>("");
  const [amalItems, setAmalItems] = useState<Array<{
    material_name: string;
    category_hint: string;
    quantity: number;
    unit: string;
    spec: string;
  }>>([
    { material_name: "UltraTech Super Cement", category_hint: "Cement & Aggregates", quantity: 250, unit: "Bags", spec: "IS 12269 grade 53 OPC" },
    { material_name: "Fe550D TMT Steel 16mm", category_hint: "Steel & Structural", quantity: 5, unit: "Tonnes", spec: "Primary steel with test cert" }
  ]);
  const [amalImportError, setAmalImportError] = useState<string | null>(null);
  const [isImportingAmal, setIsImportingAmal] = useState<boolean>(false);

  // Quick Action Notification
  const [actionNotice, setActionNotice] = useState<string | null>(null);
  const [createdRfqForShare,setCreatedRfqForShare] = useState<string | null>(null);
  const displayedShareRfq = rfqs.find((row) => row.id === createdRfqForShare);
  const [copiedReqId, setCopiedReqId] = useState<string | null>(null);
  const [prefillApplied, setPrefillApplied] = useState<boolean>(false);

  // --- Phase 4 RFQ Creation & Detail State ---
  const [showCreateRfqModal, setShowCreateRfqModal] = useState<boolean>(false);
  const [rfqRequirement, setRfqRequirement] = useState<any>(null);
  const [rfqStep, setRfqStep] = useState<number>(1); // 1: Select Items, 2: Details & Vendors, 3: Review & Submit
  const [selectedLineItemIds, setSelectedLineItemIds] = useState<string[]>([]);
  const [rfqTitle, setRfqTitle] = useState<string>("");
  const [rfqSubmissionMode, setRfqSubmissionMode] = useState<RfqSubmissionTiming>("24");
  const [rfqCustomClosing, setRfqCustomClosing] = useState("");
  const [rfqDeliveryAddress, setRfqDeliveryAddress] = useState<string>("");
  const [rfqInstructions, setRfqInstructions] = useState<string>("");
  const [matchedVendors, setMatchedVendors] = useState<any[]>([]);
  const [selectedVendorIds, setSelectedVendorIds] = useState<string[]>([]);
  const [isLoadingMatches, setIsLoadingMatches] = useState<boolean>(false);
  const [isSubmittingRfq, setIsSubmittingRfq] = useState<boolean>(false);
  const [rfqError, setRfqError] = useState<string | null>(null);

  // Selected RFQ Detail View Modal
  const [selectedRfqDetail, setSelectedRfqDetail] = useState<any>(null);
  const [isLoadingRfqDetail, setIsLoadingRfqDetail] = useState<boolean>(false);
  const [cancellingRfqId, setCancellingRfqId] = useState<string | null>(null);
  const [rfqActionError, setRfqActionError] = useState<string | null>(null);

  useEffect(() => {
    const storedToken = localStorage.getItem("nb_token");
    const storedUser = localStorage.getItem("nb_user");
    if (storedToken && storedUser) {
      let parsedUser: any = null;
      try {
        parsedUser = JSON.parse(storedUser);
      } catch {
        parsedUser = null;
      }
      const isVendorUser =
        parsedUser &&
        (parsedUser.org_type === "vendor" || parsedUser.role === "vendor_admin" || parsedUser.role === "vendor");
      if (isVendorUser) {
        window.location.replace("/portal/vendor");
        return;
      }
      setToken(storedToken);
      setUser(parsedUser);
      setIsLoggedIn(true);
      loadDashboardData(storedToken);
    } else {
      setIsLoggedIn(false);
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isLoggedIn || loading || prefillApplied) return;
    const params = new URLSearchParams(window.location.search);
    const rfqView = params.get("rfqs");
    if (rfqView === "history" || rfqView === "active" || rfqView === "all") {
      setPrefillApplied(true);
      setActiveTab("rfqs");
      setRfqFilter(rfqView);
      return;
    }
    const openPo = params.get("open_po");
    if (openPo && pos.some((po) => po.id === openPo)) {
      setPrefillApplied(true);
      setActiveTab("pos");
      setSelectedPoId(openPo);
      window.history.replaceState({}, "", "/portal/builder");
      return;
    }
    const service = params.get("rfq_service");
    const openCart = params.get("cart") === "1";
    const materialId = params.get("material_id");
    const materialName = params.get("material_name");

    let items: ReqLineItemInput[] = [];

    if (service) {
      items = [
        {
          material_id: "",
          material_name: service,
          subcategory_name: service,
          quantity: 1,
          unit: "Unit",
          spec_notes: "Service quote request",
          search_query: service,
          search_results: [],
          is_searching: false,
        },
      ];
    } else if (openCart) {
      try {
        const cart = JSON.parse(localStorage.getItem("nb_requisition_cart") || "[]");
        items = (Array.isArray(cart) ? cart : []).map((c: any) => ({
          material_id: c.material_id || "",
          material_name: c.material_name || "",
          subcategory_name: c.subcategory_name || "General",
          quantity: Number(c.quantity) || 1,
          unit: c.unit || "Unit",
          spec_notes: "",
          search_query: c.material_name || "",
          search_results: [],
          is_searching: false,
        }));
      } catch {
        items = [];
      }
    } else if (materialName || materialId) {
      items = [
        {
          material_id: materialId || "",
          material_name: materialName || "",
          subcategory_name: "General",
          quantity: 1,
          unit: "Unit",
          spec_notes: "",
          search_query: materialName || "",
          search_results: [],
          is_searching: false,
        },
      ];
    }

    setPrefillApplied(true);
    if (items.length === 0) return;

    setReqItems(items);
    setReqTitle(
      service
        ? `Service Quote: ${service}`
        : items.length > 1
        ? "Requisition Cart Request"
        : `Requirement for ${items[0].material_name}`
    );
    if (projects.length > 0) setReqDeliveryAddress(projects[0].site_address);
    if (openCart) {
      localStorage.removeItem("nb_requisition_cart");
      setActionNotice("Requisition cart loaded into a new purchase requirement.");
      setTimeout(() => setActionNotice(null), 5000);
    }
    setShowCreateRequirement(true);
    window.history.replaceState({}, "", "/portal/builder");
  }, [isLoggedIn, loading, prefillApplied, projects, reqDeliveryAddress, pos]);

  const performLogin = async (loginEmail: string, loginPass: string) => {
    setLoading(true);
    try {
      const formData = new URLSearchParams();
      formData.append("username", loginEmail);
      formData.append("password", loginPass);

      const res: any = await fetchApi("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData.toString(),
      });
      const data = res;
      localStorage.setItem("nb_token", data.access_token);
      localStorage.setItem("nb_user", JSON.stringify(data));
      setToken(data.access_token);
      setUser(data);
      setIsLoggedIn(true);
      loadDashboardData(data.access_token);
    } catch (err: any) {
      console.error("Login error:", err);
      setLoading(false);
    }
  };

  const dashboardLoadGeneration = useRef(0);
  const loadDashboardData = async (jwtToken: string, scope: "all" | "rfq" = "all") => {
    const generation = ++dashboardLoadGeneration.current;
    const current = () => generation === dashboardLoadGeneration.current;
    setLoading(true);
    const authHeaders = { Authorization: `Bearer ${jwtToken}` };
    setRfqLoadError(null);
    const load = (endpoint: string, apply: (data: any) => void, rfq = false) =>
      fetchApi<any>(endpoint, { headers: authHeaders, cache: "no-store" })
        .then(data => { if (current()) apply(data); })
        .catch(err => {
          if (!current()) return;
          if (rfq) setRfqLoadError(err?.message || "Could not load RFQs.");
          else console.error("Error loading builder dashboard section:", endpoint, err);
        });
    const requests = [
      load("/procurement/rfqs", rows => {
        if (!Array.isArray(rows)) throw new Error("Invalid RFQ history response.");
        setRfqs(rows);
      }, true),
      load("/procurement/builder/metrics", data => {
        setMetrics(data.metrics);
        setRecentActivity(data.recent_activity || []);
      }),
      load("/procurement/requirements", setRequirements),
    ];
    if (scope === "all") {
      requests.push(load("/projects", projData => {
        setProjects(projData);
        if (projData.length > 0 && !reqProjectId) {
          setReqProjectId(prev => prev || projData[0].id);
          setReqDeliveryAddress(prev => prev || projData[0].site_address);
          setAmalProjectCode(projData[0].project_code);
          setAmalSiteAddress(projData[0].site_address);
        }
      }));
      requests.push(load("/procurement/purchase-orders", setPos));
    }
    await Promise.all(requests);
    if (current()) {
      setRfqNow(Date.now());
      setLoading(false);
    }
  };

  const loadProcurementHistory = async (jwtToken: string, q: string, status: string) => {
    setHistoryLoading(true);
    setHistoryError(null);
    try {
      const params = new URLSearchParams();
      params.set("limit", "100");
      if (q.trim()) params.set("q", q.trim());
      if (status) params.set("status", status);
      const data: any = await fetchApi(`/procurement/history?${params.toString()}`, {
        headers: { Authorization: `Bearer ${jwtToken}` },
      });
      setHistoryData(data);
    } catch (err: any) {
      setHistoryError(err.message || "Could not load procurement history.");
    } finally {
      setHistoryLoading(false);
    }
  };

  useEffect(() => {
    if (activeTab === "history" && token) {
      loadProcurementHistory(token, historyQuery, historyStatus);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, token, historyQuery, historyStatus]);

  const handleCreateProject = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateProjectError(null);
    if (!newProjectName.trim() || !newSiteAddress.trim()) {
      setCreateProjectError("Project name and site address are required.");
      return;
    }

    setIsCreatingProject(true);
    try {
      const budgetPaise = Math.round(parseFloat(newBudgetINR || "0") * 100);
      const res: any = await fetchApi("/projects", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          name: newProjectName.trim(),
          site_address: newSiteAddress.trim(),
          town: newTown.trim(),
          pincode: newPincode.trim(),
          budget_paise: budgetPaise,
        }),
      });

      setShowCreateProject(false);
      setNewProjectName("");
      setNewSiteAddress("");
      setActionNotice(`Project "${res.name}" created with Permanent Reference: ${res.project_code}`);
      loadDashboardData(token);
      setTimeout(() => setActionNotice(null), 5000);
    } catch (err: any) {
      setCreateProjectError(err.message || "Failed to create project.");
    } finally {
      setIsCreatingProject(false);
    }
  };

  const openProjectDetail = async (projectId: string) => {
    setLoadingProjectDetail(true);
    setSelectedProject(null);
    try {
      const pDetail = await fetchApi(`/projects/${projectId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setSelectedProject(pDetail);
    } catch (err) {
      console.error("Error fetching project detail:", err);
    } finally {
      setLoadingProjectDetail(false);
    }
  };

  const openRequirementDetail = async (reqId: string) => {
    setLoadingReqDetail(true);
    setSelectedRequirement(null);
    try {
      const detail: any = await fetchApi(`/procurement/requirements/${reqId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setSelectedRequirement(detail);
    } catch (err: any) {
      console.error("Error fetching requirement detail:", err);
    } finally {
      setLoadingReqDetail(false);
    }
  };

  // Keep RFQ filters bookmarkable, including after a page reload. Clear this
  // query when navigating to another builder dashboard tab.
  useEffect(() => {
    if (!prefillApplied && activeTab !== "rfqs") return;
    const url = new URL(window.location.href);
    if (activeTab === "rfqs") url.searchParams.set("rfqs", rfqFilter);
    else if (url.searchParams.has("rfqs")) url.searchParams.delete("rfqs");
    else return;
    window.history.replaceState({}, "", url.pathname + url.search + url.hash);
  }, [activeTab, rfqFilter, prefillApplied]);

  // Phase 4: Open Create RFQ Workflow from a Requirement
  const openCreateRfqModal = (req: any) => {
    setRfqRequirement(req);
    setRfqStep(1);
    setRfqError(null);
    setRfqTitle(`RFQ for ${req.title || "Materials"}`);
    setRfqDeliveryAddress(req.delivery_address || "");
    setRfqSubmissionMode("24");
    setRfqCustomClosing("");
    setRfqInstructions("Please provide all-inclusive pricing (material + standard GST + delivery to site). Specify valid period.");

    // Default select line items that are NOT in an active RFQ
    const availableItemIds = (req.items || [])
      .filter((it: any) => !it.is_in_active_rfq)
      .map((it: any) => it.id);
    setSelectedLineItemIds(availableItemIds);
    setMatchedVendors([]);
    setSelectedVendorIds([]);
    setShowCreateRfqModal(true);
  };

  const handleFetchVendorMatches = async () => {
    if (selectedLineItemIds.length === 0) {
      setRfqError("Select at least one material line item to proceed.");
      return;
    }
    setRfqError(null);
    setIsLoadingMatches(true);
    try {
      const res: any = await fetchApi(`/procurement/requirements/${rfqRequirement.id}/match-vendors`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ line_item_ids: selectedLineItemIds }),
      });
      setMatchedVendors(res.vendors || []);
      // Matching is a suggestion only; the builder must explicitly select suppliers to invite.
      setSelectedVendorIds([]);
      setRfqStep(2);
    } catch (err: any) {
      setRfqError(err.message || "Failed to match suppliers for selected items.");
    } finally {
      setIsLoadingMatches(false);
    }
  };

  const handleSubmitRfq = async () => {
    if (selectedLineItemIds.length === 0) {
      setRfqError("At least one line item must be selected.");
      return;
    }
    setRfqError(null);
    setIsSubmittingRfq(true);
    try {
      validateSubmissionTiming(rfqSubmissionMode, rfqCustomClosing, rfqRequirement.delivery_date);
      const payload = {
        requirement_id: rfqRequirement.id,
        line_item_ids: selectedLineItemIds,
        title: rfqTitle.trim() || undefined,
        ...submissionTimingPayload(rfqSubmissionMode, rfqCustomClosing),
        delivery_address: rfqDeliveryAddress.trim() || undefined,
        instructions: rfqInstructions.trim() || undefined,
        vendor_ids: selectedVendorIds,
      };

      const res: any = await fetchApi("/procurement/rfqs", {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });

      setShowCreateRfqModal(false);
      setActionNotice(`RFQ Reference ${res.rfq_number} created with ${res.line_items_count} line items & ${res.invited_vendors_count} suppliers invited!`);
      loadDashboardData(token);
      setActiveTab("rfqs");
      setTimeout(() => setActionNotice(null), 6000);
    } catch (err: any) {
      setRfqError(err.message || "Failed to create RFQ.");
    } finally {
      setIsSubmittingRfq(false);
    }
  };

  const openRfqDetail = async (rfqId: string) => {
    setIsLoadingRfqDetail(true);
    setSelectedRfqDetail(null);
    setRfqActionError(null);
    try {
      const detail: any = await fetchApi(`/procurement/rfqs/${rfqId}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setSelectedRfqDetail(detail);
    } catch (err: any) {
      setRfqActionError(err?.message || "Could not load RFQ details. Please retry.");
    } finally {
      setIsLoadingRfqDetail(false);
    }
  };

  const handleCancelRfq = async (rfqId: string) => {
    if (!rfqId || cancellingRfqId) return;

    const current = selectedRfqDetail?.id === rfqId ? selectedRfqDetail : rfqs.find((r) => r.id === rfqId);
    if (!isRfqCancellable(current?.status) || !isRfqSubmissionOpen(current)) {
      setRfqActionError("Only open RFQs before award can be cancelled.");
      return;
    }

    const confirmed = window.confirm(
      "Cancel this RFQ? Vendors will no longer be able to quote, and selected line items will be released. This cannot be undone."
    );
    if (!confirmed) return;

    setCancellingRfqId(rfqId);
    setRfqActionError(null);
    try {
      const res: any = await fetchApi(`/procurement/rfqs/${encodeURIComponent(rfqId)}/cancel`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      });

      setActionNotice(`RFQ ${res?.rfq_number || rfqId} cancelled.`);
      setTimeout(() => setActionNotice(null), 6000);
      setSelectedRfqDetail((prev: any) =>
        prev && prev.id === rfqId ? { ...prev, status: "cancelled" } : prev
      );
      await loadDashboardData(token);
    } catch (err: any) {
      const message = err?.message || "Failed to cancel RFQ.";
      setRfqActionError(message);
    } finally {
      setCancellingRfqId(null);
    }
  };

  // Live Material Search for Dynamic Rows
  const handleMaterialSearch = async (index: number, query: string) => {
    const updated = [...reqItems];
    updated[index].search_query = query;
    updated[index].material_name = query;
    setReqItems(updated);

    if (query.trim().length < 2) {
      updated[index].search_results = [];
      setReqItems([...updated]);
      return;
    }

    updated[index].is_searching = true;
    try {
      const res: any = await fetchApi(`/catalogue/materials?q=${encodeURIComponent(query)}&limit=8`);
      updated[index].search_results = res.items || [];
    } catch (err) {
      console.error("Material search error:", err);
      updated[index].search_results = [];
    } finally {
      updated[index].is_searching = false;
      setReqItems([...updated]);
    }
  };

  const handleSelectMaterial = (index: number, mat: any) => {
    const updated = [...reqItems];
    updated[index].material_id = mat.id;
    updated[index].material_name = mat.name;
    updated[index].subcategory_name = mat.subcategory_name || "General";
    updated[index].unit = mat.unit || updated[index].unit || "Unit";
    updated[index].search_query = mat.name;
    updated[index].search_results = [];
    if (mat.spec && !updated[index].spec_notes) {
      updated[index].spec_notes = mat.spec;
    }
    setReqItems(updated);
  };

  const addRequirementRow = () => {
    setReqItems([
      ...reqItems,
      {
        material_id: "",
        material_name: "",
        subcategory_name: "General",
        quantity: 50,
        unit: "Nos",
        spec_notes: "",
        search_query: "",
        search_results: [],
        is_searching: false,
      }
    ]);
  };

  const removeRequirementRow = (index: number) => {
    if (reqItems.length <= 1) return;
    setReqItems(reqItems.filter((_, i) => i !== index));
  };

  const handleCreateRequirement = async (e: React.FormEvent) => {
    e.preventDefault();
    setCreateReqError(null);

    if (!reqTitle.trim()) {
      setCreateReqError("Requirement title is required.");
      return;
    }
    if (!reqDeliveryAddress.trim()) {
      setCreateReqError("Delivery site address is required.");
      return;
    }
    if (reqItems.length === 0) {
      setCreateReqError("Add at least one material line item.");
      return;
    }

    for (let i = 0; i < reqItems.length; i++) {
      const it = reqItems[i];
      if (!it.material_name.trim()) {
        setCreateReqError(`Line item #${i + 1}: Material name is required.`);
        return;
      }
      if (it.quantity <= 0) {
        setCreateReqError(`Line item #${i + 1}: Quantity must be greater than zero.`);
        return;
      }
      if (!it.unit.trim()) {
        setCreateReqError(`Line item #${i + 1}: Unit is required.`);
        return;
      }
    }

    setIsCreatingReq(true);
    try {
      const payload = {
        project_id: reqProjectId ? reqProjectId.trim() : null,
        title: reqTitle.trim(),
        delivery_address: reqDeliveryAddress.trim(),
        delivery_date: reqDeliveryDate || null,
        items: reqItems.map((it) => ({
          material_id: it.material_id || null,
          material_name: it.material_name.trim(),
          subcategory_name: it.subcategory_name.trim() || "General",
          quantity: Number(it.quantity),
          unit: it.unit.trim(),
          spec_notes: it.spec_notes.trim() || null,
        })),
      };

      const res: any = await fetchApi("/procurement/requirements", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });

      setShowCreateRequirement(false);
      setReqTitle("");
      setReqDeliveryDate("");
      setReqItems([
        {
          material_id: "",
          material_name: "",
          subcategory_name: "General",
          quantity: 100,
          unit: "Bags",
          spec_notes: "",
          search_query: "",
          search_results: [],
          is_searching: false,
        }
      ]);

      setActionNotice(`Requirement "${res.title}" created with Permanent ID: ${res.requirement_code}`);
      loadDashboardData(token);
      setActiveTab("requests");
      setTimeout(() => setActionNotice(null), 5000);
    } catch (err: any) {
      setCreateReqError(err.message || "Failed to create requirement.");
    } finally {
      setIsCreatingReq(false);
    }
  };

  const handleAmalImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setAmalImportError(null);
    if (!amalIndentId.trim() || !amalProjectCode.trim() || !amalTitle.trim() || !amalSiteAddress.trim()) {
      setAmalImportError("All header fields are required.");
      return;
    }

    setIsImportingAmal(true);
    try {
      const payload = {
        external_indent_id: amalIndentId.trim(),
        project_code: amalProjectCode.trim(),
        title: amalTitle.trim(),
        site_address: amalSiteAddress.trim(),
        delivery_date: amalDeliveryDate || null,
        items: amalItems.map((it) => ({
          material_name: it.material_name.trim(),
          category_hint: it.category_hint.trim(),
          quantity: Number(it.quantity),
          unit: it.unit.trim(),
          spec: it.spec.trim() || null,
        })),
      };

      const data: any = await fetchApi("/amal/webhook/indent", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(payload),
      });

      setShowAmalModal(false);
      setAmalIndentId("");
      setAmalTitle("");
      setActionNotice(`Amal Indent "${payload.external_indent_id}" ingested with Canonical Reference: ${data.requirement_code || data.requirement_id}`);
      loadDashboardData(token);
      setActiveTab("requests");
      setTimeout(() => setActionNotice(null), 5000);
    } catch (err: any) {
      setAmalImportError(err.message || "Failed to ingest Amal indent.");
    } finally {
      setIsImportingAmal(false);
    }
  };

  const towns = [
    "Coimbatore",
    "Chennai",
    "Bengaluru",
    "Hyderabad",
    "Kochi",
    "Madurai",
    "Mumbai",
    "Pune",
    "Delhi NCR",
  ];

  if (!isLoggedIn && !loading) {
    return (
      <div className="portal-shell min-h-[75vh] flex items-center justify-center p-6">
        <div className="max-w-md w-full bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-6">
          <div className="w-16 h-16 bg-[#B94D24] text-white border-2 border-[#2C2624] flex items-center justify-center text-3xl font-black mx-auto shadow-[3px_3px_0px_#2C2624]">
            🔒
          </div>
          <div className="space-y-2">
            <h2 className="text-2xl font-black uppercase text-[#2C2624]">Sign In Required</h2>
            <p className="text-xs font-bold text-[#2C2624] leading-relaxed">
              Post Requirement, Digital RFQ Dispatch, and Purchase Management are protected builder features. Please sign in or register to access this procurement workspace.
            </p>
          </div>
          <div className="space-y-3 pt-2">
            <Link
              href="/auth?role=builder&mode=login"
              className="block w-full py-3 bg-[#B94D24] hover:bg-[#7D301A] text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition"
            >
              Sign In as Builder →
            </Link>
            <Link
              href="/auth?role=builder&mode=register"
              className="block w-full py-2.5 bg-white hover:bg-[#FEF7EC] text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition"
            >
              New Builder? Create Account
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="portal-shell min-h-screen font-sans selection:bg-[#FEF7EC] selection:text-[#2C2624] pb-16">
      {/* Top Banner / Org Context Bar */}
      <div className="bg-white border-b-4 border-[#2C2624] px-4 sm:px-8 py-3">
        <div className="max-w-7xl mx-auto flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="bg-[#B94D24] text-white font-black px-3 py-1 border-2 border-[#2C2624] uppercase text-xs sm:text-sm tracking-wider shadow-[2px_2px_0px_#2C2624]">
              BUILDER PORTAL
            </span>
            <span className="text-xs font-black uppercase tracking-tight text-[#2C2624]">
              ORGANIZATION: {user?.org_name || "Builder Organization"}
            </span>
          </div>

          {/* Navigation Tabs */}
          <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
            <button
              onClick={() => setActiveTab("overview")}
              className={`px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] transition ${
                activeTab === "overview"
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#B94D24]"
              }`}
            >
              Dashboard
            </button>
            <button
              onClick={() => setActiveTab("projects")}
              className={`px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] transition ${
                activeTab === "projects"
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#B94D24]"
              }`}
            >
              Projects ({projects.length})
            </button>
            <button
              onClick={() => setActiveTab("requests")}
              className={`px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] transition ${
                activeTab === "requests"
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#B94D24]"
              }`}
            >
              Requests ({requirements.length})
            </button>
            <button
              onClick={() => setActiveTab("rfqs")}
              className={`px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] transition ${
                activeTab === "rfqs"
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#B94D24]"
              }`}
            >
              RFQs ({rfqs.length})
            </button>
            <Link href="/vendors/featured" className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#286A8F] bg-[#E1F5FD] text-[#164D69] hover:bg-white transition">◆ Featured Suppliers</Link>
            <Link
              href="/portal/builder/approvals"
              className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-white text-[#2C2624] hover:bg-[#B94D24] transition"
            >
              Approvals
            </Link>
            <button
              onClick={() => setActiveTab("pos")}
              className={`px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] transition ${
                activeTab === "pos"
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#B94D24]"
              }`}
            >
              Purchase Orders ({pos.length})
            </button>
            <button
              onClick={() => setActiveTab("history")}
              className={`px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] transition ${
                activeTab === "history"
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#B94D24]"
              }`}
            >
              Procurement History
            </button>
            <Link
              href="/portal/builder/ledger"
              className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-white text-[#2C2624] hover:bg-[#FFE1C3] transition"
            >
              Procurement Ledger
            </Link>
            <Link
              href="/portal/builder/integrations"
              className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-[#FFE1C3] text-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
            >
              ⚙️ API &amp; Webhooks
            </Link>
            <Link
              href="/portal/builder/favourites"
              className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-white text-[#2C2624] hover:bg-[#FFE1C3] transition"
            >
              Favourites
            </Link>
            <Link
              href="/portal/builder/profile"
              className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-white text-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
            >
              👤 Profile
            </Link>
          </div>
        </div>
      </div>

      {createdRfqForShare && (!displayedShareRfq || isRfqSubmissionOpen(displayedShareRfq, rfqNow)) && <div className="max-w-7xl mx-auto px-4 py-4 space-y-2">
        <SharedRfqLinkPanel key={createdRfqForShare} rfqId={createdRfqForShare} token={token} />
        <button type="button" onClick={()=>setCreatedRfqForShare(null)} className="text-xs font-bold underline">Dismiss share panel</button>
      </div>}
      {/* Action Notification Banner */}
      {actionNotice && (
        <div className="bg-white border-b-4 border-[#2C2624] px-4 py-2.5 shadow-[0px_4px_0px_#2C2624]">
          <div className="max-w-7xl mx-auto flex justify-between items-center text-xs font-black uppercase">
            <span>&check; {actionNotice}</span>
            <button
              onClick={() => setActionNotice(null)}
              className="bg-[#2C2624] text-white px-2 py-0.5 border border-[#2C2624] hover:bg-[#B94D24] hover:text-white"
            >
              DISMISS
            </button>
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <main className="max-w-7xl mx-auto px-4 sm:px-8 pt-8 pb-16">
        {/* ========================================================
            TAB 1: OVERVIEW COMMAND CENTER
           ======================================================== */}
        {activeTab === "overview" && (
          <div className="space-y-8">
            <BuilderProfileSummary />
            {/* Header & Quick Action Bar */}
            <div className="flex flex-col md:flex-row justify-between items-start md:items-end gap-4 border-b-4 border-[#2C2624] pb-6">
              <div>
                <h1 className="text-3xl sm:text-4xl font-black uppercase tracking-tight text-[#2C2624]">
                  Procurement Command Center
                </h1>
                <p className="text-xs sm:text-sm font-bold uppercase text-[#2C2624]/70 mt-1">
                  Nationwide procurement workspace &bull; Requirements, RFQs, Quotations &amp; Purchase Orders
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-3">
                <Link
                  href="/post-requirement"
                  className="px-4 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                >
                  + Post Requirement
                </Link>
                <button
                  type="button"
                  onClick={() => setShowCreateProject(true)}
                  className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#FFE1C3] transition"
                >
                  + Create Project
                </button>
                <Link
                  href="/catalogue"
                  className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#B94D24] transition"
                >
                  Materials Catalogue
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    if (projects.length > 0) {
                      setAmalProjectCode(projects[0].project_code);
                      setAmalSiteAddress(projects[0].site_address);
                    }
                    setAmalIndentId(`IND-AMAL-${Math.floor(1000 + Math.random() * 9000)}`);
                    setAmalTitle("Phase 1 Structural Concrete & Masonry");
                    setShowAmalModal(true);
                  }}
                  className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#B94D24] transition"
                >
                  Import from Amal
                </button>
              </div>
            </div>

            {/* 8 SUMMARY METRIC CARDS */}
            <div>
              <div className="flex justify-between items-center mb-3">
                <h2 className="text-sm font-black uppercase tracking-wider text-[#2C2624]">
                  Operational Metrics & Milestones
                </h2>
                <span className="text-[11px] font-bold uppercase text-[#2C2624]/60">
                  Live Database Counters
                </span>
              </div>

              <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                {/* 1. Active Projects */}
                <div
                  onClick={() => setActiveTab("projects")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    01. Active Projects
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.active_projects ?? projects.length}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    View Projects &rarr;
                  </span>
                </div>

                {/* 2. Purchase Requests */}
                <div
                  onClick={() => setActiveTab("requests")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    02. Purchase Requests
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.purchase_requests ?? requirements.length}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    View Requests &rarr;
                  </span>
                </div>

                {/* 3. RFQs Awaiting Quotations */}
                <div
                  onClick={() => setActiveTab("rfqs")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    03. Awaiting RFQs
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.rfqs_awaiting ?? rfqs.length}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    View Broadcasts &rarr;
                  </span>
                </div>

                {/* 4. Quotations Received */}
                <div
                  onClick={() => setActiveTab("rfqs")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    04. Quotes Received
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.quotes_received ?? 0}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    Review Responses &rarr;
                  </span>
                </div>

                {/* 5. Comparison Pending */}
                <div
                  onClick={() => setActiveTab("rfqs")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    05. Comparison Pending
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.comparison_pending ?? 0}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    Side-by-Side Matrix &rarr;
                  </span>
                </div>

                {/* 6. Approvals Pending */}
                <Link
                  href="/portal/builder/approvals"
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    06. Approvals Pending
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.approvals_pending ?? 0}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    Authorize Awards &rarr;
                  </span>
                </Link>

                {/* 7. Supplier POs Issued */}
                <div
                  onClick={() => setActiveTab("pos")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    07. POs Issued
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.pos_issued ?? pos.length}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    Track Orders &rarr;
                  </span>
                </div>

                {/* 8. Deliveries Pending */}
                <div
                  onClick={() => setActiveTab("pos")}
                  className="bg-white border-3 border-[#2C2624] p-4 shadow-[4px_4px_0px_#2C2624] cursor-pointer hover:-translate-y-1 hover:shadow-[4px_4px_0px_#2C2624] transition-all"
                >
                  <span className="text-[10px] font-black uppercase text-[#2C2624]/70 tracking-wider">
                    08. Deliveries Pending
                  </span>
                  <div className="text-3xl sm:text-4xl font-black mt-1 text-[#2C2624]">
                    {metrics?.deliveries_pending ?? 0}
                  </div>
                  <span className="text-[10px] font-bold uppercase underline text-[#B94D24] mt-2 block">
                    Fulfillment Status &rarr;
                  </span>
                </div>
              </div>
            </div>

            {/* Split View: Recent Requests & Audit Timeline */}
            <div className="grid grid-cols-1 lg:grid-cols-2 gap-8">
              {/* Recent Requests Section */}
              <div className="border-4 border-[#2C2624] p-6 bg-white shadow-[4px_4px_0px_#2C2624]">
                <div className="flex justify-between items-center border-b-3 border-[#2C2624] pb-3 mb-4">
                  <h3 className="text-base font-black uppercase tracking-tight text-[#2C2624]">
                    Recent Purchase Requests
                  </h3>
                  <button
                    onClick={() => setActiveTab("requests")}
                    className="text-xs font-bold uppercase underline text-[#B94D24]"
                  >
                    View All &rarr;
                  </button>
                </div>

                {requirements.length === 0 ? (
                  <p className="text-xs font-bold uppercase text-[#2C2624]/60 py-4 text-center">
                    No purchase requests submitted yet.
                  </p>
                ) : (
                  <div className="space-y-3">
                    {requirements.slice(0, 4).map((req) => (
                      <div
                        key={req.id}
                        onClick={() => openRequirementDetail(req.id)}
                        className="p-3 border-2 border-[#2C2624] bg-white hover:bg-[#B94D24]/10 flex items-center justify-between transition cursor-pointer"
                      >
                        <div>
                          <div className="flex items-center gap-2 mb-1">
                            <span className="font-mono text-[10px] font-black uppercase bg-[#2C2624] text-white px-1.5 py-0.5">
                              {req.requirement_code || req.id}
                            </span>
                            <span className="text-[9px] font-black uppercase border border-[#2C2624] px-1.5 py-0.2">
                              {req.source && req.source !== "portal" ? `External API • ${req.source}` : "Portal"}
                            </span>
                          </div>
                          <div className="font-bold text-xs uppercase text-[#2C2624]">
                            {req.title}
                          </div>
                          <div className="text-[10px] font-bold text-[#2C2624]/60 uppercase">
                            {req.project_name} &bull; {req.items_count || 1} ITEM(S)
                          </div>
                        </div>
                        <span className="text-[10px] font-black uppercase px-2 py-1 bg-[#B94D24] text-white border border-[#2C2624]">
                          {req.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          </div>
        )}

        {/* ========================================================
            TAB 2: PROJECT MANAGEMENT & LISTING
           ======================================================== */}
        {activeTab === "projects" && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b-4 border-[#2C2624] pb-4">
              <div>
                <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight">
                  Construction Projects
                </h1>
                <p className="text-xs sm:text-sm font-bold uppercase text-[#2C2624]/70 mt-1">
                  Active job sites and permanent project references nationwide
                </p>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateProject(true)}
                className="px-5 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
              >
                + New Project
              </button>
            </div>

            {/* Projects Grid */}
            {projects.length === 0 ? (
              <div className="border-4 border-[#2C2624] p-8 text-center bg-white shadow-[4px_4px_0px_#2C2624]">
                <h3 className="text-lg font-black uppercase">No Projects Found</h3>
                <p className="text-xs font-bold uppercase text-[#2C2624]/60 mt-1">
                  Create a project when you want to group requirements, or post a requirement directly without a project.
                </p>
                <div className="mt-4 flex flex-wrap justify-center gap-2">
                  <Link
                    href="/post-requirement"
                    className="px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
                  >
                    Post Requirement
                  </Link>
                  <button
                    type="button"
                    onClick={() => setShowCreateProject(true)}
                    className="px-4 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624]"
                  >
                    Create Project
                  </button>
                </div>
              </div>
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
                {projects.map((proj) => (
                  <div
                    key={proj.id}
                    className="border-3 border-[#2C2624] p-5 bg-white shadow-[3px_3px_0px_#2C2624] flex flex-col justify-between"
                  >
                    <div>
                      <div className="flex justify-between items-start gap-2 mb-2">
                        <span className="font-mono text-xs font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                          {proj.project_code}
                        </span>
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#B94D24] text-white border border-[#2C2624]">
                          {proj.status}
                        </span>
                      </div>
                      <h3 className="text-lg font-black uppercase tracking-tight text-[#2C2624] mt-1">
                        {proj.name}
                      </h3>
                      <p className="text-xs font-bold uppercase text-[#2C2624]/70 mt-2">
                        📍 {proj.site_address}
                        <br />
                        {proj.town}{proj.state ? `, ${proj.state}` : ", India"} &bull; PIN {proj.pincode || "—"}
                      </p>

                      <div className="mt-4 pt-3 border-t-2 border-[#2C2624] grid grid-cols-2 gap-2 text-xs">
                        <div className="bg-[#FEF7EC] p-2 border border-[#2C2624]">
                          <span className="block text-[10px] font-black uppercase text-[#2C2624]">Requirements</span>
                          <span className="font-mono font-black text-base text-[#2C2624]">{proj.requirements_count || 0}</span>
                        </div>
                        <div className="bg-[#FEF7EC] p-2 border border-[#2C2624]">
                          <span className="block text-[10px] font-black uppercase text-[#2C2624]">Purchase Orders</span>
                          <span className="font-mono font-black text-base text-[#B94D24]">{proj.pos_count || 0}</span>
                        </div>
                      </div>
                    </div>

                    <div className="mt-6 pt-3 border-t-2 border-[#2C2624] flex gap-2">
                      <button
                        type="button"
                        onClick={() => openProjectDetail(proj.id)}
                        className="flex-1 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                      >
                        Project Details
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setReqProjectId(proj.id);
                          setReqDeliveryAddress(proj.site_address);
                          setShowCreateRequirement(true);
                        }}
                        className="px-3 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:shadow-none transition"
                      >
                        + Request
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ========================================================
            TAB 3: PURCHASE REQUESTS LIST
           ======================================================== */}
        {activeTab === "requests" && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b-4 border-[#2C2624] pb-4">
              <div>
                <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight">
                  Purchase Requests
                </h1>
                <p className="text-xs sm:text-sm font-bold uppercase text-[#2C2624]/70 mt-1">
                  Procurement requests entered directly or imported from Amal ERP
                </p>
              </div>
              <div className="flex gap-2">
                <Link
                  href="/post-requirement"
                  className="px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                >
                  + Post Requirement
                </Link>
                <button
                  type="button"
                  onClick={() => {
                    if (projects.length > 0) {
                      setAmalProjectCode(projects[0].project_code);
                      setAmalSiteAddress(projects[0].site_address);
                    }
                    setAmalIndentId(`IND-AMAL-${Math.floor(1000 + Math.random() * 9000)}`);
                    setAmalTitle("Phase 1 Masonry Blocks & Rebar");
                    setShowAmalModal(true);
                  }}
                  className="px-4 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#B94D24] transition"
                >
                  Import from Amal
                </button>
              </div>
            </div>

            {requirements.length === 0 ? (
              <div className="border-4 border-[#2C2624] p-8 text-center bg-white shadow-[4px_4px_0px_#2C2624]">
                <h3 className="text-lg font-black uppercase">No Purchase Requests</h3>
                <p className="text-xs font-bold uppercase text-[#2C2624]/60 mt-1">
                  No material requirements have been drafted or submitted.
                </p>
                <Link
                  href="/post-requirement"
                  className="inline-block mt-4 px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
                >
                  Post Requirement
                </Link>
              </div>
            ) : (
              <div className="space-y-4">
                {requirements.map((req) => (
                  <div
                    key={req.id}
                    className="border-3 border-[#2C2624] p-5 bg-white shadow-[4px_4px_0px_#2C2624] flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div>
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-mono text-xs font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                          {req.requirement_code || req.id}
                        </span>
                        <span className={`text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] ${
                          req.source === "amal" ? "bg-[#B94D24] text-white" : "bg-white text-[#2C2624]"
                        }`}>
                          SOURCE: {req.source}
                        </span>
                        {req.project_code && (
                          <span className="font-mono text-[10px] font-black uppercase bg-white border border-[#2C2624] px-1.5 py-0.5">
                            PROJECT: {req.project_code}
                          </span>
                        )}
                      </div>
                      <h3 className="text-base font-black uppercase tracking-tight text-[#2C2624]">
                        {req.title}
                      </h3>
                      <div className="text-xs font-bold uppercase text-[#2C2624]/60 mt-1">
                        Project: {req.project_name || "Assigned Project"} &bull; {req.items_count || 1} Material Line Item(s) &bull; Required: {req.delivery_date || "Open schedule"}
                      </div>
                      <div className="text-[11px] font-bold uppercase text-[#2C2624]/50 mt-0.5">
                        📍 {req.delivery_address}
                      </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-xs font-black uppercase px-3 py-1 bg-[#B94D24] text-white border-2 border-[#2C2624]">
                        {req.status}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const detail = await fetchApi(`/procurement/requirements/${req.id}`, {
                              headers: { Authorization: `Bearer ${token}` },
                            });
                            openCreateRfqModal(detail);
                          } catch (err) {
                            console.error("Error opening RFQ workflow:", err);
                          }
                        }}
                        className="px-3 py-1.5 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                      >
                        Create RFQ
                      </button>
                      <button
                        type="button"
                        onClick={() => openRequirementDetail(req.id)}
                        className="px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                      >
                        View Details
                      </button>
                      {isRfqSubmissionOpen(rfqs.find((rfq) => rfq.id === req.rfq_id), rfqNow) && <>
                      <button
                        type="button"
                        onClick={async () => {
                          if (!req.rfq_id) {
                            openRequirementDetail(req.id);
                            return;
                          }
                          try {
                            const res: any = await fetchApi(
                              `/procurement/rfqs/${encodeURIComponent(req.rfq_id)}/invite-links`,
                              {
                                method: "POST",
                                headers: { Authorization: `Bearer ${token}` },
                                body: JSON.stringify({ vendor_ids: [], auto_match: false }),
                              }
                            );
                            const invs = res?.invited_vendors || [];
                            if (invs.length === 1 && invs[0]?.signed_path) {
                              const url = `${window.location.origin}${invs[0].signed_path}`;
                              try {
                                await navigator.clipboard.writeText(url);
                                setCopiedReqId(req.id);
                                setTimeout(() => setCopiedReqId(null), 2500);
                              } catch {
                                alert(`Signed vendor link for ${invs[0].vendor_name}: ${url}`);
                              }
                            } else {
                              openRequirementDetail(req.id);
                            }
                          } catch (err: any) {
                            alert(err?.message || "Could not load signed vendor links.");
                          }
                        }}
                        className="px-3 py-1.5 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                      >
                        {copiedReqId === req.id ? "✓ Signed Link Copied!" : "📋 Copy Signed Vendor Link"}
                      </button>
                      <Link
                        href={req.vendor_form_path || (req.rfq_id ? `/quote/${req.rfq_id}` : `/quote/${req.id}`)}
                        target="_blank"
                        className="px-3 py-1.5 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
                        title="Read-only preview of the generic form. Share signed vendor links instead."
                      >
                        🔍 Preview
                      </Link>
                      </>}
                      {req.rfq_id && <Link href={`/portal/builder/rfqs/${encodeURIComponent(req.rfq_id)}`} className="px-3 py-1.5 border-2 border-[#2C2624] bg-white font-black uppercase text-xs">
                        View RFQ
                      </Link>}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ========================================================
            TAB 4: RFQS & QUOTATION BROADCASTS
           ======================================================== */}
        {activeTab === "rfqs" && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b-4 border-[#2C2624] pb-4">
              <div>
                <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight">
                  Quotation Requests (RFQs)
                </h1>
                <p className="text-xs sm:text-sm font-bold uppercase text-[#2C2624]/70 mt-1">
                  View all RFQs, including closed, expired, cancelled and awarded requests.
                </p>
              </div>
            </div>

            {rfqActionError && (
              <div role="alert" className="border-2 border-[#7D301A] bg-white p-3 text-xs font-black uppercase text-[#7D301A]">
                {rfqActionError}
              </div>
            )}

            <div className="flex flex-wrap gap-2" aria-label="Filter RFQs">
              {([["all", "All RFQs", rfqs.length], ["active", "Active", activeRfqs.length], ["history", "RFQ History", historicalRfqs.length]] as const).map(([value, label, count]) => (
                <button key={value} type="button" aria-pressed={rfqFilter === value}
                  onClick={() => setRfqFilter(value)}
                  className={`px-4 py-2 border-2 border-[#2C2624] font-black text-xs uppercase ${rfqFilter === value ? "bg-[#B94D24] text-white" : "bg-white text-[#2C2624]"}`}>
                  {label} ({count})
                </button>
              ))}
            </div>
            <label className="block text-xs font-black uppercase">
              Search RFQ history
              <input type="search" value={rfqQuery} onChange={(event) => setRfqQuery(event.target.value)}
                placeholder="RFQ reference, title, requirement or project"
                className="w-full mt-1 border-2 border-[#2C2624] p-3 bg-white text-sm font-semibold normal-case" />
            </label>
            {rfqLoadError && (
              <div role="alert" className="border-2 border-[#7D301A] bg-white p-3 text-xs font-bold">
                Could not refresh RFQs: {rfqLoadError}
                <button type="button" onClick={() => loadDashboardData(token)} className="ml-2 underline font-black">Retry</button>
              </div>
            )}
            {visibleRfqs.length === 0 ? (
              <div className="border-4 border-[#2C2624] p-8 text-center bg-white shadow-[4px_4px_0px_#2C2624]">
                <h3 className="text-lg font-black uppercase">{rfqLoadError ? "RFQ history unavailable" : rfqQuery ? "No matching RFQs" : rfqFilter === "history" ? "No historical RFQs yet" : rfqFilter === "active" ? "No active RFQs" : "No RFQs yet"}</h3>
                <p className="text-xs font-bold text-[#2C2624]/60 mt-1">
                  {rfqFilter === "history" ? "When a request stops accepting quotations, its details remain available here." : "Try another filter or create a purchase request."}
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {visibleRfqs.map((rfq) => (
                  <div
                    key={rfq.id}
                    className="border-3 border-[#2C2624] p-5 bg-white shadow-[4px_4px_0px_#2C2624] flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div>
                      <div className="flex flex-wrap items-center gap-2 mb-1">
                        <span className="font-mono text-xs font-black uppercase bg-[#B94D24] text-white px-2 py-0.5 border border-[#2C2624]">
                          {rfq.rfq_number}
                        </span>
                        <span className="text-[10px] font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                          Status: {rfqDisplayStatus(rfq, rfqNow)}
                        </span>
                        {rfq.requirement_code && (
                          <span className="text-[10px] font-black uppercase bg-white text-[#2C2624] border border-[#2C2624] px-1.5 py-0.5">
                            Req: {rfq.requirement_code}
                          </span>
                        )}
                        {rfq.project_name && (
                          <span className="text-[10px] font-black uppercase bg-white text-[#2C2624] border border-[#2C2624] px-1.5 py-0.5">
                            Project: {rfq.project_name}
                          </span>
                        )}
                      </div>
                      <h3 className="text-base font-black uppercase text-[#2C2624] mt-1">
                        {rfq.title || `RFQ ${rfq.rfq_number}`}
                      </h3>
                      <div className="text-xs font-bold uppercase text-[#2C2624]/70 mt-1">
                        {rfq.line_items_count || 0} Material Line Item(s) &bull; {rfq.invites_count || 0} Vendors Invited &bull; {rfq.quotes_count || 0} Quotes Received
                      </div>
                      <div className="text-[11px] font-bold text-[#2C2624]/60 uppercase mt-0.5">
                        Created: {formatRfqTime(rfq.created_at)} &bull; Submission closes: {formatRfqTime(rfqSubmissionTimestamp(rfq))} {rfq.delivery_address && `• 📍 ${rfq.delivery_address}`}
                      </div>
                      {!isRfqSubmissionOpen(rfq, rfqNow) && <p className="mt-2 text-xs font-bold text-[#7D301A]">Historical record · no new quotations</p>}
                      <RfqCollectionWindow rfq={rfq} />
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                      {isRfqSubmissionOpen(rfq, rfqNow) && isRfqCancellable(rfq.status) && (
                        <button
                          type="button"
                          onClick={() => handleCancelRfq(rfq.id)}
                          disabled={cancellingRfqId === rfq.id}
                          className="px-3 py-2 bg-white text-[#7D301A] font-black uppercase text-xs border-2 border-[#7D301A] hover:bg-[#7D301A] hover:text-white transition disabled:opacity-60"
                        >
                          {cancellingRfqId === rfq.id ? "Cancelling..." : "Cancel RFQ"}
                        </button>
                      )}
                      <button
                        type="button"
                        onClick={() => openRfqDetail(rfq.id)}
                        className="px-3 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                      >
                        Quick View
                      </button>
                      <Link href={`/portal/builder/rfqs/${encodeURIComponent(rfq.id)}`}
                        className="px-3 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#FEF7EC]">
                        View RFQ Details
                      </Link>
                      <Link
                        href={`/portal/builder/rfqs/${rfq.id}/compare`}
                        className="px-4 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
                      >
                        Compare Quotations &rarr;
                      </Link>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ========================================================
            TAB 5: PURCHASE ORDERS (ISSUED ORDERS)
           ======================================================== */}
        {activeTab === "pos" && (
          <div className="space-y-6">
            <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-4 border-b-4 border-[#2C2624] pb-4">
              <div>
                <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight">
                  Supplier Purchase Orders
                </h1>
                <p className="text-xs sm:text-sm font-bold uppercase text-[#2C2624]/70 mt-1">
                  Legally binding purchase orders issued to awarded suppliers
                </p>
              </div>
            </div>

            {pos.length === 0 ? (
              <div className="border-4 border-[#2C2624] p-8 text-center bg-white shadow-[4px_4px_0px_#2C2624]">
                <h3 className="text-lg font-black uppercase">No Purchase Orders Issued</h3>
                <p className="text-xs font-bold uppercase text-[#2C2624]/60 mt-1">
                  Authorize awarded quotations to generate official supplier purchase orders.
                </p>
              </div>
            ) : (
              <div className="space-y-4">
                {pos.map((po) => (
                  <div
                    key={po.id}
                    className="border-3 border-[#2C2624] p-5 bg-white shadow-[4px_4px_0px_#2C2624] flex flex-col md:flex-row md:items-center justify-between gap-4"
                  >
                    <div>
                      <div className="flex items-center gap-2 mb-1">
                        <span className="font-mono text-xs font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                          {po.po_number}
                        </span>
                        <span className="text-[10px] font-black uppercase bg-[#B94D24] text-white border border-[#2C2624] px-2 py-0.5">
                          Status: {po.status}
                        </span>
                        <span className="text-[10px] font-black uppercase bg-[#FFE1C3] text-[#2C2624] border border-[#2C2624] px-2 py-0.5">
                          Delivery: {String(po.delivery_status || "pending").replace(/_/g, " ")}
                        </span>
                      </div>
                      <h3 className="text-base font-black uppercase text-[#2C2624] mt-1">
                        Supplier: {po.vendor_name}
                      </h3>
                      <div className="text-xs font-bold text-[#2C2624]/60 uppercase mt-0.5">
                        Issued Date: {po.created_at.split("T")[0]} &bull; Total Value:{" "}
                        <span className="font-mono font-black text-[#2C2624]">
                          {po.total_inr}
                        </span>
                      </div>
                      <div className="text-[10px] font-bold text-[#2C2624]/70 uppercase mt-1">
                        Source: {po.order_origin === "external_api" ? `External API (${po.source_system || "API"})` : "Connect and Build portal"}
                        {po.external_po_id ? ` • External Ref: ${po.external_po_id}` : ""}
                        {po.requirement_code ? ` • Requirement: ${po.requirement_code}` : ""}
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <button
                        type="button"
                        onClick={async () => {
                          try {
                            const res = await fetch(`${API_BASE_URL}/procurement/purchase-orders/${encodeURIComponent(po.id)}/pdf`, {
                              headers: { Authorization: `Bearer ${token}` },
                            });
                            if (!res.ok) throw new Error(`HTTP ${res.status}`);
                            const blob = await res.blob();
                            const url = URL.createObjectURL(blob);
                            const a = document.createElement("a");
                            a.href = url;
                            a.download = `${po.po_number || "purchase-order"}.pdf`;
                            a.click();
                            URL.revokeObjectURL(url);
                          } catch (err: any) {
                            alert(err.message || "Could not download PO PDF.");
                          }
                        }}
                        className="text-xs font-black uppercase px-3 py-1.5 bg-[#2C2624] text-white border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
                      >
                        📄 Download PO PDF
                      </button>
                      <button
                        type="button"
                        onClick={() => setSelectedPoId(po.id)}
                        className="text-xs font-black uppercase px-3 py-1.5 bg-white text-[#2C2624] border-2 border-[#2C2624] hover:bg-[#FEF7EC]"
                      >
                        Manage Delivery
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* ========================================================
            TAB 6: PROCUREMENT HISTORY & AUDIT TRAIL
           ======================================================== */}
        {activeTab === "history" && (
          <div className="space-y-6">
            <div className="border-b-4 border-[#2C2624] pb-4">
              <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight">Procurement History</h1>
              <p className="text-xs sm:text-sm font-bold uppercase text-[#2C2624]/70 mt-1">
                RFQ → Vendor → Quotation &amp; Revisions → Award → PO → Delivery → GRN audit trail
              </p>
            </div>

            <div className="border-2 border-[#2C2624] bg-white p-4 shadow-[2px_2px_0px_#2C2624] flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-[10px] font-black uppercase">
                Search
                <input
                  type="text"
                  value={historyQuery}
                  onChange={(e) => setHistoryQuery(e.target.value)}
                  placeholder="PO, RFQ, quote, vendor, material, SKU..."
                  className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-[#FEF7EC] min-w-[240px]"
                />
              </label>
              <label className="flex flex-col gap-1 text-[10px] font-black uppercase">
                Status
                <select
                  value={historyStatus}
                  onChange={(e) => setHistoryStatus(e.target.value)}
                  className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-[#FEF7EC]"
                >
                  <option value="">All statuses</option>
                  <option value="issued">Issued</option>
                  <option value="acknowledged">Acknowledged</option>
                  <option value="part_delivered">Part delivered</option>
                  <option value="delivered">Delivered</option>
                  <option value="pending_approval">Pending approval</option>
                  <option value="rejected">Rejected</option>
                  <option value="cancelled">Cancelled</option>
                  <option value="confirmed">Delivery confirmed</option>
                  <option value="processing">Delivery processing</option>
                  <option value="ready_for_dispatch">Ready for dispatch</option>
                  <option value="dispatched">Dispatched</option>
                  <option value="in_transit">In transit</option>
                  <option value="partially_delivered">Partially delivered</option>
                  <option value="delivery_issue">Delivery issue</option>
                </select>
              </label>
              <button
                type="button"
                onClick={() => loadProcurementHistory(token, historyQuery, historyStatus)}
                className="px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624]"
              >
                Refresh
              </button>
              {(historyQuery || historyStatus) && (
                <button
                  type="button"
                  onClick={() => {
                    setHistoryQuery("");
                    setHistoryStatus("");
                  }}
                  className="px-3 py-2 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624]"
                >
                  Clear Filters
                </button>
              )}
              <div className="text-[10px] font-bold uppercase text-[#2C2624]/70">
                {historyData ? `${historyData.total ?? historyData.count ?? 0} procurement record(s) • read-only audit history` : "Loading..."}
              </div>
            </div>

            {historyError && (
              <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#7D301A]">{historyError}</div>
            )}
            {historyLoading && (
              <div className="p-6 text-center text-xs font-black uppercase">Loading procurement history...</div>
            )}
            {!historyLoading && historyData && (historyData.records || []).length === 0 && (
              <div className="border-4 border-[#2C2624] p-8 text-center bg-white shadow-[4px_4px_0px_#2C2624]">
                <h3 className="text-lg font-black uppercase">No Procurement Records Found</h3>
                <p className="text-xs font-bold uppercase text-[#2C2624]/60 mt-1">
                  Records appear once an RFQ receives quotations and a Purchase Order is issued.
                </p>
              </div>
            )}

            <div className="space-y-4">
              {(historyData?.records || []).map((rec: any) => {
                const po = rec.purchase_order || {};
                const expanded = expandedHistoryPoId === rec.po_id;
                return (
                  <div key={rec.po_id} className="border-2 border-[#2C2624] bg-white shadow-[3px_3px_0px_#2C2624] p-4 space-y-3">
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="space-y-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2 py-0.5">{rec.po_number}</span>
                          <span className="text-[10px] font-black uppercase bg-[#B94D24] text-white px-2 py-0.5">
                            PO: {rec.status}
                          </span>
                          <span className="text-[10px] font-black uppercase bg-[#FFE1C3] border border-[#2C2624] px-2 py-0.5">
                            Delivery: {String(rec.delivery_status || "pending").replace(/_/g, " ")}
                          </span>
                        </div>
                        <div className="text-xs font-bold text-[#2C2624]">
                          Builder: {rec.builder?.name || "—"} • Project: {rec.project?.name || "—"} • Requirement:{" "}
                          {rec.requirement?.requirement_code || "—"}
                        </div>
                        <div className="text-xs font-bold text-[#2C2624]">
                          RFQ: {rec.rfq?.rfq_number || rec.rfq_number || "—"} • Awarded Quote: {rec.quote_number || "—"} • Vendor:{" "}
                          {rec.vendor?.name || "—"} ({rec.vendor?.town || "—"})
                        </div>
                        <div className="text-[11px] font-bold text-[#2C2624]/75">
                          Total: <span className="font-mono">{rec.total_inr}</span> • Created:{" "}
                          {rec.created_at ? String(rec.created_at).slice(0, 10) : "—"}
                          {rec.vendor_accepted_at ? ` • Vendor accepted ${String(rec.vendor_accepted_at).slice(0, 10)}` : ""}
                          {rec.vendor_rejected_at
                            ? ` • Vendor rejected ${String(rec.vendor_rejected_at).slice(0, 10)} (${rec.vendor_rejection_reason || "no reason"})`
                            : ""}
                        </div>
                      </div>
                      <div className="flex flex-wrap gap-2">
                        <button
                          type="button"
                          onClick={() => setSelectedPoId(rec.po_id)}
                          className="px-3 py-1.5 bg-[#2C2624] text-white text-[10px] font-black uppercase border-2 border-[#2C2624]"
                        >
                          Open PO / Delivery / GRN
                        </button>
                        <button
                          type="button"
                          onClick={() => setExpandedHistoryPoId(expanded ? null : rec.po_id)}
                          className="px-3 py-1.5 bg-white text-[#2C2624] text-[10px] font-black uppercase border-2 border-[#2C2624]"
                        >
                          {expanded ? "Hide Full History" : "View Full History"}
                        </button>
                      </div>
                    </div>

                    <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[10px] font-bold">
                      <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                        <div className="font-black uppercase">Quotation Revisions</div>
                        <div>{(rec.quotes || []).length} preserved</div>
                      </div>
                      <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                        <div className="font-black uppercase">Delivery Updates</div>
                        <div>{(rec.delivery?.history || []).length} recorded</div>
                      </div>
                      <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                        <div className="font-black uppercase">GRNs</div>
                        <div>{(rec.grns || []).length} receipt(s)</div>
                      </div>
                      <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                        <div className="font-black uppercase">Invoices / Payments</div>
                        <div>{(rec.invoices || []).length} / {(rec.payments || []).length}</div>
                      </div>
                    </div>

                    {expanded && (
                      <div className="space-y-3 border-t-2 border-[#2C2624] pt-3">
                        <div>
                          <div className="text-[10px] font-black uppercase mb-1">PO Line Items (Catalogue References Preserved)</div>
                          <div className="overflow-x-auto">
                            <table className="w-full text-[11px] border border-[#2C2624]">
                              <thead className="bg-[#2C2624] text-white uppercase text-[9px]">
                                <tr>
                                  <th className="p-1 text-left">Material</th>
                                  <th className="p-1 text-left">Code / Brand / SKU</th>
                                  <th className="p-1 text-right">Qty</th>
                                  <th className="p-1 text-right">Unit Price</th>
                                  <th className="p-1 text-right">Total</th>
                                </tr>
                              </thead>
                              <tbody>
                                {(po.items || []).map((it: any) => (
                                  <tr key={it.id} className="border-t border-[#2C2624] font-bold">
                                    <td className="p-1">{it.material_name}</td>
                                    <td className="p-1 font-mono text-[10px]">
                                      {[it.material_code, it.brand, it.sku].filter(Boolean).join(" • ") || "—"}
                                    </td>
                                    <td className="p-1 text-right font-mono">{it.quantity} {it.unit}</td>
                                    <td className="p-1 text-right font-mono">₹{((it.unit_price_paise || 0) / 100).toLocaleString("en-IN")}</td>
                                    <td className="p-1 text-right font-mono">₹{((it.total_paise || 0) / 100).toLocaleString("en-IN")}</td>
                                  </tr>
                                ))}
                              </tbody>
                            </table>
                          </div>
                        </div>

                        <div>
                          <div className="text-[10px] font-black uppercase mb-1">Quotation &amp; Revision History</div>
                          <div className="space-y-1">
                            {(rec.quotes || []).map((qq: any) => (
                              <div key={qq.id} className="text-[11px] font-bold border-l-2 border-[#2C2624] pl-2">
                                <span className="font-mono font-black">{qq.quote_number}</span> • Rev {qq.revision_number} •{" "}
                                <span className="uppercase">{qq.status}</span> • ₹{((qq.total_paise || 0) / 100).toLocaleString("en-IN")}
                                {qq.vendor_id === rec.vendor_id ? " • Awarded vendor" : ""}
                                {qq.previous_quote_id ? ` • prev: ${qq.previous_quote_id}` : ""}
                                {qq.rejection_reason ? ` • Rejected: ${qq.rejection_reason}` : ""}
                                <span className="font-mono"> • {qq.created_at ? String(qq.created_at).slice(0, 10) : ""}</span>
                              </div>
                            ))}
                          </div>
                        </div>

                        <div>
                          <div className="text-[10px] font-black uppercase mb-1">Full Procurement Timeline</div>
                          <div className="space-y-1">
                            {(rec.timeline || []).map((ev: any, i: number) => (
                              <div key={`${ev.entity_type}-${ev.entity_id}-${ev.event}-${i}`} className="text-[11px] font-bold border-l-2 border-[#B94D24] pl-2">
                                <span className="uppercase font-black">{String(ev.event || "").replace(/_/g, " ")}</span>
                                {ev.status ? ` • ${String(ev.status).replace(/_/g, " ")}` : ""}
                                {ev.quote_number ? ` • ${ev.quote_number}` : ""}
                                {ev.grn_number ? ` • GRN ${ev.grn_number}` : ""}
                                {ev.tracking_ref ? ` • Tracking ${ev.tracking_ref}` : ""}
                                {ev.amount_paise !== undefined ? ` • ₹${((ev.amount_paise || 0) / 100).toLocaleString("en-IN")}` : ""}
                                {ev.reason ? ` — ${ev.reason}` : ev.note ? ` — ${ev.note}` : ""}
                                <span className="font-mono">
                                  {" "}
                                  • {ev.at ? new Date(ev.at).toLocaleString("en-IN") : "—"}
                                </span>
                                {ev.actor_role ? ` • by ${ev.actor_role}` : ""}
                              </div>
                            ))}
                          </div>
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </div>
        )}
      </main>

      {/* ========================================================
          MODAL 1: CREATE PROJECT (NEO-BRUTALIST)
         ======================================================== */}
      {showCreateProject && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/70 flex items-center justify-center p-4">
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] max-w-lg w-full p-6 sm:p-8 space-y-6">
            <div className="flex justify-between items-center border-b-3 border-[#2C2624] pb-3">
              <h2 className="text-xl font-black uppercase tracking-tight">
                Create Construction Project
              </h2>
              <button
                type="button"
                onClick={() => setShowCreateProject(false)}
                className="text-xs font-black uppercase px-2 py-1 bg-white border-2 border-[#2C2624] hover:bg-[#B94D24]"
              >
                [CLOSE]
              </button>
            </div>

            {createProjectError && (
              <div className="p-3 bg-white border-2 border-[#2C2624] text-xs font-black uppercase text-[#2C2624]">
                <span className="bg-[#B94D24] text-white px-1.5 py-0.5 mr-1">ERROR</span>
                {createProjectError}
              </div>
            )}

            <form onSubmit={handleCreateProject} className="space-y-4">
              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Project Name <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={newProjectName}
                  onChange={(e) => setNewProjectName(e.target.value)}
                  placeholder="e.g. Cape Comorin Heights Phase 1"
                  className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-sm text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Site Address <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={newSiteAddress}
                  onChange={(e) => setNewSiteAddress(e.target.value)}
                  placeholder="e.g. Plot 14, Asaripallam Road, Vadasery"
                  className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-sm text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                />
              </div>

              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1">
                    Locality / Town
                  </label>
                  <input
                    type="text"
                    value={newTown}
                    onChange={(e) => setNewTown(e.target.value)}
                    list="builder-town-suggestions"
                    placeholder="Enter town or city"
                    className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                  />
                  <datalist id="builder-town-suggestions">
                    {towns.map((t) => (
                      <option key={t} value={t} />
                    ))}
                  </datalist>
                </div>

                <div>
                  <label className="block text-xs font-black uppercase tracking-wider mb-1">
                    Postal PIN
                  </label>
                  <input
                    type="text"
                    value={newPincode}
                    onChange={(e) => setNewPincode(e.target.value)}
                    placeholder="629001"
                    className="w-full bg-white border-3 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                  />
                </div>
              </div>

              <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-bold text-[#2C2624] flex items-center gap-2">
                <span className="text-base">🏷️</span>
                <span>The backend will automatically generate a permanent, unique <strong>Project ID</strong> (e.g., <code>NB-2026-XXXX</code>) upon creation.</span>
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowCreateProject(false)}
                  className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isCreatingProject}
                  className="px-6 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none"
                >
                  {isCreatingProject ? "Saving..." : "Create Project"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL 2: PROJECT DETAIL VIEW (NEO-BRUTALIST)
         ======================================================== */}
      {selectedProject && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/70 flex items-center justify-center p-4">
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] max-w-2xl w-full p-6 sm:p-8 space-y-6 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center border-b-3 border-[#2C2624] pb-3">
              <div>
                <span className="font-mono text-xs font-black uppercase px-2 py-0.5 bg-[#2C2624] text-white">
                  {selectedProject.project_code}
                </span>
                <h2 className="text-xl sm:text-2xl font-black uppercase tracking-tight text-[#2C2624] mt-1">
                  {selectedProject.name}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedProject(null)}
                className="text-xs font-black uppercase px-2 py-1 bg-white border-2 border-[#2C2624] hover:bg-[#B94D24]"
              >
                [CLOSE]
              </button>
            </div>

            <div className="space-y-4">
              <div className="grid grid-cols-2 gap-3 text-xs">
                <div className="p-3 border-2 border-[#2C2624] bg-white">
                  <span className="font-black text-[#2C2624]/60 block uppercase">Site Location</span>
                  <div className="font-bold uppercase mt-1">
                    {selectedProject.site_address}, {selectedProject.town} &bull; PIN {selectedProject.pincode}
                  </div>
                </div>
                <div className="p-3 border-2 border-[#2C2624] bg-white">
                  <span className="font-black text-[#2C2624]/60 block uppercase">Budget Allocation</span>
                  <div className="font-mono font-black text-base mt-1">
                    {selectedProject.budget_inr}
                  </div>
                </div>
              </div>

              {/* Requirements under this project */}
              <div className="pt-2">
                <h4 className="text-xs font-black uppercase tracking-wider mb-2">
                  Associated Purchase Requests ({selectedProject.requirements?.length || 0})
                </h4>
                {selectedProject.requirements?.length === 0 ? (
                  <p className="text-xs font-bold uppercase text-[#2C2624]/60 p-3 border border-[#2C2624]">
                    No purchase requests linked to this project yet.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {selectedProject.requirements?.map((req: any) => (
                      <div
                        key={req.id}
                        onClick={() => openRequirementDetail(req.id)}
                        className="p-2.5 border-2 border-[#2C2624] bg-white flex items-center justify-between text-xs cursor-pointer hover:bg-[#B94D24]/10"
                      >
                        <span className="font-bold uppercase">{req.title}</span>
                        <span className="font-black uppercase px-2 py-0.5 bg-[#B94D24] text-white border border-[#2C2624] text-[10px]">
                          {req.status}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* Purchase Orders under this project */}
              <div className="pt-2">
                <h4 className="text-xs font-black uppercase tracking-wider mb-2">
                  Issued Supplier Purchase Orders ({selectedProject.purchase_orders?.length || 0})
                </h4>
                {selectedProject.purchase_orders?.length === 0 ? (
                  <p className="text-xs font-bold uppercase text-[#2C2624]/60 p-3 border border-[#2C2624]">
                    No supplier POs issued for this project yet.
                  </p>
                ) : (
                  <div className="space-y-2">
                    {selectedProject.purchase_orders?.map((po: any) => (
                      <div
                        key={po.id}
                        className="p-2.5 border-2 border-[#2C2624] bg-white flex items-center justify-between text-xs"
                      >
                        <div>
                          <span className="font-mono font-black">{po.po_number}</span>
                          <span className="text-[#2C2624]/60 ml-2 font-bold uppercase">
                            {po.vendor_name}
                          </span>
                        </div>
                        <span className="font-mono font-black">{po.total_inr}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>

            <div className="pt-4 border-t-3 border-[#2C2624] flex justify-end">
              <button
                type="button"
                onClick={() => setSelectedProject(null)}
                className="px-5 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624]"
              >
                Close View
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL 3: NEW PURCHASE REQUIREMENT FORM (SCREENSHOT 2 STYLE)
         ======================================================== */}
      {showCreateRequirement && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/70 flex items-center justify-center p-4">
          <div className="max-w-4xl w-full max-h-[92vh] overflow-y-auto">
            <RequirementFormView
              mode="create"
              token={token}
              projects={projects}
              initialProjectId={reqProjectId}
              initialDeliveryAddress={reqDeliveryAddress}
              initialTitle={reqTitle}
              initialItems={reqItems}
              onClose={() => setShowCreateRequirement(false)}
              onProjectCreated={(proj) => {
                setProjects((prev) => [proj, ...prev]);
                loadDashboardData(token);
              }}
              onSubmitted={(res) => {
                setShowCreateRequirement(false);
                if (res.rfq_id) setCreatedRfqForShare(res.rfq_id);
                setActionNotice(
                  `Requirement "${res.title}" (${res.requirement_code}) & Vendor Form (${res.rfq_number}) created!`
                );
                loadDashboardData(token, loading ? "all" : "rfq");
                setActiveTab("requests");
                setTimeout(() => setActionNotice(null), 6000);
              }}
            />
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL 4: REQUIREMENT DETAIL VIEW (MATCHING CREATE FORMAT)
         ======================================================== */}
      {selectedRequirement && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/70 flex items-center justify-center p-4">
          <div className="max-w-4xl w-full max-h-[92vh] overflow-y-auto">
            <RequirementFormView
              mode="view"
              token={token}
              requirementData={selectedRequirement}
              onClose={() => setSelectedRequirement(null)}
            />
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL 5: AMAL ERP IMPORT SIMULATION (PHASE 3)
         ======================================================== */}
      {showAmalModal && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/70 flex items-center justify-center p-4">
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] max-w-xl w-full p-6 sm:p-8 space-y-5 max-h-[90vh] overflow-y-auto">
            <div className="flex justify-between items-center border-b-3 border-[#2C2624] pb-3">
              <div>
                <span className="bg-[#B94D24] text-white font-black uppercase text-[10px] px-2 py-0.5 border border-[#2C2624]">
                  EXTERNAL INTEGRATION
                </span>
                <h2 className="text-xl font-black uppercase tracking-tight mt-1">
                  Amal ERP Webhook Ingestion
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowAmalModal(false)}
                className="text-xs font-black uppercase px-2 py-1 bg-white border-2 border-[#2C2624] hover:bg-[#B94D24]"
              >
                [CLOSE]
              </button>
            </div>

            {amalImportError && (
              <div className="p-3 bg-white border-2 border-[#2C2624] text-xs font-black uppercase text-[#2C2624]">
                <span className="bg-[#B94D24] text-white px-1.5 py-0.5 mr-1">ERROR</span>
                {amalImportError}
              </div>
            )}

            <form onSubmit={handleAmalImport} className="space-y-4 text-xs">
              <div className="p-3 bg-white border-2 border-[#2C2624] text-[11px] font-bold uppercase text-[#2C2624]/80">
                Notice: Simulates an inbound JSON requisition event from Amal ERP hitting <span className="font-mono text-[#2C2624] font-black">/api/v1/amal/webhook/indent</span>. Idempotent and mapped directly into canonical Connect and Build requirements.
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Amal External Indent ID <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={amalIndentId}
                  onChange={(e) => setAmalIndentId(e.target.value)}
                  placeholder="e.g. IND-AMAL-9021"
                  className="w-full bg-white border-3 border-[#2C2624] p-2 font-mono font-bold text-xs text-[#2C2624]"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Project Reference Code <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={amalProjectCode}
                  onChange={(e) => setAmalProjectCode(e.target.value)}
                  placeholder="e.g. NB-2026-0010"
                  className="w-full bg-white border-3 border-[#2C2624] p-2 font-mono font-bold text-xs text-[#2C2624]"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Requisition Title <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={amalTitle}
                  onChange={(e) => setAmalTitle(e.target.value)}
                  placeholder="e.g. Phase 1 Masonry Blocks & Rebar"
                  className="w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624]"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1">
                  Delivery Site Address <span className="text-[#B94D24]">*</span>
                </label>
                <input
                  type="text"
                  value={amalSiteAddress}
                  onChange={(e) => setAmalSiteAddress(e.target.value)}
                  placeholder="e.g. Plot 12, Main Road, Nagercoil"
                  className="w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624]"
                />
              </div>

              {/* Items Preview */}
              <div className="border-2 border-[#2C2624] p-3 bg-white space-y-2">
                <span className="font-black uppercase tracking-wider block">
                  Items to Ingest ({amalItems.length}):
                </span>
                {amalItems.map((it, i) => (
                  <div key={i} className="flex justify-between border-b border-[#2C2624]/20 pb-1">
                    <span className="font-bold uppercase">{it.material_name} ({it.category_hint})</span>
                    <span className="font-mono font-black">{it.quantity} {it.unit}</span>
                  </div>
                ))}
              </div>

              <div className="pt-2 flex justify-end gap-3">
                <button
                  type="button"
                  onClick={() => setShowAmalModal(false)}
                  className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isImportingAmal}
                  className="px-6 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none"
                >
                  {isImportingAmal ? "Ingesting..." : "Ingest Amal Indent"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL 6: CREATE RFQ & VENDOR MATCHING WORKFLOW (PHASE 4)
         ======================================================== */}
      {showCreateRfqModal && rfqRequirement && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/75 flex items-center justify-center p-4">
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] max-w-4xl w-full p-6 sm:p-8 space-y-6 max-h-[92vh] overflow-y-auto">
            {/* Modal Header */}
            <div className="flex justify-between items-start border-b-4 border-[#2C2624] pb-4">
              <div>
                <div className="flex items-center gap-2">
                  <span className="bg-[#B94D24] text-white font-black uppercase text-[10px] px-2 py-0.5 border border-[#2C2624] shadow-[1px_1px_0px_#2C2624]">
                    PHASE 4 RFQ WORKFLOW
                  </span>
                  <span className="font-mono text-xs font-black uppercase px-2 py-0.5 bg-[#2C2624] text-white">
                    {rfqRequirement.requirement_code || rfqRequirement.id}
                  </span>
                  <span className="text-xs font-bold uppercase text-[#2C2624]/70">
                    Project: {rfqRequirement.project_name || "Assigned Project"}
                  </span>
                </div>
                <h2 className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-[#2C2624] mt-1">
                  Create Quotation Request (RFQ)
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowCreateRfqModal(false)}
                className="text-xs font-black uppercase px-2.5 py-1.5 bg-white border-2 border-[#2C2624] hover:bg-[#B94D24] transition"
              >
                [CLOSE]
              </button>
            </div>

            {/* Stepper Indicator */}
            <div className="grid grid-cols-3 border-3 border-[#2C2624] bg-white text-xs font-black uppercase text-center">
              <div className={`p-2.5 border-r-3 border-[#2C2624] ${rfqStep === 1 ? "bg-[#B94D24] text-white" : rfqStep > 1 ? "bg-[#2C2624] text-white" : "bg-white text-[#2C2624]/40"}`}>
                1. Select Line Items
              </div>
              <div className={`p-2.5 border-r-3 border-[#2C2624] ${rfqStep === 2 ? "bg-[#B94D24] text-white" : rfqStep > 2 ? "bg-[#2C2624] text-white" : "bg-white text-[#2C2624]/40"}`}>
                2. Details & Matching
              </div>
              <div className={`p-2.5 ${rfqStep === 3 ? "bg-[#B94D24] text-white" : "bg-white text-[#2C2624]/40"}`}>
                3. Review & Issue RFQ
              </div>
            </div>

            {/* Error Message */}
            {rfqError && (
              <div className="p-3 bg-white border-3 border-[#2C2624] text-xs font-black uppercase text-[#2C2624] shadow-[2px_2px_0px_#2C2624]">
                <span className="bg-[#B94D24] text-white px-1.5 py-0.5 mr-2">NOTICE</span>
                {rfqError}
              </div>
            )}

            {/* STEP 1: SELECT LINE ITEMS */}
            {rfqStep === 1 && (
              <div className="space-y-4">
                <div className="p-3 bg-white border-2 border-[#2C2624] text-xs font-bold uppercase text-[#2C2624]/80">
                  Select which material line items from this requirement to include in this RFQ. You can create multiple trade-specific RFQs from the same requirement (e.g. one for Cement, another for Steel or Masonry).
                </div>

                <div className="border-3 border-[#2C2624] bg-white divide-y-2 divide-black">
                  <div className="p-3 bg-[#2C2624] text-white font-black uppercase text-xs flex justify-between items-center">
                    <span>Available Requirement Line Items ({rfqRequirement.items?.length || 0})</span>
                    <span>Action / Status</span>
                  </div>

                  {rfqRequirement.items?.map((it: any) => {
                    const isChecked = selectedLineItemIds.includes(it.id);
                    const isLocked = Boolean(it.is_in_active_rfq);

                    return (
                      <div
                        key={it.id}
                        className={`p-4 flex items-center justify-between gap-4 transition ${
                          isLocked ? "bg-[#FEF7EC] opacity-70" : isChecked ? "bg-[#B94D24]/10" : "bg-white"
                        }`}
                      >
                        <div className="flex items-center gap-3">
                          <input
                            type="checkbox"
                            disabled={isLocked}
                            checked={isChecked}
                            onChange={(e) => {
                              if (e.target.checked) {
                                setSelectedLineItemIds([...selectedLineItemIds, it.id]);
                              } else {
                                setSelectedLineItemIds(selectedLineItemIds.filter((id) => id !== it.id));
                              }
                            }}
                            className="w-5 h-5 accent-[#B94D24] border-2 border-[#2C2624] cursor-pointer disabled:cursor-not-allowed"
                          />
                          <div>
                            <div className="flex items-center gap-2">
                              <span className="font-black uppercase text-sm text-[#2C2624]">
                                {it.material_name}
                              </span>
                              {isLocked ? (
                                <span className="font-mono text-[9px] font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                                  LOCKED IN {it.active_rfq_number}
                                </span>
                              ) : (
                                <span className="text-[10px] font-black uppercase bg-[#B94D24] text-white px-1.5 py-0.5 border border-[#2C2624]">
                                  AVAILABLE
                                </span>
                              )}
                            </div>
                            <div className="text-xs font-bold text-[#2C2624]/60 uppercase mt-0.5">
                              Subcategory: {it.subcategory_name || "General"} &bull; Unit: {it.unit}
                              {it.spec_notes && ` • Spec: ${it.spec_notes}`}
                            </div>
                          </div>
                        </div>

                        <div className="text-right">
                          <span className="font-mono font-black text-base text-[#2C2624] block">
                            {it.quantity} {it.unit}
                          </span>
                        </div>
                      </div>
                    );
                  })}
                </div>

                <div className="flex justify-between items-center pt-2">
                  <div className="text-xs font-black uppercase">
                    Selected Items: <span className="font-mono text-sm text-[#B94D24]">{selectedLineItemIds.length}</span> of {rfqRequirement.items?.length || 0}
                  </div>
                  <button
                    type="button"
                    disabled={selectedLineItemIds.length === 0 || isLoadingMatches}
                    onClick={handleFetchVendorMatches}
                    className="px-6 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none disabled:opacity-50 disabled:cursor-not-allowed transition"
                  >
                    {isLoadingMatches ? "Matching Local Suppliers..." : "Proceed to Matching & Details \u2192"}
                  </button>
                </div>
              </div>
            )}

            {/* STEP 2: RFQ DETAILS & VENDOR MATCHING */}
            {rfqStep === 2 && (
              <div className="space-y-6">
                {/* RFQ Meta Settings */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1">
                      RFQ Title <span className="text-[#B94D24]">*</span>
                    </label>
                    <input
                      type="text"
                      value={rfqTitle}
                      onChange={(e) => setRfqTitle(e.target.value)}
                      className="w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                      placeholder="e.g. RFQ for Structural Steel & TMT Rebars"
                    />
                  </div>

                  <RfqSubmissionTimingControl id="builder-rfq-window" mode={rfqSubmissionMode}
                    onMode={setRfqSubmissionMode} customIst={rfqCustomClosing} onCustomIst={setRfqCustomClosing}
                    deliveryDate={rfqRequirement?.delivery_date} />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1">
                      Delivery Site Address
                    </label>
                    <input
                      type="text"
                      value={rfqDeliveryAddress}
                      onChange={(e) => setRfqDeliveryAddress(e.target.value)}
                      className="w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                      placeholder="e.g. Asaripallam Construction Site, Nagercoil"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-black uppercase tracking-wider mb-1">
                      Instructions to Vendors
                    </label>
                    <input
                      type="text"
                      value={rfqInstructions}
                      onChange={(e) => setRfqInstructions(e.target.value)}
                      className="w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]"
                      placeholder="e.g. Quote including GST, unloading, and site delivery"
                    />
                  </div>
                </div>

                {/* Vendor Matching Cards */}
                <div className="border-3 border-[#2C2624] p-4 bg-white space-y-4">
                  <div className="flex flex-col sm:flex-row justify-between sm:items-center gap-2 border-b-2 border-[#2C2624] pb-2">
                    <div>
                      <span className="text-xs font-black uppercase tracking-wider">
                        Matched Suppliers ({matchedVendors.length})
                      </span>
                      <p className="text-[11px] font-bold text-[#2C2624]/60 uppercase">
                        Matched via Catalogue Subcategories, Aliases, and Products Summaries
                      </p>
                    </div>
                    <div className="text-xs font-black uppercase">
                      Selected to invite: <span className="font-mono text-[#B94D24]">{selectedVendorIds.length}</span>
                    </div>
                  </div>

                  <p className="text-[11px] font-bold text-[#2C2624]/75">
                    Suggestions do not send anything. Tick only the suppliers you want to invite — each selected supplier gets a separate signed quotation link.
                  </p>

                  {matchedVendors.length === 0 ? (
                    <div className="p-4 border-2 border-[#2C2624] text-center text-xs font-bold uppercase text-[#2C2624]/60">
                      No automated supplier suggestions found for the selected items. You can create the RFQ and select suppliers manually afterwards.
                    </div>
                  ) : (
                    <div className="grid grid-cols-1 md:grid-cols-2 gap-3 max-h-72 overflow-y-auto p-1">
                      {matchedVendors.map((vnd: any) => {
                        const isInvited = selectedVendorIds.includes(vnd.vendor_id);

                        return (
                          <div
                            key={vnd.vendor_id}
                            onClick={() => {
                              if (isInvited) {
                                setSelectedVendorIds(selectedVendorIds.filter((id) => id !== vnd.vendor_id));
                              } else {
                                setSelectedVendorIds([...selectedVendorIds, vnd.vendor_id]);
                              }
                            }}
                            className={`border-2 border-[#2C2624] p-3 cursor-pointer transition relative shadow-[2px_2px_0px_#2C2624] ${
                              isInvited ? "bg-[#B94D24]/15 border-[#2C2624]" : "bg-white hover:bg-[#FEF7EC]"
                            }`}
                          >
                            <div className="flex items-start justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <input
                                  type="checkbox"
                                  checked={isInvited}
                                  onChange={() => {}} // handled by parent div onClick
                                  className="w-4 h-4 accent-[#B94D24] cursor-pointer"
                                />
                                <div>
                                  <h4 className="font-black uppercase text-xs text-[#2C2624]">
                                    {vnd.name}
                                  </h4>
                                  <div className="text-[10px] font-bold text-[#2C2624]/70 uppercase">
                                    📍 {vnd.town}, {vnd.district} {vnd.pincode ? `• ${vnd.pincode}` : ""}
                                  </div>
                                </div>
                              </div>

                              <div className="flex flex-col items-end gap-1">
                                {vnd.is_verified ? (
                                  <span className="text-[9px] font-black uppercase bg-[#2C2624] text-white px-1.5 py-0.5 border border-[#2C2624]">
                                    VERIFIED
                                  </span>
                                ) : (
                                  <span className="text-[9px] font-black uppercase bg-white text-[#2C2624] border border-[#2C2624] px-1.5 py-0.5">
                                    UNVERIFIED
                                  </span>
                                )}
                              </div>
                            </div>

                            {/* Match Type Badge & Explanation */}
                            <div className="mt-2 pt-2 border-t border-[#2C2624]/20 text-[10px]">
                              <div className="flex items-center gap-1.5 mb-1">
                                <span className={`px-1.5 py-0.5 font-black uppercase text-[9px] ${
                                  vnd.match_type === "subcategory_match"
                                    ? "bg-[#B94D24] text-white"
                                    : vnd.match_type === "alias_match"
                                    ? "bg-[#2C2624] text-white"
                                    : "bg-white text-[#2C2624] border border-[#2C2624]"
                                }`}>
                                  {vnd.match_type === "subcategory_match" ? "SUBCATEGORY MATCH" : vnd.match_type === "alias_match" ? "ALIAS MATCH" : "KEYWORD CANDIDATE"}
                                </span>
                              </div>
                              <p className="text-[#2C2624]/70 font-mono text-[9px] truncate">
                                {vnd.match_explanation}
                              </p>
                              <div className="text-[9px] font-bold text-[#2C2624]/60 mt-0.5">
                                Phone: {vnd.phone_masked || "On File"}
                              </div>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                <div className="flex justify-between items-center pt-2">
                  <button
                    type="button"
                    onClick={() => setRfqStep(1)}
                    className="px-4 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white"
                  >
                    &larr; Back to Items
                  </button>
                  <button
                    type="button"
                    onClick={() => setRfqStep(3)}
                    className="px-6 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                  >
                    Proceed to Final Review &rarr;
                  </button>
                </div>
              </div>
            )}

            {/* STEP 3: REVIEW & ISSUE RFQ */}
            {rfqStep === 3 && (
              <div className="space-y-6">
                <div className="border-3 border-[#2C2624] p-4 bg-white space-y-3">
                  <h3 className="font-black uppercase text-sm border-b-2 border-[#2C2624] pb-1">
                    RFQ Specification Summary
                  </h3>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <span className="font-bold text-[#2C2624]/60 block uppercase">RFQ Title:</span>
                      <span className="font-black uppercase">{rfqTitle}</span>
                    </div>
                    <div>
                      <span className="font-bold text-[#2C2624]/60 block uppercase">Submission Deadline:</span>
                      <span className="font-black font-mono uppercase">{submissionTimingLabel(rfqSubmissionMode, rfqCustomClosing)}</span>
                    </div>
                    <div>
                      <span className="font-bold text-[#2C2624]/60 block uppercase">Delivery Location:</span>
                      <span className="font-bold uppercase">{rfqDeliveryAddress || "As per project site"}</span>
                    </div>
                    <div>
                      <span className="font-bold text-[#2C2624]/60 block uppercase">Vendor Instructions:</span>
                      <span className="font-bold">{rfqInstructions || "Standard commercial terms"}</span>
                    </div>
                  </div>
                </div>

                {/* Items in this RFQ */}
                <div className="border-3 border-[#2C2624] bg-white">
                  <div className="p-3 bg-[#2C2624] text-white font-black uppercase text-xs flex justify-between">
                    <span>Line Items Included ({selectedLineItemIds.length})</span>
                    <span>Quantity</span>
                  </div>
                  <div className="divide-y-2 divide-black">
                    {rfqRequirement.items
                      ?.filter((it: any) => selectedLineItemIds.includes(it.id))
                      .map((it: any, idx: number) => (
                        <div key={it.id} className="p-3 flex justify-between items-center text-xs">
                          <div>
                            <span className="font-black uppercase">{idx + 1}. {it.material_name}</span>
                            <span className="text-[10px] font-bold text-[#2C2624]/60 uppercase block">
                              Category: {it.subcategory_name} {it.spec_notes && `• Spec: ${it.spec_notes}`}
                            </span>
                          </div>
                          <span className="font-mono font-black text-sm">{it.quantity} {it.unit}</span>
                        </div>
                      ))}
                  </div>
                </div>

                {/* Invited Suppliers Summary */}
                <div className="border-2 border-[#2C2624] p-3 bg-white text-xs">
                  <span className="font-black uppercase block mb-1">
                    Selected Suppliers to Invite ({selectedVendorIds.length}):
                  </span>
                  <div className="flex flex-wrap gap-1.5">
                    {selectedVendorIds.length === 0 ? (
                      <span className="text-[#2C2624]/60 font-bold uppercase">No suppliers selected yet (can be broadcast later).</span>
                    ) : (
                      matchedVendors
                        .filter((v: any) => selectedVendorIds.includes(v.vendor_id))
                        .map((v: any) => (
                          <span key={v.vendor_id} className="px-2 py-0.5 bg-[#2C2624] text-white font-black uppercase text-[10px]">
                            {v.name} ({v.town})
                          </span>
                        ))
                    )}
                  </div>
                </div>

                <div className="p-3 bg-white border-2 border-[#2C2624] text-[11px] font-bold uppercase text-[#2C2624]/80">
                  Notice: Generating this RFQ assigns a permanent, sequential reference <span className="font-mono font-black text-[#2C2624]">RFQ-NGL-YYYY-XXXX</span> and immediately opens quotation intake for invited suppliers.
                </div>

                <div className="flex justify-between items-center pt-2">
                  <button
                    type="button"
                    onClick={() => setRfqStep(2)}
                    className="px-4 py-2 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white"
                  >
                    &larr; Back to Matching
                  </button>
                  <button
                    type="button"
                    disabled={isSubmittingRfq}
                    onClick={handleSubmitRfq}
                    className="px-8 py-3 bg-[#B94D24] text-white font-black uppercase text-sm border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition disabled:opacity-50"
                  >
                    {isSubmittingRfq ? "Issuing RFQ..." : "\u2713 Confirm & Issue RFQ"}
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {/* ========================================================
          MODAL 7: RFQ DETAIL VIEW (LINE ITEMS & INVITED VENDORS)
         ======================================================== */}
      {selectedRfqDetail && (
        <div className="fixed inset-0 z-50 bg-[#2C2624]/75 flex items-center justify-center p-4">
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] max-w-3xl w-full p-6 sm:p-8 space-y-6 max-h-[92vh] overflow-y-auto">
            <div className="flex justify-between items-start border-b-4 border-[#2C2624] pb-3">
              <div>
                <div className="flex items-center gap-2">
                  <span className="font-mono text-xs font-black uppercase bg-[#B94D24] text-white px-2 py-0.5 border border-[#2C2624] shadow-[1px_1px_0px_#2C2624]">
                    {selectedRfqDetail.rfq_number}
                  </span>
                  <span className="text-[10px] font-black uppercase bg-[#2C2624] text-white px-2 py-0.5">
                    STATUS: {rfqDisplayStatus(selectedRfqDetail, rfqNow)}
                  </span>
                </div>
                <h2 className="text-xl sm:text-2xl font-black uppercase tracking-tight text-[#2C2624] mt-1">
                  {selectedRfqDetail.title}
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setSelectedRfqDetail(null)}
                className="text-xs font-black uppercase px-2.5 py-1 bg-white border-2 border-[#2C2624] hover:bg-[#B94D24]"
              >
                [CLOSE]
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
              <div className="p-3 border-2 border-[#2C2624] bg-white">
                <span className="font-black text-[#2C2624]/60 block uppercase">Associated Requirement & Project</span>
                <div className="font-bold uppercase mt-1">
                  {selectedRfqDetail.requirement_code && (
                    <span className="font-mono font-black text-[#2C2624] block">
                      Requirement: {selectedRfqDetail.requirement_code}
                    </span>
                  )}
                  {selectedRfqDetail.project_name && (
                    <span className="text-[#2C2624]/80 block mt-0.5">
                      Project: {selectedRfqDetail.project_name} ({selectedRfqDetail.project_code || ""})
                    </span>
                  )}
                </div>
              </div>

              <div className="p-3 border-2 border-[#2C2624] bg-white">
                <span className="font-black text-[#2C2624]/60 block uppercase">Commercial Parameters</span>
                <div className="font-bold uppercase mt-1">
                  Created: {formatRfqTime(selectedRfqDetail.created_at)}
                  <br />Submission closes: {formatRfqTime(rfqSubmissionTimestamp(selectedRfqDetail))}
                </div>
                <RfqCollectionWindow rfq={selectedRfqDetail} manage readOnly={!isRfqSubmissionOpen(selectedRfqDetail, rfqNow)} />
                {selectedRfqDetail.delivery_address && (
                  <div className="text-[#2C2624]/70 mt-0.5">
                    📍 {selectedRfqDetail.delivery_address}
                  </div>
                )}
              </div>
            </div>

            {/* Line Items Table */}
            <div className="border-3 border-[#2C2624] bg-white">
              <div className="p-3 bg-[#2C2624] text-white font-black uppercase tracking-wider text-xs flex justify-between">
                <span>Material Line Items ({selectedRfqDetail.line_items?.length || 0})</span>
                <span>Requested Quantity</span>
              </div>
              <div className="divide-y-2 divide-black">
                {selectedRfqDetail.line_items?.map((it: any, idx: number) => (
                  <div key={it.rfq_line_item_id || idx} className="p-3 flex justify-between items-center text-xs">
                    <div>
                      <div className="font-black uppercase text-[#2C2624]">
                        {idx + 1}. {it.material_name}
                      </div>
                      <div className="text-[10px] font-bold text-[#2C2624]/60 uppercase">
                        Subcategory: {it.subcategory_name || "General"}
                        {it.spec_notes && ` • Spec: ${it.spec_notes}`}
                      </div>
                    </div>
                    <span className="font-mono font-black text-sm text-[#2C2624]">
                      {it.quantity} {it.unit}
                    </span>
                  </div>
                ))}
              </div>
            </div>

            {/* Vendor selection & signed invitations */}
            {isRfqSubmissionOpen(selectedRfqDetail, rfqNow) ? (
              <VendorInviteLinksPanel
                rfqId={selectedRfqDetail.id}
                rfqNumber={selectedRfqDetail.rfq_number}
                title={selectedRfqDetail.title}
                token={token}
                initialInvitations={selectedRfqDetail.invited_vendors || []}
              />
            ) : (
              <section className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-xs space-y-2">
                <h3 className="font-black uppercase">Historical RFQ · submissions closed</h3>
                <p>No new invitations or quotations can be submitted. Existing supplier responses and permissions are recorded.</p>
                {(selectedRfqDetail.invited_vendors || []).map((vendor: any) =>
                  <p key={vendor.invitation_id}>{vendor.vendor_name} · {vendor.status}</p>)}
                <Link href={`/portal/builder/rfqs/${encodeURIComponent(selectedRfqDetail.id)}`} className="font-black underline">View full historical details</Link>
              </section>
            )}

            <div className="pt-4 border-t-3 border-[#2C2624] flex flex-wrap justify-between items-center gap-3">
              <div className="flex flex-wrap items-center gap-3">
                {isRfqSubmissionOpen(selectedRfqDetail, rfqNow) && isRfqCancellable(selectedRfqDetail.status) && (
                  <button
                    type="button"
                    onClick={() => handleCancelRfq(selectedRfqDetail.id)}
                    disabled={cancellingRfqId === selectedRfqDetail.id}
                    className="px-5 py-2.5 bg-white text-[#7D301A] font-black uppercase text-xs border-2 border-[#7D301A] shadow-[2px_2px_0px_#2C2624] hover:bg-[#7D301A] hover:text-white transition disabled:opacity-60"
                  >
                    {cancellingRfqId === selectedRfqDetail.id ? "Cancelling..." : "Cancel RFQ"}
                  </button>
                )}
                <Link
                  href={`/portal/builder/rfqs/${selectedRfqDetail.id}/compare`}
                  className="px-5 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                >
                  Compare Quotations &rarr;
                </Link>
              </div>
              <button
                type="button"
                onClick={() => setSelectedRfqDetail(null)}
                className="px-5 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
              >
                Close
              </button>
            </div>
          </div>
        </div>
      )}

      {selectedPoId && (
        <PurchaseOrderDetailModal
          poId={selectedPoId}
          token={token}
          roleMode="builder"
          onClose={() => setSelectedPoId(null)}
          onUpdated={() => loadDashboardData(token)}
        />
      )}
    </div>
  );
}
