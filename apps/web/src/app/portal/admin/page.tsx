"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

type AdminTab = "overview" | "verifications" | "listings" | "catalogue_submissions" | "vendors" | "mappings" | "catalogue_review" | "duplicates" | "builders" | "integrations" | "materials" | "audit_logs" | "whatsapp" | "users" | "orgs" | "procurement";

function formatAdminDate(value: any): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}

export default function AdminConsolePage() {
  const [activeTab, setActiveTab] = useState<AdminTab>("overview");
  const [overview, setOverview] = useState<any>(null);
  const [overviewError, setOverviewError] = useState<string | null>(null);
  const [verifications, setVerifications] = useState<any[]>([]);
  const [productListings, setProductListings] = useState<any[]>([]);
  const [verifFilter, setVerifFilter] = useState<"all" | "pending" | "approved" | "rejected" | "correction_requested">("all");
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [vendorsList, setVendorsList] = useState<any[]>([]);
  const [vendorPage, setVendorPage] = useState(1);
  const [vendorTotal, setVendorTotal] = useState(0);
  const [vendorSearch, setVendorSearch] = useState("");
  const [vendorStatus, setVendorStatus] = useState("");
  const [vendorLoading, setVendorLoading] = useState(false);
  const [vendorError, setVendorError] = useState<string | null>(null);
  const [mappingsList, setMappingsList] = useState<any[]>([]);
  const [catalogueReview, setCatalogueReview] = useState<any>(null);
  const [catalogueReviewBusy, setCatalogueReviewBusy] = useState(false);
  const [catalogueReviewError, setCatalogueReviewError] = useState<string | null>(null);
  const [catalogueSubmissions, setCatalogueSubmissions] = useState<any[]>([]);
  const [submissionFilter, setSubmissionFilter] = useState<string>("");
  const [activeSubmission, setActiveSubmission] = useState<any>(null);
  const [submissionLoading, setSubmissionLoading] = useState<boolean>(false);
  const [submissionBusy, setSubmissionBusy] = useState<boolean>(false);
  const [submissionError, setSubmissionError] = useState<string | null>(null);
  const [submissionNotice, setSubmissionNotice] = useState<string | null>(null);
  const [expandedSubmissionRow, setExpandedSubmissionRow] = useState<string | null>(null);
  const [rowMapDrafts, setRowMapDrafts] = useState<Record<string, any>>({});
  const [submissionSubcategories, setSubmissionSubcategories] = useState<any[]>([]);
  const [duplicatesList, setDuplicatesList] = useState<any[]>([]);
  const [buildersList, setBuildersList] = useState<any[]>([]);
  const [integrationsList, setIntegrationsList] = useState<any[]>([]);
  const [integrationSummary, setIntegrationSummary] = useState<any>(null);
  const [integrationNotifications, setIntegrationNotifications] = useState<any>(null);
  const [integrationStatusFilter, setIntegrationStatusFilter] = useState<string>("all");
  const [integrationProviderFilter, setIntegrationProviderFilter] = useState<string>("");
  const [integrationOrgFilter, setIntegrationOrgFilter] = useState<string>("");
  const [integrationSearch, setIntegrationSearch] = useState<string>("");
  const [integrationBusyId, setIntegrationBusyId] = useState<string | null>(null);
  const [integrationError, setIntegrationError] = useState<string | null>(null);
  const [integrationNotice, setIntegrationNotice] = useState<string | null>(null);
  const [expandedIntegrationId, setExpandedIntegrationId] = useState<string | null>(null);
  const [categoriesList, setCategoriesList] = useState<any[]>([]);
  const [waProvider, setWaProvider] = useState<any>(null);
  const [waTemplates, setWaTemplates] = useState<any[]>([]);
  const [waMessages, setWaMessages] = useState<any[]>([]);
  const [waStatusFilter, setWaStatusFilter] = useState<string>("");
  const [usersList, setUsersList] = useState<any[]>([]);
  const [orgsList, setOrgsList] = useState<any[]>([]);
  const [adminBusy, setAdminBusy] = useState(false);
  const [adminError, setAdminError] = useState<string | null>(null);
  const [adminToken, setAdminToken] = useState<string>("");
  const [isLoggedIn, setIsLoggedIn] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);

  // Secure login state
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  // Add Material Form State
  const [newMatName, setNewMatName] = useState("");
  const [newMatCatId, setNewMatCatId] = useState("");
  const [newMatSubId, setNewMatSubId] = useState("");
  const [newMatSubcategories, setNewMatSubcategories] = useState<any[]>([]);
  const [newMatUnit, setNewMatUnit] = useState("Unit");
  const [newMatSpec, setNewMatSpec] = useState("");
  const [addMatSuccess, setAddMatSuccess] = useState<string | null>(null);
  const [addMatError, setAddMatError] = useState<string | null>(null);
  const [isAddingMat, setIsAddingMat] = useState(false);

  const [adminRequirements, setAdminRequirements] = useState<any[]>([]);
  const [adminRequirementsError, setAdminRequirementsError] = useState<string | null>(null);
  const [adminRequirementsLoading, setAdminRequirementsLoading] = useState(true);
  const [procurementHistory, setProcurementHistory] = useState<any>(null);
  const [procurementLoading, setProcurementLoading] = useState(false);
  const [procurementQuery, setProcurementQuery] = useState("");
  const [procurementStatus, setProcurementStatus] = useState("");
  const [procurementError, setProcurementError] = useState<string | null>(null);
  const [expandedProcurementPoId, setExpandedProcurementPoId] = useState<string | null>(null);
  const [adminRfqs, setAdminRfqs] = useState<any>(null);
  const [rfqStatus, setRfqStatus] = useState("active");
  const [rfqOffset, setRfqOffset] = useState(0);
  const [rfqRefresh, setRfqRefresh] = useState(0);
  const [rfqLoading, setRfqLoading] = useState(false);
  const [rfqError, setRfqError] = useState<string | null>(null);

  const refreshAdminRequirements = async (token: string) => {
    setAdminRequirementsLoading(true);
    setAdminRequirementsError(null);
    try {
      const data = await fetchApi<any>("/admin/requirements?limit=100", { headers: { Authorization: `Bearer ${token}` } });
      if (!Array.isArray(data?.requirements)) throw new Error("Unexpected requirements response");
      setAdminRequirements(data.requirements);
    } catch (err: any) {
      setAdminRequirements([]);
      setAdminRequirementsError(err?.message || "Unable to load recent builder requirements");
    } finally {
      setAdminRequirementsLoading(false);
    }
  };

  const refreshCatalogueReview = async (token: string) => {
    setCatalogueReviewError(null);
    try {
      const data = await fetchApi<any>("/admin/catalogue/review?limit=100", { headers: { Authorization: `Bearer ${token}` } });
      if (!Array.isArray(data?.review_items)) throw new Error("Unexpected catalogue review response");
      setCatalogueReview(data);
    } catch (err: any) {
      setCatalogueReview(null);
      setCatalogueReviewError(err?.message || "Unable to load the catalogue review queue");
    }
  };

  const loadAdminData = async (token: string) => {
    try {
      const authHeaders = { Authorization: `Bearer ${token}` };
      const [ov, verifs, pListings, logs, vends, maps, dups, blds, cats, waProv, waTpl, waMsgs, usrs, orgs, intgs] = await Promise.all([
        fetchApi<any>("/admin/overview", { headers: authHeaders }).then((d) => { setOverviewError(null); return d; }).catch((e) => { setOverviewError(e?.message || "Unable to load overview"); return null; }),
        fetchApi<any>("/admin/verifications", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/admin/listings?status=pending_review&limit=100", { headers: authHeaders }).catch(() => ({ listings: [] })),
        fetchApi<any>("/admin/audit-logs", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/admin/vendors?limit=50&page=1", { headers: authHeaders }).catch(() => ({ vendors: [] })),
        fetchApi<any>("/admin/mappings?mapping_status=candidate&limit=100", { headers: authHeaders }).catch(() => ({ mappings: [] })),
        fetchApi<any>("/admin/duplicate-reviews", { headers: authHeaders }).catch(() => ({ vendors: [] })),
        fetchApi<any>("/admin/builders", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/catalogue/categories").catch(() => []),
        fetchApi<any>("/notifications/whatsapp/provider-status", { headers: authHeaders }).catch(() => null),
        fetchApi<any>("/notifications/whatsapp/templates", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/notifications/whatsapp/messages?limit=100", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/admin/users", { headers: authHeaders }).catch(() => ({ users: [] })),
        fetchApi<any>("/admin/organizations", { headers: authHeaders }).catch(() => ({ organizations: [] })),
        fetchApi<any>("/admin/integrations", { headers: authHeaders }).then((d) => { setIntegrationError(null); return d; }).catch((e) => { setIntegrationError(e?.message || "Unable to load integrations"); return null; }),
      ]);

      setOverview(ov);
      setVerifications(verifs || []);
      setProductListings(pListings?.listings || []);
      setAuditLogs(logs || []);
      setVendorsList(vends?.vendors || []);
      setVendorTotal(Number(vends?.total ?? vends?.vendors?.length ?? 0));
      setMappingsList(maps?.mappings || []);
      setDuplicatesList(dups?.vendors || []);
      setBuildersList(blds || []);
      setIntegrationsList(intgs?.integrations || []);
      setIntegrationSummary(intgs?.summary || null);
      setIntegrationNotifications(intgs?.notifications || null);
      setCategoriesList(cats || []);
      setWaProvider(waProv);
      setWaTemplates(waTpl || []);
      setWaMessages(waMsgs || []);
      setUsersList(usrs?.users || []);
      setOrgsList(orgs?.organizations || []);
      void refreshAdminRequirements(token);
      void refreshCatalogueReview(token);
      fetchApi<any>("/admin/catalogue/submissions", { headers: authHeaders })
        .then((res) => setCatalogueSubmissions(res?.submissions || []))
        .catch(() => setCatalogueSubmissions([]));
      if (cats && cats.length > 0 && !newMatCatId) {
        setNewMatCatId(cats[0].id);
      }

      setIsLoggedIn(true);
      setAdminToken(token);
    } catch (err: any) {
      console.error("Error loading admin data:", err);
      setIsLoggedIn(false);
      setAdminToken("");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    try {
      const token = localStorage.getItem("nb_token");
      const userStr = localStorage.getItem("nb_user");
      if (token && userStr) {
        const user = JSON.parse(userStr);
        if (user.role === "admin") {
          loadAdminData(token);
          return;
        }
        // Client hints never grant access; clear stale non-admin credentials
        // from the admin surface. Server APIs independently enforce admin role.
        localStorage.removeItem("nb_token");
        localStorage.removeItem("nb_user");
      }
    } catch (e) {
      console.error(e);
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    if (activeTab !== "procurement" || !adminToken) return;
    let cancelled = false;
    (async () => {
      setProcurementLoading(true);
      setProcurementError(null);
      try {
        const params = new URLSearchParams();
        params.set("limit", "100");
        if (procurementQuery.trim()) params.set("q", procurementQuery.trim());
        if (procurementStatus) params.set("status", procurementStatus);
        const data: any = await fetchApi(`/procurement/history?${params.toString()}`, {
          headers: { Authorization: `Bearer ${adminToken}` },
        });
        if (!cancelled) setProcurementHistory(data);
      } catch (err: any) {
        if (!cancelled) setProcurementError(err.message || "Could not load procurement oversight data.");
      } finally {
        if (!cancelled) setProcurementLoading(false);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeTab, adminToken, procurementQuery, procurementStatus]);

  useEffect(() => {
    if (activeTab !== "procurement" || !adminToken) return;
    let cancelled = false;
    setRfqLoading(true); setRfqError(null);
    const params = new URLSearchParams({ status: rfqStatus, limit: "50", offset: String(rfqOffset) });
    if (procurementQuery.trim()) params.set("q", procurementQuery.trim());
    fetchApi<any>("/admin/rfqs?" + params.toString(), { headers: { Authorization: "Bearer " + adminToken } })
      .then((data) => { if (!cancelled) setAdminRfqs(data); })
      .catch((e) => { if (!cancelled) { setAdminRfqs(null); setRfqError(e?.message || "Unable to load RFQs"); } })
      .finally(() => { if (!cancelled) setRfqLoading(false); });
    return () => { cancelled = true; };
  }, [activeTab, adminToken, rfqStatus, rfqOffset, rfqRefresh, procurementQuery]);

  useEffect(() => {
    if (activeTab !== "vendors" || !adminToken) return;
    let cancelled = false;
    setVendorLoading(true);
    setVendorError(null);
    const params = new URLSearchParams({ page: String(vendorPage), limit: "50", q: vendorSearch, verification_status: vendorStatus });
    fetchApi<any>(`/admin/vendors?${params.toString()}`, { headers: { Authorization: `Bearer ${adminToken}` } })
      .then((data) => {
        if (cancelled) return;
        setVendorsList(data?.vendors || []);
        setVendorTotal(Number(data?.total ?? 0));
      })
      .catch((err: any) => { if (!cancelled) setVendorError(err?.message || "Could not load suppliers"); })
      .finally(() => { if (!cancelled) setVendorLoading(false); });
    return () => { cancelled = true; };
  }, [activeTab, adminToken, vendorPage, vendorSearch, vendorStatus]);

  const handleAdminLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoginError(null);

    // The admin identifier is a registered email address; a bare username
    // (e.g. "admin") can never authenticate. Reject it client-side with a
    // clear, safe message rather than a misleading "incorrect password".
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email.trim()) {
      setLoginError("Enter the platform administrator email address.");
      return;
    }
    if (!emailRe.test(email.trim())) {
      setLoginError("Sign in with the admin email address (e.g. admin@company.com). A bare username is not recognised.");
      return;
    }

    setIsSubmitting(true);

    try {
      const formData = new URLSearchParams();
      formData.append("username", email.trim());
      formData.append("password", password);

      const res = await fetchApi<any>("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData.toString(),
      });

      if (res.role !== "admin") {
        throw new Error("Access Denied: This console is strictly reserved for authorized platform administrators.");
      }

      localStorage.setItem("nb_token", res.access_token);
      localStorage.setItem("nb_user", JSON.stringify(res));
      await loadAdminData(res.access_token);
    } catch (err: any) {
      setLoginError(err.message || "Admin authentication failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  const loadIntegrations = async (token: string = adminToken) => {
    const params = new URLSearchParams();
    if (integrationStatusFilter) params.set("status", integrationStatusFilter);
    if (integrationProviderFilter.trim()) params.set("provider", integrationProviderFilter.trim());
    if (integrationOrgFilter.trim()) params.set("org_id", integrationOrgFilter.trim());
    if (integrationSearch.trim()) params.set("q", integrationSearch.trim());
    const query = params.toString();
    try {
      const data = await fetchApi<any>(`/admin/integrations${query ? `?${query}` : ""}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setIntegrationsList(data?.integrations || []);
      setIntegrationSummary(data?.summary || null);
      setIntegrationNotifications(data?.notifications || null);
      setIntegrationError(null);
    } catch (err: any) {
      setIntegrationError(err?.message || "Unable to load integrations");
    }
  };

  const runIntegrationAction = async (
    integrationId: string,
    path: string,
    label: string,
    successMessage: string,
    body: Record<string, any> = {}
  ) => {
    if (typeof window !== "undefined" && !window.confirm(`${label}? This action is recorded in the audit log.`)) {
      return;
    }
    setIntegrationBusyId(integrationId);
    setIntegrationError(null);
    setIntegrationNotice(null);
    try {
      await fetchApi(path, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(body),
      });
      setIntegrationNotice(successMessage);
      await loadIntegrations();
    } catch (err: any) {
      setIntegrationError(err?.message || `${label} failed`);
    } finally {
      setIntegrationBusyId(null);
    }
  };

  const handleToggleVerifyVendor = async (vendorId: string, verified: boolean) => {
    const reason = window.prompt(verified ? "Enter a reason for granting verification:" : "Enter a reason for revoking verification:");
    if (!reason?.trim()) return;
    setAdminBusy(true);
    setVendorError(null);
    try {
      const res: any = await fetchApi(`/admin/vendors/${vendorId}/verification`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ is_verified: verified, reason: reason.trim() }),
      });
      setVendorsList((prev) =>
        prev.map((v) => (v.id === vendorId ? { ...v, ...res } : v))
      );
    } catch (err: any) {
      setVendorError(err?.message || "Could not change verification");
    } finally {
      setAdminBusy(false);
    }
  };

  const handleSetTrustLevel = async (vendorId: string, trustLevel: string) => {
    setAdminBusy(true);
    setAdminError(null);
    try {
      const res: any = await fetchApi(`/admin/vendors/${vendorId}/trust-level`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ trust_level: trustLevel }),
      });
      setVendorsList((prev) =>
        prev.map((v) =>
          v.id === vendorId
            ? { ...v, trust_level: res.trust_level, is_verified: res.is_verified, verification_status: res.verification_status }
            : v
        )
      );
    } catch (err: any) {
      setAdminError(err.message || "Could not update trust level.");
    } finally {
      setAdminBusy(false);
    }
  };

  const handleUpdateUser = async (userId: string, patch: any) => {
    setAdminBusy(true);
    setAdminError(null);
    try {
      const res: any = await fetchApi(`/admin/users/${userId}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(patch),
      });
      setUsersList((prev) => prev.map((u) => (u.id === userId ? { ...u, ...res } : u)));
    } catch (err: any) {
      setAdminError(err.message || "Could not update user.");
    } finally {
      setAdminBusy(false);
    }
  };

  const handleToggleOrganization = async (orgId: string) => {
    const target = orgsList.find((o) => o.id === orgId);
    if (!target || target.org_type === "admin") return;
    if (!window.confirm(target.is_active ? "Suspend this organisation and revoke all member sessions?" : "Reactivate this organisation?")) return;
    setAdminBusy(true);
    setAdminError(null);
    try {
      const res: any = await fetchApi(`/admin/organizations/${orgId}/toggle-active`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ is_active: !target.is_active }),
      });
      setOrgsList((prev) => prev.map((o) => (o.id === orgId ? { ...o, is_active: res.is_active } : o)));
    } catch (err: any) {
      setAdminError(err.message || "Could not update organisation.");
    } finally {
      setAdminBusy(false);
    }
  };

  const handleUpdateOrganization = async (org: any, autoInr: string, secondInr: string) => {
    setAdminBusy(true);
    setAdminError(null);
    try {
      const res: any = await fetchApi(`/admin/organizations/${org.id}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          auto_approve_under_paise: Math.round(Number(autoInr) * 100),
          second_approval_above_paise: Math.round(Number(secondInr) * 100),
        }),
      });
      setOrgsList((prev) => prev.map((o) => (o.id === org.id ? { ...o, ...res } : o)));
    } catch (err: any) {
      setAdminError(err.message || "Could not update approval thresholds.");
    } finally {
      setAdminBusy(false);
    }
  };

  useEffect(() => {
    let cancelled = false;
    setNewMatSubId("");
    setNewMatSubcategories([]);
    if (activeTab !== "materials" || !newMatCatId) return;
    fetchApi<any>(`/catalogue/categories/${encodeURIComponent(newMatCatId)}/subcategories`)
      .then((result) => { if (!cancelled) setNewMatSubcategories(Array.isArray(result) ? result : result?.items || result?.subcategories || []); })
      .catch(() => { if (!cancelled) setAddMatError("Unable to load subcategories. Refresh and try again."); });
    return () => { cancelled = true; };
  }, [activeTab, newMatCatId]);

  const handleAddMaterial = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddMatSuccess(null);
    setAddMatError(null);
    if (!newMatName.trim()) {
      setAddMatError("Material name is required");
      return;
    }
    if (!newMatCatId || !newMatSubId) {
      setAddMatError("Choose the correct category and subcategory");
      return;
    }
    setIsAddingMat(true);
    try {
      const res: any = await fetchApi("/admin/materials", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({
          name: newMatName.trim(),
          category_id: newMatCatId,
          subcategory_id: newMatSubId,
          unit: newMatUnit.trim() || "Unit",
          spec: newMatSpec.trim() || null,
        }),
      });
      setAddMatSuccess(`Material "${res.name}" successfully added to the platform catalogue!`);
      setNewMatName("");
      setNewMatSpec("");
      // Refresh overview
      const ov = await fetchApi("/admin/overview", { headers: { Authorization: `Bearer ${adminToken}` } });
      setOverview(ov);
    } catch (err: any) {
      setAddMatError(err.message || "Failed to add material");
    } finally {
      setIsAddingMat(false);
    }
  };

  const handleAdminSignOut = () => {
    localStorage.removeItem("nb_token");
    localStorage.removeItem("nb_user");
    setIsLoggedIn(false);
    setAdminToken("");
    setOverview(null);
  };

  const handleReviewMapping = async (mappingType: string, mappingId: string, decision: "verified" | "rejected") => {
    try {
      await fetchApi("/admin/mappings/review", {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ mapping_type: mappingType, mapping_id: mappingId, decision }),
      });
      setMappingsList((prev) => prev.filter((m) => m.id !== mappingId));
    } catch (err: any) {
      alert(`Review failed: ${err.message}`);
    }
  };

  const handleCatalogueReviewAction = async (reviewId: string, action: "approve" | "reject" | "request_verification") => {
    let reason = "Approved via Admin Catalogue Review Console";
    if (action !== "approve") {
      const promptText = action === "reject"
        ? "Enter reason for rejecting this catalogue record:"
        : "Enter the verification information still required:";
      const response = window.prompt(promptText);
      if (!response || !response.trim()) return;
      reason = response.trim();
    }
    setCatalogueReviewBusy(true);
    setAdminError(null);
    try {
      const result = await fetchApi<any>(`/admin/catalogue/review/source-mappings/${reviewId}/transition`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ action, reason }),
      });
      setCatalogueReview((prev: any) => prev ? {
        ...prev,
        review_items: (prev.review_items || []).flatMap((item: any) =>
          item.id !== reviewId ? [item] : action === "request_verification" ? [{ ...item, mapping_status: result.mapping_status }] : []
        ),
      } : prev);
      await refreshCatalogueReview(adminToken);
    } catch (err: any) {
      setAdminError(err?.message || "Catalogue review action failed");
      alert(`Catalogue review failed: ${err.message}`);
    } finally {
      setCatalogueReviewBusy(false);
    }
  };

  const handleReviewVerification = async (verificationId: string, decision: "approve" | "reject" | "request_correction") => {
    const promptText = decision === "approve" ? "Enter verification approval notes:" :
      decision === "reject" ? "Enter the reason for rejection:" : "Describe the evidence corrections required:";
    const reason = window.prompt(promptText);
    if (!reason?.trim()) return;
    setAdminBusy(true);
    setAdminError(null);
    try {
      await fetchApi(`/admin/verifications/${verificationId}/review`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ decision, reason: reason.trim(), notes: reason.trim() }),
      });
      await loadAdminData(adminToken);
      setVendorPage(1);
    } catch (err: any) {
      setAdminError(err?.message || "Verification review failed");
    } finally {
      setAdminBusy(false);
    }
  };

  const refreshCatalogueSubmissions = async (filterOverride?: string) => {
    const status = filterOverride !== undefined ? filterOverride : submissionFilter;
    const qs = status ? `?status=${encodeURIComponent(status)}` : "";
    const res = await fetchApi<any>(`/admin/catalogue/submissions${qs}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    setCatalogueSubmissions(res?.submissions || []);
  };

  const openCatalogueSubmission = async (submissionId: string) => {
    setSubmissionLoading(true);
    setSubmissionError(null);
    setSubmissionNotice(null);
    setExpandedSubmissionRow(null);
    setRowMapDrafts({});
    setSubmissionSubcategories([]);
    try {
      const detail = await fetchApi<any>(`/admin/catalogue/submissions/${submissionId}`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      setActiveSubmission(detail);
    } catch (err: any) {
      setSubmissionError(err?.message || "Could not load catalogue submission.");
    } finally {
      setSubmissionLoading(false);
    }
  };

  const refreshActiveCatalogueSubmission = async (submissionId: string) => {
    const detail = await fetchApi<any>(`/admin/catalogue/submissions/${submissionId}`, {
      headers: { Authorization: `Bearer ${adminToken}` },
    });
    setActiveSubmission(detail);
    await refreshCatalogueSubmissions().catch(() => {});
  };

  const handleAdminSubmissionReview = async (
    submissionId: string,
    decision: "approved" | "rejected" | "request_correction",
    opts: { rowIds?: string[]; presetReason?: string } = {}
  ) => {
    let reason = opts.presetReason || "";
    if (decision !== "approved") {
      const prompted = window.prompt(
        decision === "rejected"
          ? "Enter rejection reason (required):"
          : "Describe the corrections required (required):"
      );
      if (!prompted || !prompted.trim()) {
        setSubmissionError("A reason is required for rejection or correction requests.");
        return;
      }
      reason = prompted.trim();
    } else if (!reason) {
      reason = "Approved by administrator";
    }
    setSubmissionBusy(true);
    setSubmissionError(null);
    setSubmissionNotice(null);
    try {
      const updated = await fetchApi<any>(`/admin/catalogue/submissions/${submissionId}/review`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ decision, reason, row_ids: opts.rowIds }),
      });
      setActiveSubmission(updated);
      setSubmissionNotice(
        `Decision recorded: ${decision === "approved" ? "Approved" : decision === "rejected" ? "Rejected" : "Corrections requested"}. Status: ${String(updated.submission_status || updated.approval_status || "").replace(/_/g, " ")}.`
      );
      await refreshCatalogueSubmissions().catch(() => {});
    } catch (err: any) {
      setSubmissionError(err?.message || "Review action failed.");
    } finally {
      setSubmissionBusy(false);
    }
  };

  const handleAdminPublishSubmission = async (submissionId: string, opts: { rowIds?: string[]; idempotencyKey?: string } = {}) => {
    if (typeof window !== "undefined" && !window.confirm("Publish all approved records to the public catalogue? Pending and rejected records will not be published.")) {
      return;
    }
    setSubmissionBusy(true);
    setSubmissionError(null);
    setSubmissionNotice(null);
    try {
      const res = await fetchApi<any>(`/admin/catalogue/submissions/${submissionId}/publish`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ row_ids: opts.rowIds, idempotency_key: opts.idempotencyKey }),
      });
      setSubmissionNotice(
        res.already_published
          ? "Approved records were already published (no duplicate publication created)."
          : `Published ${res.published_rows} approved record(s). Submission status: ${String(res.submission_status || "").replace(/_/g, " ")}.`
      );
      await refreshActiveCatalogueSubmission(submissionId);
    } catch (err: any) {
      setSubmissionError(err?.message || "Publication failed.");
    } finally {
      setSubmissionBusy(false);
    }
  };

  const handleAdminMapRow = async (submissionId: string, rowId: string, patch: any) => {
    setSubmissionBusy(true);
    setSubmissionError(null);
    setSubmissionNotice(null);
    try {
      await fetchApi(`/admin/catalogue/submissions/${submissionId}/rows/${rowId}`, {
        method: "PATCH",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(patch),
      });
      await refreshActiveCatalogueSubmission(submissionId);
      setSubmissionNotice("Row mapping updated and revalidated.");
    } catch (err: any) {
      setSubmissionError(err?.message || "Could not update row mapping.");
    } finally {
      setSubmissionBusy(false);
    }
  };

  const handleAdminProposalReview = async (submissionId: string, proposalId: string, body: any) => {
    if (["reject", "rejected"].includes(body.decision)) {
      const prompted = window.prompt("Enter reason for rejecting this proposed category:");
      if (!prompted || !prompted.trim()) return;
      body = { ...body, notes: prompted.trim() };
    }
    setSubmissionBusy(true);
    setSubmissionError(null);
    setSubmissionNotice(null);
    try {
      const res = await fetchApi<any>(`/admin/catalogue/submissions/${submissionId}/category-proposals/${proposalId}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify(body),
      });
      await refreshActiveCatalogueSubmission(submissionId);
      await loadAdminData(adminToken).catch(() => {});
      setSubmissionNotice(`Category proposal ${String(res.status || body.decision).replace(/_/g, " ")}.`);
    } catch (err: any) {
      setSubmissionError(err?.message || "Could not review category proposal.");
    } finally {
      setSubmissionBusy(false);
    }
  };

  const handleAdminSourceDownload = async (submissionId: string) => {
    setSubmissionError(null);
    try {
      const res = await fetchApi<any>(`/admin/catalogue/submissions/${submissionId}/source-download-url`, {
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      if (!res?.url) throw new Error("Source file URL unavailable");
      const response = await fetch(res.url, { headers: { Authorization: `Bearer ${adminToken}` } });
      if (!response.ok) throw new Error("Could not download source file");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = activeSubmission?.source_file?.filename || activeSubmission?.filename || "catalogue-source";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setSubmissionError(err?.message || "Could not download source file.");
    }
  };

  const loadSubmissionSubcategories = async (categoryId: string) => {
    if (!categoryId) {
      setSubmissionSubcategories([]);
      return;
    }
    try {
      const res = await fetchApi<any>(`/catalogue/categories/${categoryId}/subcategories`);
      setSubmissionSubcategories(Array.isArray(res) ? res : res?.subcategories || []);
    } catch {
      setSubmissionSubcategories([]);
    }
  };

  const handleReviewProductListing = async (listingId: string, decision: "approved" | "rejected") => {
    try {
      await fetchApi(`/admin/listings/${listingId}/review`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ decision, notes: decision === "approved" ? "Approved by Admin" : "Rejected by Admin" }),
      });
      setProductListings((prev) => prev.filter((item) => item.id !== listingId));
    } catch (err: any) {
      alert(`Listing review failed: ${err.message}`);
    }
  };

  if (loading) {
    return (
      <div className="portal-shell max-w-7xl mx-auto px-4 py-20 text-center font-black uppercase text-sm">
        Verifying administrative authorization...
      </div>
    );
  }

  if (!isLoggedIn) {
    // Client-side role hints are never authorization. The dedicated admin
    // login route handles credentials; admin APIs still enforce role server-side.
    if (typeof window !== "undefined") {
      window.location.replace("/login/admin");
    }
    return (
      <div className="portal-shell mx-auto max-w-md px-4 py-16">
        <div className="border-4 border-[#2C2624] bg-white p-6 text-center shadow-[4px_4px_0px_#2C2624]">
          <p className="text-xs font-black uppercase tracking-wide text-[#2C2624]">
            Redirecting to admin sign-in…
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="portal-shell max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8 animate-in fade-in duration-150">
      {/* Header */}
      <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] flex flex-col md:flex-row justify-between md:items-center gap-4">
        <div>
          <div className="inline-block bg-[#FFE1C3] text-[#2C2624] px-2 py-0.5 text-xs font-black uppercase tracking-wider border border-[#2C2624] mb-1">
            GOVERNANCE & SYSTEM OPERATIONS
          </div>
          <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-[#2C2624]">
            Platform Admin Console
          </h1>
          <p className="text-xs font-bold text-[#2C2624]">
            Connect and Build B2B Construction Procurement Marketplace &bull; Full Catalog &amp; User Oversight
          </p>
        </div>

        {/* Multi-Portal View Switcher Buttons for Admin */}
        <div className="flex flex-wrap items-center gap-2 sm:gap-3">
          <Link
            href="/portal/builder"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] transition"
          >
            <span>🏗️</span>
            <span>Open Builder Portal &rarr;</span>
          </Link>
          <Link
            href="/portal/vendor"
            className="inline-flex items-center gap-1.5 px-3.5 py-2 bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] transition"
          >
            <span>🚛</span>
            <span>Open Supplier Portal &rarr;</span>
          </Link>
          <Link href="/portal/admin/security" className="px-3.5 py-2 text-xs font-black uppercase bg-white text-[#2C2624] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]">
            Account Security
          </Link>
          <button
            onClick={handleAdminSignOut}
            className="px-3.5 py-2 text-xs font-black uppercase bg-white hover:bg-[#B94D24] text-[#7D301A] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
          >
            Sign Out
          </button>
        </div>
      </div>

      {/* Admin Navigation Tabs */}
      <div className="flex flex-wrap gap-2 border-b-4 border-[#2C2624] pb-3">
        {[
          { id: "overview", label: "📊 Overview & Metrics" },
          { id: "verifications", label: `🛡️ Verifications (${verifications.filter((v) => v.status === "pending").length})` },
          { id: "listings", label: `📦 Product Listings (${productListings.length})` },
          { id: "catalogue_submissions", label: `📤 Catalogue Submissions (${catalogueSubmissions.filter((s) => ["pending_approval", "correction_requested", "approved", "partially_approved"].includes(s.status)).length})` },
          { id: "vendors", label: `🚛 Vendors Directory (${vendorTotal})` },
          { id: "mappings", label: `🔗 Mapping Queue (${mappingsList.length})` },
          { id: "catalogue_review", label: `🔎 Catalogue Review (${catalogueReview?.counts?.review_queue_total ?? 0})` },
          { id: "duplicates", label: `⚠️ Duplicate Review (${duplicatesList.length})` },
          { id: "builders", label: `🏗️ Builders (${buildersList.length})` },
          { id: "procurement", label: "🧾 Procurement Oversight" },
          { id: "integrations", label: `🔌 Integrations (${integrationsList.length})` },
          { id: "users", label: `👥 Users (${usersList.length})` },
          { id: "orgs", label: `🏢 Organisations (${orgsList.length})` },
          { id: "materials", label: "📦 Add / Manage Material" },
          { id: "audit_logs", label: `📋 System Logs (${auditLogs.length})` },
          { id: "whatsapp", label: `💬 WhatsApp (${waMessages.length})` },
        ].map((tab) => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id as AdminTab)}
            className={`px-4 py-2.5 text-xs font-black uppercase tracking-wider border-2 border-[#2C2624] transition-all ${
              activeTab === tab.id
                ? "bg-[#2C2624] text-white shadow-[4px_4px_0px_#B94D24] -translate-y-0.5"
                : "bg-white text-[#2C2624] hover:bg-[#FEF7EC] shadow-[2px_2px_0px_#2C2624]"
            }`}
          >
            {tab.label}
          </button>
        ))}
      </div>

      {/* TAB 1: OVERVIEW */}
      {activeTab === "overview" && overviewError && <div role="alert" className="border-2 border-[#B94D24] p-3 text-xs">{overviewError} <button type="button" className="underline" onClick={() => loadAdminData(adminToken)}>Retry</button></div>}
      {activeTab === "overview" && overview && (
        <div className="space-y-6">
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-6">
            <div className="bg-white p-6 border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] space-y-2">
              <h3 className="text-xs font-black text-[#2C2624] uppercase tracking-wider">Materials &amp; Services</h3>
              <div className="text-4xl font-black text-[#2C2624]">{overview.catalogue.materials}</div>
              <p className="text-xs font-bold text-[#2C2624]">
                Across {overview.catalogue.categories} categories, {overview.catalogue.subcategories} subcategories &amp; {overview.catalogue.services ?? 0} services
              </p>
            </div>

            <div className="bg-white p-6 border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] space-y-2">
              <h3 className="text-xs font-black text-[#2C2624] uppercase tracking-wider">Local Supplier Network</h3>
              <div className="text-4xl font-black text-[#B94D24]">{overview.vendors.total_directory_records}</div>
              <p className="text-xs font-bold text-[#2C2624]">
                {overview.vendors.verified_records} verified suppliers &bull; {overview.vendors.duplicate_review_flagged ?? 0} duplicate checks
              </p>
            </div>

            <div className="bg-white p-6 border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] space-y-2">
              <h3 className="text-xs font-black text-[#2C2624] uppercase tracking-wider">Procurement Activity</h3>
              <div className="text-4xl font-black text-[#2C2624]">{overview.procurement.purchase_orders}</div>
              <p className="text-xs font-bold text-[#2C2624]">
                {overview.procurement.rfqs} RFQs &bull; {overview.procurement.quotes} quotations received
              </p>
            </div>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
            {[
              ["Registered Users", "accounts", "users", "users"], ["Active Users", "accounts", "active_users", "users"],
              ["Organisations", "accounts", "organizations", "orgs"], ["Active Organisations", "accounts", "active_organizations", "orgs"],
              ["Requirements", "procurement", "requirements", "procurement"], ["Open RFQs", "procurement", "active_rfqs", "procurement"],
              ["Overdue Open RFQs", "procurement", "overdue_rfqs", "procurement"], ["POs Pending Approval", "procurement", "pending_purchase_orders", "procurement"],
              ["Enabled Integrations", "integrations", "enabled", "integrations"], ["Webhook Deliveries Retrying", "integrations", "retrying_deliveries", "integrations"], ["Failed Webhook Deliveries", "integrations", "failed_deliveries", "integrations"],
            ].map(([label, group, key, tab]) => <button key={key} type="button" onClick={() => setActiveTab(tab as AdminTab)} className="text-left bg-white p-4 border-2 border-[#2C2624]"><span className="block text-[10px] font-bold uppercase">{label}</span><span className="text-2xl font-black">{overview[group]?.[key] ?? "—"}</span></button>)}
          </div>
          <div className="bg-[#FFE1C3] p-6 border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
            <h3 className="text-sm font-black uppercase text-[#2C2624] mb-2">⚡ Quick Administrative Actions</h3>
            <p className="text-xs text-[#2C2624] font-bold mb-4">
              Review procurement activity, verify suppliers and manage catalogue records. Live procurement actions remain with authorised builder and vendor users.
            </p>
            <div className="flex flex-wrap gap-3">
              <Link href="/portal/builder" className="px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] hover:bg-[#2C2624]">
                🏗️ View Builder Portal &rarr;
              </Link>
              <Link href="/portal/vendor" className="px-4 py-2 bg-[#B94D24] text-white text-xs font-black uppercase border-2 border-[#2C2624] hover:opacity-90">
                🚛 View Vendor Portal &rarr;
              </Link>
              <button onClick={() => setActiveTab("materials")} className="px-4 py-2 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] hover:bg-[#FEF7EC]">
                ➕ Add New Material to Catalogue &rarr;
              </button>
            </div>
          </div>
        </div>
      )}

      {/* TAB 1C: PROCUREMENT OVERSIGHT */}
      {activeTab === "procurement" && (
        <div className="space-y-4">
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-5 space-y-3">
            <div className="flex flex-wrap justify-between items-start gap-3 border-b-2 border-[#2C2624] pb-3">
              <div>
                <h3 className="text-base font-black uppercase text-[#2C2624]">Procurement Oversight &amp; Audit History</h3>
                <p className="text-xs font-bold text-[#2C2624]">
                  Read-only visibility across builder organisations: RFQs, quotations and revisions, awards, Purchase Orders,
                  delivery updates, GRNs, invoices and payments. Actions remain with authorised builder/vendor users.
                </p>
              </div>
              <div className="flex flex-wrap gap-2">
                <Link
                  href="/portal/builder"
                  className="px-3 py-1.5 bg-[#2C2624] text-white text-[10px] font-black uppercase border-2 border-[#2C2624]"
                >
                  Open Builder Portal
                </Link>
                <button
                  type="button"
                  onClick={() => setActiveTab("audit_logs")}
                  className="px-3 py-1.5 bg-white text-[#2C2624] text-[10px] font-black uppercase border-2 border-[#2C2624]"
                >
                  System Audit Logs
                </button>
              </div>
            </div>
            <div className="flex flex-wrap items-end gap-3">
              <label className="flex flex-col gap-1 text-[10px] font-black uppercase">
                Search
                <input
                  type="text"
                  value={procurementQuery}
                  onChange={(e) => { setProcurementQuery(e.target.value); setRfqOffset(0); }}
                  placeholder="PO, RFQ, quote, vendor, builder, material, SKU..."
                  className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-[#FEF7EC] min-w-[260px]"
                />
              </label>
              <label className="flex flex-col gap-1 text-[10px] font-black uppercase">
                Status
                <select
                  value={procurementStatus}
                  onChange={(e) => setProcurementStatus(e.target.value)}
                  className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-[#FEF7EC]"
                >
                  <option value="">All statuses</option>
                  <option value="pending_approval">Pending approval</option>
                  <option value="issued">Issued</option>
                  <option value="acknowledged">Acknowledged</option>
                  <option value="part_delivered">Part delivered</option>
                  <option value="delivered">Delivered</option>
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
              {(procurementQuery || procurementStatus) && (
                <button
                  type="button"
                  onClick={() => {
                    setProcurementQuery("");
                    setProcurementStatus("");
                    setRfqOffset(0);
                  }}
                  className="px-3 py-2 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624]"
                >
                  Clear Filters
                </button>
              )}
              <div className="text-[10px] font-bold uppercase text-[#2C2624]/70 pb-1">
                {procurementHistory
                  ? `${procurementHistory.total ?? procurementHistory.count ?? 0} matching PO record(s) • Visible page pending approval: ${
                      (procurementHistory.records || []).filter((r: any) => String(r.status).toLowerCase() === "pending_approval").length
                    } • In transit/dispatch: ${
                      (procurementHistory.records || []).filter((r: any) =>
                        ["dispatched", "in_transit", "ready_for_dispatch"].includes(String(r.delivery_status || "").toLowerCase())
                      ).length
                    } • Rejected/cancelled: ${
                      (procurementHistory.records || []).filter((r: any) =>
                        ["rejected", "cancelled"].includes(String(r.status || "").toLowerCase()) ||
                        ["rejected", "cancelled"].includes(String(r.delivery_status || "").toLowerCase())
                      ).length
                    }`
                  : "Loading..."}
              </div>
            </div>
            {procurementError && (
              <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold text-[#7D301A]">{procurementError}</div>
            )}
          </div>

          <section className="bg-white border-4 border-[#2C2624] p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div><h3 className="font-black uppercase text-sm">RFQ Monitor (including unawarded RFQs)</h3><p className="text-xs">Search using the filters above. Procurement is read-only. Quotes and POs are counts for each RFQ.</p></div>
              <label className="text-xs font-bold">RFQ status <select value={rfqStatus} onChange={(e) => { setRfqStatus(e.target.value); setRfqOffset(0); }} className="border-2 p-1">
                <option value="active">Open status</option><option value="overdue">Overdue</option><option value="all">All</option><option value="awarded">Awarded</option><option value="closed">Closed</option><option value="cancelled">Cancelled</option>
              </select></label>
              <button type="button" className="border-2 p-2 text-xs font-bold" onClick={() => setRfqRefresh((n) => n + 1)}>Refresh RFQs</button>
            </div>
            {rfqLoading && <p role="status" className="text-xs">Loading RFQs…</p>}
            {rfqError && <p role="alert" className="text-xs font-bold text-[#7D301A]">{rfqError}</p>}
            {!rfqLoading && !rfqError && adminRfqs && <>
              <div className="text-xs font-bold">{adminRfqs.total} matching RFQs</div>
              {adminRfqs.rfqs.length === 0 ? <p className="text-xs">No RFQs match.</p> : <div className="overflow-x-auto"><table className="min-w-full text-left text-xs">
                <thead><tr className="bg-[#FEF7EC] uppercase"><th className="p-2">RFQ</th><th className="p-2">Builder</th><th className="p-2">Status</th><th className="p-2">Deadline</th><th className="p-2">Quotes</th><th className="p-2">POs</th></tr></thead>
                <tbody>{adminRfqs.rfqs.map((r: any) => <tr key={r.id} className="border-t"><td className="p-2 font-bold">{r.rfq_number || r.id}<br />{r.title}</td><td className="p-2">{r.builder_name || "—"}</td><td className="p-2">{r.status} {r.overdue && <span className="text-[#B94D24] font-black">OVERDUE</span>}</td><td className="p-2">{formatAdminDate(r.submission_closes_at || r.submission_deadline)}</td><td className="p-2">{r.quotes_count}</td><td className="p-2">{r.purchase_orders_count}</td></tr>)}</tbody>
              </table></div>}
              <div className="flex gap-2"><button type="button" disabled={rfqOffset === 0} className="border-2 p-1 text-xs disabled:opacity-40" onClick={() => setRfqOffset(Math.max(0, rfqOffset - 50))}>Previous</button><button type="button" disabled={rfqOffset + 50 >= adminRfqs.total} className="border-2 p-1 text-xs disabled:opacity-40" onClick={() => setRfqOffset(rfqOffset + 50)}>Next</button></div>
            </>}
          </section>
          {procurementLoading && (
            <div className="p-6 text-center text-xs font-black uppercase">Loading procurement oversight data...</div>
          )}
          {!procurementLoading && procurementHistory && (procurementHistory.records || []).length === 0 && (
            <div className="bg-white border-4 border-[#2C2624] p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              No procurement records match the current filters.
            </div>
          )}

          <div className="space-y-3">
            {(procurementHistory?.records || []).map((rec: any) => {
              const expanded = expandedProcurementPoId === rec.po_id;
              return (
                <div key={rec.po_id} className="bg-white border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] p-4 space-y-2">
                  <div className="flex flex-wrap justify-between items-start gap-3">
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-mono text-xs font-black bg-[#2C2624] text-white px-2 py-0.5">{rec.po_number}</span>
                        <span className="text-[10px] font-black uppercase bg-[#B94D24] text-white px-2 py-0.5">PO: {rec.status}</span>
                        <span className="text-[10px] font-black uppercase bg-[#FFE1C3] border border-[#2C2624] px-2 py-0.5">
                          Delivery: {String(rec.delivery_status || "pending").replace(/_/g, " ")}
                        </span>
                      </div>
                      <div className="text-xs font-bold text-[#2C2624]">
                        Builder: {rec.builder?.name || "—"} ({rec.builder?.org_id || "—"}) • Project: {rec.project?.name || "—"} •
                        RFQ: {rec.rfq?.rfq_number || rec.rfq_number || "—"}
                      </div>
                      <div className="text-xs font-bold text-[#2C2624]">
                        Vendor: {rec.vendor?.name || "—"} • Awarded Quote: {rec.quote_number || "—"} • Total:{" "}
                        <span className="font-mono">{rec.total_inr}</span>
                      </div>
                      <div className="text-[10px] font-bold text-[#2C2624]/70">
                        Quote revisions: {(rec.quotes || []).length} • Delivery updates: {(rec.delivery?.history || []).length} •
                        GRNs: {(rec.grns || []).length} • Invoices: {(rec.invoices || []).length} • Payments: {(rec.payments || []).length} •
                        Created: {formatAdminDate(rec.created_at)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => setExpandedProcurementPoId(expanded ? null : rec.po_id)}
                      className="px-3 py-1.5 bg-[#2C2624] text-white text-[10px] font-black uppercase border-2 border-[#2C2624]"
                    >
                      {expanded ? "Hide Audit Trail" : "Inspect Audit Trail"}
                    </button>
                  </div>
                  {expanded && (
                    <div className="border-t-2 border-[#2C2624] pt-2 space-y-2">
                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-[11px] font-bold">
                        <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                          <div className="text-[9px] font-black uppercase">Quotations &amp; Revisions (Historical Values Preserved)</div>
                          {(rec.quotes || []).map((qq: any) => (
                            <div key={qq.id} className="border-l-2 border-[#2C2624] pl-2 mt-0.5">
                              <span className="font-mono">{qq.quote_number}</span> • Rev {qq.revision_number} •{" "}
                              <span className="uppercase">{qq.status}</span> • ₹{((qq.total_paise || 0) / 100).toLocaleString("en-IN")}
                              {qq.vendor_id === rec.vendor_id ? " • Awarded vendor" : ""}
                              {qq.rejection_reason ? ` • Rejected: ${qq.rejection_reason}` : ""}
                            </div>
                          ))}
                        </div>
                        <div className="p-2 border border-[#2C2624] bg-[#FEF7EC]">
                          <div className="text-[9px] font-black uppercase">GRNs &amp; Delivery</div>
                          <div>Tracking: {rec.delivery?.tracking_ref || "—"} • Carrier: {rec.delivery?.carrier || "—"}</div>
                          {(rec.grns || []).map((g: any) => (
                            <div key={g.id} className="border-l-2 border-[#2C2624] pl-2 mt-0.5">
                              <span className="font-mono">{g.grn_number}</span> • {g.received_date || g.received_at || "—"} • Exception:{" "}
                              {g.exception_status || "none"}
                              {g.exception_reason ? ` — ${g.exception_reason}` : ""}
                            </div>
                          ))}
                        </div>
                      </div>
                      <div>
                        <div className="text-[9px] font-black uppercase mb-1">Full Timeline</div>
                        <div className="max-h-60 overflow-y-auto space-y-1">
                          {(rec.timeline || []).map((ev: any, i: number) => (
                            <div key={`${ev.entity_type}-${ev.entity_id}-${ev.event}-${i}`} className="text-[11px] font-bold border-l-2 border-[#B94D24] pl-2">
                              <span className="uppercase font-black">{String(ev.event || "").replace(/_/g, " ")}</span>
                              {ev.status ? ` • ${String(ev.status).replace(/_/g, " ")}` : ""}
                              {ev.quote_number ? ` • ${ev.quote_number}` : ""}
                              {ev.grn_number ? ` • GRN ${ev.grn_number}` : ""}
                              {ev.reason ? ` — ${ev.reason}` : ev.note ? ` — ${ev.note}` : ""}
                              <span className="font-mono"> • {formatAdminDate(ev.at)}</span>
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

      {/* TAB 1B: VENDOR VERIFICATION REQUESTS QUEUE */}
      {activeTab === "verifications" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-3">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Vendor Verification Requests</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Review supplier onboarding &amp; profile claims with recorded reviewer identity, timestamp, and decision reason.
              </p>
            </div>
            <div className="flex flex-wrap gap-1.5">
              {(["all", "pending", "approved", "rejected", "correction_requested"] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => setVerifFilter(st)}
                  className={`px-2.5 py-1 text-[11px] font-black uppercase border-2 border-[#2C2624] ${
                    verifFilter === st ? "bg-[#2C2624] text-white" : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
                  }`}
                >
                  {st.replace(/_/g, " ")} ({st === "all" ? verifications.length : verifications.filter((v) => v.status === st).length})
                </button>
              ))}
            </div>
          </div>

          {adminError && <div role="alert" className="border-2 border-[#B94D24] p-3 text-xs font-black">{adminError}</div>}
          {verifications.filter((v) => verifFilter === "all" || v.status === verifFilter).length === 0 ? (
            <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              No verification requests match this filter.
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[520px]">
              <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Vendor</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Type</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Status</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Reviewer &amp; Time</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Notes / Reason</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-[#2C2624] font-bold">
                  {verifications
                    .filter((v) => verifFilter === "all" || v.status === verifFilter)
                    .map((v) => (
                      <tr key={v.id} className="hover:bg-[#FFE1C3]/40">
                        <td className="px-4 py-2.5 border-r border-[#2C2624]">
                          <div className="font-black text-[#2C2624]">{v.vendor_name}</div>
                          <div className="text-[10px] text-[#2C2624]">{v.vendor_town || "—"} &bull; {v.vendor_phone || "—"}</div>
                        </td>
                        <td className="px-4 py-2.5 border-r border-[#2C2624] font-mono text-[11px]">
                          {v.document_type || "onboarding"}
                          {typeof v.document_url === "string" && /^https:\/\//i.test(v.document_url) && (
                            <a href={v.document_url} target="_blank" rel="noopener noreferrer" className="block mt-1 underline">View evidence</a>
                          )}
                        </td>
                        <td className="px-4 py-2.5 border-r border-[#2C2624] uppercase">
                          <span
                            className={`px-2 py-0.5 border border-[#2C2624] text-[10px] ${
                              v.status === "approved"
                                ? "bg-[#FFE1C3] text-[#2C2624]"
                                : v.status === "rejected"
                                ? "bg-[#FFE1C3] text-[#7D301A]"
                                : "bg-[#FFE1C3] text-[#2C2624]"
                            }`}
                          >
                            {String(v.status || "").replace(/_/g, " ")}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 border-r border-[#2C2624] text-[11px] text-[#2C2624]">
                          {v.reviewer_name || v.reviewed_by || "—"}
                          {v.reviewed_at ? ` (${String(v.reviewed_at).split("T")[0]})` : ""}
                        </td>
                        <td className="px-4 py-2.5 border-r border-[#2C2624] text-[#2C2624] max-w-xs truncate">
                          {v.rejection_reason || v.reviewer_notes || "—"}
                        </td>
                        <td className="px-4 py-2.5 text-right space-x-2">
                          {v.status === "pending" ? (
                            <>
                              <button disabled={adminBusy} onClick={() => handleReviewVerification(v.id, "approve")} className="px-2.5 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624]">Approve</button>
                              <button disabled={adminBusy} onClick={() => handleReviewVerification(v.id, "request_correction")} className="px-2.5 py-1 bg-white text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624]">Request correction</button>
                              <button disabled={adminBusy} onClick={() => handleReviewVerification(v.id, "reject")} className="px-2.5 py-1 bg-[#FFE1C3] text-[#7D301A] font-black uppercase text-[10px] border border-[#2C2624]">Reject</button>
                            </>
                          ) : <span className="text-[10px] text-[#2C2624]/70">Reviewed</span>}
                        </td>
                      </tr>
                    ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 1C: VENDOR PRODUCT LISTINGS REVIEW */}
      {activeTab === "listings" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex justify-between items-center">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Vendor Product Listings Review</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Approve vendor-submitted product listings, brands, pricing, and delivery locations before showing to builders.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              {productListings.length} pending
            </span>
          </div>
          {productListings.length === 0 ? (
            <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              No pending vendor product listings to review.
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[520px]">
              <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Vendor</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Product &amp; Brand</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Price / Unit / MOQ</th>
                    <th className="px-4 py-2.5 text-right">Review</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-[#2C2624] font-bold">
                  {productListings.map((pl) => (
                    <tr key={pl.id} className="hover:bg-[#FFE1C3]/40">
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{pl.vendor_name}</td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">
                        <div>{pl.product_name}</div>
                        <div className="text-[10px] text-[#2C2624]">{pl.brand ? `Brand: ${pl.brand}` : "No brand"}</div>
                      </td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624] font-mono text-[11px]">
                        {pl.unit_price_paise != null ? `₹${(pl.unit_price_paise / 100).toFixed(2)}` : "On RFQ"} / {pl.unit} &bull; MOQ {pl.min_order_qty ?? "—"}
                      </td>
                      <td className="px-4 py-2.5 text-right space-x-2">
                        <button
                          onClick={() => handleReviewProductListing(pl.id, "approved")}
                          className="px-2.5 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624]"
                        >
                          Approve
                        </button>
                        <button
                          onClick={() => handleReviewProductListing(pl.id, "rejected")}
                          className="px-2.5 py-1 bg-[#FFE1C3] text-[#7D301A] font-black uppercase text-[10px] border border-[#2C2624]"
                        >
                          Reject
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 1D: CATALOGUE UPLOAD SUBMISSIONS & APPROVAL WORKFLOW */}
      {activeTab === "catalogue_submissions" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-3">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Catalogue Upload Submissions</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Inspect uploaded source files and extracted records, compare existing catalogue entries, approve or reject with reasons, map hierarchy, and publish only approved records.
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <select
                value={submissionFilter}
                onChange={(e) => {
                  setSubmissionFilter(e.target.value);
                  refreshCatalogueSubmissions(e.target.value).catch(() => {});
                }}
                className="border-2 border-[#2C2624] bg-white px-2 py-1.5 text-xs font-black uppercase"
              >
                <option value="">All statuses</option>
                <option value="draft">Draft</option>
                <option value="pending_approval">Pending approval</option>
                <option value="approved">Approved</option>
                <option value="correction_requested">Correction requested</option>
                <option value="rejected">Rejected</option>
                <option value="partially_published">Partially published</option>
                <option value="published">Published</option>
              </select>
              <button
                type="button"
                onClick={() => refreshCatalogueSubmissions().catch((err: any) => setSubmissionError(err?.message || "Could not load submissions."))}
                className="px-3 py-1.5 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
              >
                ↻ Refresh Queue
              </button>
            </div>
          </div>

          {submissionError && (
            <div className="p-3 border-2 border-[#7D301A] bg-[#FEF7EC] text-[#7D301A] text-xs font-black uppercase">{submissionError}</div>
          )}
          {submissionNotice && (
            <div className="p-3 border-2 border-[#2C2624] bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase">{submissionNotice}</div>
          )}

          {!activeSubmission && (
            <>
              {catalogueSubmissions.length === 0 ? (
                <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
                  No catalogue submissions match the selected status.
                </div>
              ) : (
                <div className="overflow-x-auto max-h-[560px]">
                  <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                    <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                      <tr>
                        <th className="px-3 py-2 border-r border-[#2C2624]">Vendor / Source</th>
                        <th className="px-3 py-2 border-r border-[#2C2624]">Status</th>
                        <th className="px-3 py-2 border-r border-[#2C2624]">Counts</th>
                        <th className="px-3 py-2 border-r border-[#2C2624]">Timeline</th>
                        <th className="px-3 py-2 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y border-[#2C2624] font-bold">
                      {catalogueSubmissions.map((s: any) => (
                        <tr key={s.id} className="hover:bg-[#FFE1C3]/40 align-top">
                          <td className="px-3 py-2 border-r border-[#2C2624]">
                            <div className="font-black">{s.vendor_name || s.vendor_id}</div>
                            <div className="text-[10px] font-mono">{s.filename || "—"} ({String(s.file_type || "").toUpperCase()})</div>
                          </td>
                          <td className="px-3 py-2 border-r border-[#2C2624] uppercase">
                            <span className="inline-block bg-white border border-[#2C2624] px-2 py-0.5 text-[10px]">
                              {String(s.status || "").replace(/_/g, " ")}
                            </span>
                            {s.rejection_reason && <div className="mt-1 text-[10px] text-[#7D301A] normal-case">Reason: {s.rejection_reason}</div>}
                            {s.correction_notes && <div className="mt-1 text-[10px] text-[#7D301A] normal-case">Correction: {s.correction_notes}</div>}
                          </td>
                          <td className="px-3 py-2 border-r border-[#2C2624] text-[10px] font-mono">
                            Total {s.total_rows} &bull; Invalid {s.invalid_rows} &bull; Dup {s.duplicate_rows}<br />
                            Pending {s.pending_rows} &bull; Approved {s.approved_rows} &bull; Published {s.published_rows}
                          </td>
                          <td className="px-3 py-2 border-r border-[#2C2624] text-[10px]">
                            {s.submitted_at ? `Submitted ${new Date(s.submitted_at).toLocaleString()}` : "Not submitted"}
                            {s.reviewed_at ? <div>Reviewed {new Date(s.reviewed_at).toLocaleString()}</div> : null}
                            {s.published_at ? <div>Published {new Date(s.published_at).toLocaleString()}</div> : null}
                            {s.resubmission_count > 0 ? <div>Resubmissions: {s.resubmission_count}</div> : null}
                          </td>
                          <td className="px-3 py-2 text-right">
                            <button
                              type="button"
                              onClick={() => openCatalogueSubmission(s.id)}
                              className="px-2.5 py-1 bg-[#B94D24] text-white font-black uppercase text-[10px] border border-[#2C2624]"
                            >
                              Inspect / Review
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </>
          )}

          {activeSubmission && (
            <div className="space-y-4">
              <div className="flex flex-wrap justify-between items-center gap-2 border-b-2 border-[#2C2624] pb-2">
                <button
                  type="button"
                  onClick={() => {
                    setActiveSubmission(null);
                    setSubmissionNotice(null);
                    setSubmissionError(null);
                    refreshCatalogueSubmissions().catch(() => {});
                  }}
                  className="px-2.5 py-1 bg-white border-2 border-[#2C2624] text-[10px] font-black uppercase"
                >
                  ← Back to Queue
                </button>
                <div className="text-xs font-black uppercase">
                  {activeSubmission.vendor?.name || activeSubmission.vendor?.id} &bull; {activeSubmission.filename} &bull;{" "}
                  <span className="bg-[#2C2624] text-white px-2 py-0.5">
                    {String(activeSubmission.submission_status || "draft").replace(/_/g, " ")}
                  </span>
                </div>
                <button
                  type="button"
                  onClick={() => handleAdminSourceDownload(activeSubmission.id)}
                  className="px-2.5 py-1 bg-[#FFE1C3] border-2 border-[#2C2624] text-[10px] font-black uppercase"
                >
                  ⬇ Download Source File
                </button>
              </div>

              {submissionLoading ? (
                <div className="p-8 text-center text-xs font-black uppercase">Loading submission detail...</div>
              ) : (
                <>
                  <div className="grid grid-cols-2 md:grid-cols-7 gap-2 text-center text-[10px]">
                    {[
                      ["Total", activeSubmission.summary?.total_records ?? activeSubmission.total_rows],
                      ["Parsed", activeSubmission.summary?.parsed_records ?? activeSubmission.parsed_rows],
                      ["Invalid", activeSubmission.summary?.invalid_records ?? activeSubmission.invalid_rows],
                      ["Ready", activeSubmission.summary?.ready_records ?? 0],
                      ["Skipped", activeSubmission.summary?.skipped_records ?? 0],
                      ["Duplicate rows", activeSubmission.summary?.duplicate_rows ?? 0],
                      ["Low confidence", (activeSubmission.summary?.low_confidence_rows || []).length],
                    ].map(([label, value]) => (
                      <div key={String(label)} className="bg-[#FEF7EC] border-2 border-[#2C2624] p-2">
                        <div className="font-black uppercase">{label}</div>
                        <div className="text-base font-black">{String(value ?? 0)}</div>
                      </div>
                    ))}
                  </div>

                  {activeSubmission.decision_reason && (
                    <div className="p-2 bg-[#FEF7EC] border-2 border-[#2C2624] text-xs font-bold">
                      <b>Decision reason:</b> {activeSubmission.decision_reason}
                    </div>
                  )}
                  {activeSubmission.rejection_reason && (
                    <div className="p-2 bg-[#B94D24] text-white border-2 border-[#2C2624] text-xs font-bold">
                      <b>Rejection reason:</b> {activeSubmission.rejection_reason}
                    </div>
                  )}
                  {activeSubmission.correction_notes && (
                    <div className="p-2 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold">
                      <b>Corrections requested:</b> {activeSubmission.correction_notes}
                    </div>
                  )}

                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={submissionBusy}
                      onClick={() => handleAdminSubmissionReview(activeSubmission.id, "approved")}
                      className="px-3 py-1.5 bg-[#FFE1C3] text-[#2C2624] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-[11px] font-black uppercase disabled:opacity-50"
                    >
                      ✓ Approve Pending Rows
                    </button>
                    <button
                      type="button"
                      disabled={submissionBusy}
                      onClick={() => handleAdminSubmissionReview(activeSubmission.id, "request_correction")}
                      className="px-3 py-1.5 bg-white text-[#B94D24] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-[11px] font-black uppercase disabled:opacity-50"
                    >
                      ✎ Request Corrections
                    </button>
                    <button
                      type="button"
                      disabled={submissionBusy}
                      onClick={() => handleAdminSubmissionReview(activeSubmission.id, "rejected")}
                      className="px-3 py-1.5 bg-white text-[#7D301A] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-[11px] font-black uppercase disabled:opacity-50"
                    >
                      ✕ Reject Submission
                    </button>
                    <button
                      type="button"
                      disabled={submissionBusy || !(activeSubmission.rows || []).some((r: any) => r.approval_status === "approved")}
                      onClick={() => handleAdminPublishSubmission(activeSubmission.id)}
                      className="px-3 py-1.5 bg-[#2C2624] text-white border-2 border-[#2C2624] shadow-[2px_2px_0px_#B94D24] text-[11px] font-black uppercase disabled:opacity-40"
                    >
                      🚀 Publish Approved Rows ({(activeSubmission.rows || []).filter((r: any) => r.approval_status === "approved").length})
                    </button>
                  </div>

                  {(activeSubmission.category_proposals || []).length > 0 && (
                    <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624] space-y-2">
                      <div className="text-xs font-black uppercase">Proposed New Categories / Subcategories Review</div>
                      {(activeSubmission.category_proposals || []).map((p: any) => (
                        <div key={p.id} className="p-2 bg-white border border-[#2C2624] text-[11px] font-bold flex flex-wrap items-center justify-between gap-2">
                          <div>
                            <b>{p.proposed_name}</b>
                            {p.proposed_parent_name ? ` (under ${p.proposed_parent_name})` : ""} &bull; status:{" "}
                            <span className="uppercase">{p.status}</span>
                            {p.review_notes ? ` • notes: ${p.review_notes}` : ""}
                          </div>
                          {p.status === "pending" && (
                            <div className="flex flex-wrap items-center gap-1">
                              <button
                                type="button"
                                disabled={submissionBusy}
                                onClick={() => handleAdminProposalReview(activeSubmission.id, p.id, { decision: "approve" })}
                                className="px-2 py-0.5 bg-[#FFE1C3] border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                              >
                                Approve New Entry
                              </button>
                              <select
                                id={`proposal-cat-${p.id}`}
                                defaultValue=""
                                className="border border-[#2C2624] bg-white text-[10px] font-bold px-1 py-0.5"
                              >
                                <option value="">Map to existing category...</option>
                                {categoriesList.map((c: any) => (
                                  <option key={c.id} value={c.id}>{c.name}</option>
                                ))}
                              </select>
                              <button
                                type="button"
                                disabled={submissionBusy}
                                onClick={() => {
                                  const sel = document.getElementById(`proposal-cat-${p.id}`) as HTMLSelectElement | null;
                                  const categoryId = sel?.value || "";
                                  if (!categoryId) {
                                    setSubmissionError("Select an existing category to map this proposal.");
                                    return;
                                  }
                                  handleAdminProposalReview(activeSubmission.id, p.id, { decision: "map_existing", category_id: categoryId });
                                }}
                                className="px-2 py-0.5 bg-white border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                              >
                                Map Existing
                              </button>
                              <button
                                type="button"
                                disabled={submissionBusy}
                                onClick={() => handleAdminProposalReview(activeSubmission.id, p.id, { decision: "reject" })}
                                className="px-2 py-0.5 bg-white text-[#7D301A] border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                              >
                                Reject Proposal
                              </button>
                            </div>
                          )}
                        </div>
                      ))}
                    </div>
                  )}

                  <div className="text-xs font-black uppercase">Extracted &amp; Corrected Records</div>
                  {(activeSubmission.rows || []).length === 0 ? (
                    <div className="p-4 text-center text-xs font-bold">No extracted rows found for this submission.</div>
                  ) : (
                    <div className="overflow-x-auto max-h-[560px] border-2 border-[#2C2624]">
                      <table className="min-w-full divide-y-2 divide-black text-left text-[11px]">
                        <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                          <tr>
                            <th className="px-2 py-2 border-r border-[#2C2624]"># / Source</th>
                            <th className="px-2 py-2 border-r border-[#2C2624]">Uploaded Record</th>
                            <th className="px-2 py-2 border-r border-[#2C2624]">Matched Hierarchy</th>
                            <th className="px-2 py-2 border-r border-[#2C2624]">Validation / Duplicates</th>
                            <th className="px-2 py-2 border-r border-[#2C2624]">Status</th>
                            <th className="px-2 py-2 text-right">Actions</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y border-[#2C2624] font-bold align-top">
                          {(activeSubmission.rows || []).map((r: any) => {
                            const rowId = r.workflow_row_id || r.id;
                            const expanded = expandedSubmissionRow === rowId;
                            const draft = rowMapDrafts[rowId] || {
                              category_id: r.matches?.category_id || "",
                              subcategory_id: r.matches?.subcategory_id || "",
                              material_id: r.matches?.material_id || "",
                              brand_id: r.matches?.brand_id || "",
                              manufacturer_id: r.matches?.manufacturer_id || "",
                              product_id: r.matches?.product_id || "",
                              variant_id: r.matches?.variant_id || "",
                              duplicate_action: r.duplicate_action || "pending",
                              duplicate_target_type: r.duplicate_target_type || "",
                              duplicate_target_id: r.duplicate_target_id || "",
                            };
                            const setMapDraft = (key: string, val: any) =>
                              setRowMapDrafts((prev) => ({ ...prev, [rowId]: { ...draft, [key]: val } }));
                            return (
                              <React.Fragment key={rowId}>
                                <tr className={r.validation_errors?.length ? "bg-[#B94D24] text-white" : ""}>
                                  <td className="px-2 py-2 border-r border-[#2C2624] font-mono">
                                    <div>{r.row_number}</div>
                                    <div className="text-[9px] normal-case opacity-80">
                                      {r.source_document || activeSubmission.filename}
                                      {r.source_page ? ` p.${r.source_page}` : ""}
                                      {r.source_row_ref ? ` r.${r.source_row_ref}` : ""}
                                    </div>
                                  </td>
                                  <td className="px-2 py-2 border-r border-[#2C2624]">
                                    <div>{r.product_name || "—"}</div>
                                    <div className="text-[10px]">
                                      {r.brand || "Brand missing"} &bull; {r.unit} &bull; {r.unit_price_inr || "On RFQ"}
                                      {r.sku_code ? ` • SKU ${r.sku_code}` : ""}
                                    </div>
                                    {(r.category_name || r.subcategory_name) && (
                                      <div className="text-[10px]">{r.category_name || "?"}{r.subcategory_name ? ` → ${r.subcategory_name}` : ""}</div>
                                    )}
                                    {r.is_corrected && <div className="text-[9px] uppercase">Corrected by vendor</div>}
                                  </td>
                                  <td className="px-2 py-2 border-r border-[#2C2624] text-[10px]">
                                    <div>Material: {r.suggested_material_name || r.matches?.material_id || "Unmatched"}</div>
                                    <div>Match: {r.match_confidence || "unmatched"}</div>
                                    {r.matches?.brand_id && <div>Brand ID: {r.matches.brand_id}</div>}
                                    {r.matches?.product_id && <div>Product ID: {r.matches.product_id}</div>}
                                    {r.matches?.variant_id && <div>Variant ID: {r.matches.variant_id}</div>}
                                    {r.category_proposal_id && <div>Category proposal: {r.category_proposal_id}</div>}
                                  </td>
                                  <td className="px-2 py-2 border-r border-[#2C2624] text-[10px]">
                                    {r.requires_manual_correction && <div>Manual verification required</div>}
                                    {r.duplicate_flag && (
                                      <div>
                                        ⚠ {r.duplicate_reason} ({r.duplicate_candidates?.length || 0}) &bull; resolution: {r.duplicate_action || "pending"}
                                      </div>
                                    )}
                                    {(r.validation_errors || []).map((e: any, i: number) => (
                                      <div key={i}>{String(e)}</div>
                                    ))}
                                    {r.approval_reason && <div>Reason: {r.approval_reason}</div>}
                                  </td>
                                  <td className="px-2 py-2 border-r border-[#2C2624] uppercase">
                                    <div>{r.approval_status || "draft"}</div>
                                    {r.published_at && <div className="text-[9px] normal-case">Published {new Date(r.published_at).toLocaleString()}</div>}
                                  </td>
                                  <td className="px-2 py-2 text-right whitespace-nowrap space-y-1">
                                    <button
                                      type="button"
                                      onClick={() => {
                                        const next = expanded ? null : rowId;
                                        setExpandedSubmissionRow(next);
                                        if (next && draft.category_id) loadSubmissionSubcategories(draft.category_id);
                                      }}
                                      className="px-2 py-0.5 bg-white text-[#2C2624] border border-[#2C2624] text-[10px] font-black uppercase"
                                    >
                                      {expanded ? "Close" : "Inspect / Map"}
                                    </button>
                                    {["pending_approval", "approved"].includes(r.approval_status) && (
                                      <div className="flex flex-wrap gap-1 justify-end">
                                        {r.approval_status === "pending_approval" && (
                                          <button
                                            type="button"
                                            disabled={submissionBusy}
                                            onClick={() => handleAdminSubmissionReview(activeSubmission.id, "approved", { rowIds: [rowId], presetReason: "Row approved by administrator" })}
                                            className="px-2 py-0.5 bg-[#FFE1C3] border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                                          >
                                            Approve Row
                                          </button>
                                        )}
                                        <button
                                          type="button"
                                          disabled={submissionBusy}
                                          onClick={() => handleAdminSubmissionReview(activeSubmission.id, "rejected", { rowIds: [rowId] })}
                                          className="px-2 py-0.5 bg-white text-[#7D301A] border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                                        >
                                          Reject Row
                                        </button>
                                      </div>
                                    )}
                                  </td>
                                </tr>
                                {expanded && (
                                  <tr>
                                    <td colSpan={6} className="p-4 bg-[#FEF7EC] space-y-3 text-[11px]">
                                      <div className="grid grid-cols-1 md:grid-cols-3 gap-2">
                                        <div className="p-2 bg-white border border-[#2C2624] break-all">
                                          <div className="text-[10px] font-black uppercase mb-1">Original extracted values</div>
                                          {JSON.stringify(r.original || {}, null, 1)}
                                        </div>
                                        <div className="p-2 bg-white border border-[#2C2624] break-all">
                                          <div className="text-[10px] font-black uppercase mb-1">Extracted values</div>
                                          {JSON.stringify(r.extracted || {}, null, 1)}
                                        </div>
                                        <div className="p-2 bg-white border border-[#2C2624] break-all">
                                          <div className="text-[10px] font-black uppercase mb-1">Vendor corrected values</div>
                                          {r.corrected ? JSON.stringify(r.corrected, null, 1) : "Not corrected by vendor"}
                                        </div>
                                      </div>

                                      {(r.duplicate_candidates || []).length > 0 && (
                                        <div className="space-y-2">
                                          <div className="text-[10px] font-black uppercase">Existing vs uploaded comparison</div>
                                          {(r.duplicate_candidates || []).map((c: any, idx: number) => (
                                            <div key={idx} className="p-2 bg-white border-2 border-[#2C2624] space-y-1 text-[10px]">
                                              <div className="flex flex-wrap justify-between gap-2 font-black uppercase">
                                                <span>{String(c.type || "duplicate").replace(/_/g, " ")} • confidence {c.confidence} • suggested {c.suggested_action}</span>
                                                <span>Target: {c.target_type} / {c.target_id}</span>
                                              </div>
                                              <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                                <div className="p-1 border border-[#2C2624] break-all">
                                                  <div className="uppercase text-[9px] font-black">Existing record</div>
                                                  {JSON.stringify(c.existing_record || {})}
                                                </div>
                                                <div className="p-1 border border-[#2C2624] break-all">
                                                  <div className="uppercase text-[9px] font-black">Uploaded record</div>
                                                  {JSON.stringify(c.uploaded_record || {})}
                                                </div>
                                              </div>
                                              <div>Matching fields: {(c.matching_fields || []).join(", ") || "—"}</div>
                                              {(c.differences || []).length > 0 && (
                                                <div>
                                                  Differences: {(c.differences || []).map((d: any) => `${d.field}: existing=${JSON.stringify(d.existing)} vs uploaded=${JSON.stringify(d.uploaded)}`).join("; ")}
                                                </div>
                                              )}
                                            </div>
                                          ))}
                                        </div>
                                      )}

                                      <div className="p-2 bg-white border-2 border-[#2C2624] space-y-2">
                                        <div className="text-[10px] font-black uppercase">Admin hierarchy &amp; duplicate mapping (existing records only — no new brands are invented)</div>
                                        <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[10px] font-bold">
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Category</span>
                                            <select
                                              value={draft.category_id}
                                              onChange={(e) => {
                                                setMapDraft("category_id", e.target.value);
                                                setMapDraft("subcategory_id", "");
                                                loadSubmissionSubcategories(e.target.value);
                                              }}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1"
                                            >
                                              <option value="">Keep matched / select category</option>
                                              {categoriesList.map((c: any) => <option key={c.id} value={c.id}>{c.name}</option>)}
                                            </select>
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Subcategory</span>
                                            <select
                                              value={draft.subcategory_id}
                                              onChange={(e) => setMapDraft("subcategory_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1"
                                            >
                                              <option value="">Keep matched / select subcategory</option>
                                              {submissionSubcategories.map((sc: any) => <option key={sc.id} value={sc.id}>{sc.name}</option>)}
                                            </select>
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Material ID / Code</span>
                                            <input
                                              value={draft.material_id}
                                              onChange={(e) => setMapDraft("material_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1 font-mono"
                                            />
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Brand ID (existing only)</span>
                                            <input
                                              value={draft.brand_id}
                                              onChange={(e) => setMapDraft("brand_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1 font-mono"
                                            />
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Manufacturer ID (existing only)</span>
                                            <input
                                              value={draft.manufacturer_id}
                                              onChange={(e) => setMapDraft("manufacturer_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1 font-mono"
                                            />
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Product ID</span>
                                            <input
                                              value={draft.product_id}
                                              onChange={(e) => setMapDraft("product_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1 font-mono"
                                            />
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Variant ID</span>
                                            <input
                                              value={draft.variant_id}
                                              onChange={(e) => setMapDraft("variant_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1 font-mono"
                                            />
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Duplicate action</span>
                                            <select
                                              value={draft.duplicate_action}
                                              onChange={(e) => setMapDraft("duplicate_action", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1"
                                            >
                                              {["pending", "skip", "create_new", "update_existing", "merge_existing", "link_existing", "resolve_existing"].map((a) => (
                                                <option key={a} value={a}>{a}</option>
                                              ))}
                                            </select>
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Duplicate target type</span>
                                            <select
                                              value={draft.duplicate_target_type}
                                              onChange={(e) => setMapDraft("duplicate_target_type", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1"
                                            >
                                              <option value="">—</option>
                                              {["vendor_listing", "catalogue_material", "catalogue_product", "orderable_variant", "uploaded_row"].map((t) => (
                                                <option key={t} value={t}>{t}</option>
                                              ))}
                                            </select>
                                          </label>
                                          <label className="block">
                                            <span className="block uppercase mb-0.5">Duplicate target ID</span>
                                            <input
                                              value={draft.duplicate_target_id}
                                              onChange={(e) => setMapDraft("duplicate_target_id", e.target.value)}
                                              className="w-full border border-[#2C2624] bg-white px-1 py-1 font-mono"
                                            />
                                          </label>
                                        </div>
                                        <div className="flex flex-wrap gap-2">
                                          <button
                                            type="button"
                                            disabled={submissionBusy}
                                            onClick={() => {
                                              const patch: any = {};
                                              for (const k of ["category_id", "subcategory_id", "material_id", "brand_id", "manufacturer_id", "product_id", "variant_id", "duplicate_target_type", "duplicate_target_id"]) {
                                                if (draft[k]) patch[k] = draft[k];
                                              }
                                              if (draft.duplicate_action && draft.duplicate_action !== r.duplicate_action) {
                                                patch.duplicate_action = draft.duplicate_action;
                                              }
                                              handleAdminMapRow(activeSubmission.id, rowId, patch);
                                            }}
                                            className="px-3 py-1 bg-[#B94D24] text-white border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                                          >
                                            Save Mapping &amp; Revalidate
                                          </button>
                                          {(r.duplicate_candidates || []).slice(0, 1).map((c: any, idx: number) => (
                                            <button
                                              key={idx}
                                              type="button"
                                              disabled={submissionBusy}
                                              onClick={() =>
                                                handleAdminMapRow(activeSubmission.id, rowId, {
                                                  duplicate_action: c.target_type === "vendor_listing" ? "update_existing" : "link_existing",
                                                  duplicate_target_type: c.target_type,
                                                  duplicate_target_id: c.target_id,
                                                })
                                              }
                                              className="px-3 py-1 bg-white border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                                            >
                                              Resolve to top candidate ({c.target_type})
                                            </button>
                                          ))}
                                        </div>
                                      </div>
                                    </td>
                                  </tr>
                                )}
                              </React.Fragment>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  )}

                  {(activeSubmission.history || []).length > 0 && (
                    <div className="p-3 bg-[#FEF7EC] border-2 border-[#2C2624]">
                      <div className="text-xs font-black uppercase mb-1">Approval &amp; Publication History</div>
                      <ul className="space-y-1 text-[10px] font-bold">
                        {(activeSubmission.history || []).slice().reverse().map((h: any) => (
                          <li key={h.id} className="bg-white border border-[#2C2624] px-2 py-1">
                            <span className="uppercase font-black">{String(h.action || "").replace(/_/g, " ")}</span>
                            {h.actor_role ? ` • ${h.actor_role}` : ""} • {h.created_at ? new Date(h.created_at).toLocaleString() : ""}
                            {h.reason ? ` • Reason: ${h.reason}` : ""}
                          </li>
                        ))}
                      </ul>
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: VENDORS DIRECTORY & VERIFICATION */}
      {activeTab === "vendors" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-hidden space-y-4 p-6">
          <div className="flex justify-between items-center border-b-2 border-[#2C2624] pb-3">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Local Supplier Directory &amp; Verification</h3>
              <p className="text-xs text-[#2C2624] font-bold">Manage vendor verification status across listed towns and cities</p>
            </div>
            <span className="text-xs font-black bg-[#B94D24] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Total: {vendorTotal}
            </span>
          </div>

          <div className="flex flex-wrap gap-2 items-center">
            <input aria-label="Search suppliers" value={vendorSearch} onChange={(e) => { setVendorSearch(e.target.value); setVendorPage(1); }} placeholder="Search name, town or phone" className="border-2 border-[#2C2624] p-2 text-xs font-bold" />
            <select aria-label="Verification status" value={vendorStatus} onChange={(e) => {setVendorStatus(e.target.value); setVendorPage(1);}} className="border-2 border-[#2C2624] p-2 text-xs font-bold">
              <option value="">All statuses</option><option value="verified">Verified</option><option value="unverified">Unverified</option><option value="pending">Pending</option><option value="rejected">Rejected</option><option value="correction_requested">Correction requested</option>
            </select>
            <button disabled={vendorLoading || vendorPage <= 1} onClick={() => setVendorPage((page) => page - 1)} className="border-2 border-[#2C2624] p-2 text-xs font-bold disabled:opacity-50">Previous</button>
            <span className="text-xs font-bold">Page {vendorPage} of {Math.max(1, Math.ceil(vendorTotal / 50))}</span>
            <button disabled={vendorLoading || vendorPage * 50 >= vendorTotal} onClick={() => setVendorPage((page) => page + 1)} className="border-2 border-[#2C2624] p-2 text-xs font-bold disabled:opacity-50">Next</button>
          </div>
          {vendorLoading && <div role="status" className="text-xs font-bold">Loading suppliers…</div>}
          {vendorError && <div role="alert" className="text-xs font-bold text-[#7D301A]">{vendorError}</div>}
          {!vendorLoading && !vendorError && vendorsList.length === 0 && <div className="text-xs font-bold">No suppliers match the search.</div>}
          <div className="overflow-x-auto max-h-[500px]">
            <table className="min-w-full divide-y-2 divide-black text-left text-xs">
              <thead className="bg-[#FEF7EC] text-[#2C2624] font-black uppercase tracking-wider sticky top-0">
                <tr>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Supplier Name</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Town</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Phone</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Status</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Trust Level</th>
                  <th className="px-4 py-2.5 text-right">Verification Action</th>
                </tr>
              </thead>
              <tbody className="divide-y border-[#2C2624] font-bold text-[#2C2624]">
                {vendorsList.map((v) => (
                  <tr key={v.id} className="hover:bg-[#FEF7EC]">
                    <td className="px-4 py-3 font-black border-r border-[#2C2624]">{v.name}</td>
                    <td className="px-4 py-3 border-r border-[#2C2624]">{v.town}</td>
                    <td className="px-4 py-3 font-mono border-r border-[#2C2624]">{v.phone || "—"}</td>
                    <td className="px-4 py-3 border-r border-[#2C2624]">
                      <span className={`px-2 py-0.5 border text-[11px] font-black ${
                        v.is_verified ? "bg-[#FFE1C3] text-[#7D301A] border-[#2C2624]" : "bg-[#FFE1C3] text-[#7D301A] border-[#2C2624]"
                      }`}>
                        {v.is_verified ? "✓ Verified" : String(v.verification_status || "unverified").replace(/_/g, " ")}
                      </span>
                    </td>
                    <td className="px-4 py-3 border-r border-[#2C2624]">
                      <select
                        value={v.trust_level || "unverified"}
                        disabled={adminBusy}
                        onChange={(e) => handleSetTrustLevel(v.id, e.target.value)}
                        className="p-1 border-2 border-[#2C2624] text-[11px] font-black bg-white uppercase"
                      >
                        <option value="unverified">Unverified</option>
                        <option value="basic">Basic</option>
                        <option value="trusted">Trusted</option>
                        <option value="preferred">Preferred</option>
                      </select>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <button
                        disabled={adminBusy || vendorLoading}
                        onClick={() => handleToggleVerifyVendor(v.id, !v.is_verified)}
                        className={`px-3 py-1 text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition ${
                          v.is_verified ? "bg-[#FFE1C3] hover:bg-[#FFE1C3] text-[#7D301A]" : "bg-[#FFE1C3] hover:bg-[#FFE1C3] text-[#2C2624]"
                        }`}
                      >
                        {v.is_verified ? "Revoke Verification" : "Mark Verified ✓"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 3: BUILDERS DIRECTORY */}
      {activeTab === "builders" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-hidden p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex justify-between items-center">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Registered Builders &amp; Contractors</h3>
              <p className="text-xs text-[#2C2624] font-bold">Inspect builder accounts, project counts, and active procurement requirements</p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Total: {buildersList.length}
            </span>
          </div>

          <div className="overflow-x-auto">
            <table className="min-w-full divide-y-2 divide-black text-left text-xs">
              <thead className="bg-[#FEF7EC] text-[#2C2624] font-black uppercase tracking-wider">
                <tr>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Builder Name</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Email</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Role</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Projects Count</th>
                  <th className="px-4 py-2.5">Requirements Count</th>
                </tr>
              </thead>
              <tbody className="divide-y border-[#2C2624] font-bold text-[#2C2624]">
                {buildersList.map((b) => (
                  <tr key={b.id} className="hover:bg-[#FEF7EC]">
                    <td className="px-4 py-3 font-black border-r border-[#2C2624]">{b.full_name || "Builder Organization"}</td>
                    <td className="px-4 py-3 font-mono border-r border-[#2C2624]">{b.email}</td>
                    <td className="px-4 py-3 uppercase border-r border-[#2C2624]">{b.role}</td>
                    <td className="px-4 py-3 font-black text-[#2C2624] border-r border-[#2C2624]">{b.projects_count} Projects</td>
                    <td className="px-4 py-3 font-black text-[#B94D24]">{b.requirements_count} Requirements</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <div className="border-t-2 border-[#2C2624]/15 pt-4 space-y-3">
            <div className="flex justify-between items-center">
              <h4 className="text-xs font-black uppercase tracking-wider text-[#2C2624]">Recent Builder Requirements</h4>
              <span className="text-[10px] font-black bg-[#2C2624] text-white px-2 py-0.5 border border-[#2C2624]">{adminRequirements.length}</span>
            </div>
            {adminRequirementsLoading ? (
              <p className="text-xs font-bold">Loading recent builder requirements...</p>
            ) : adminRequirementsError ? (
              <div role="alert" className="text-xs font-bold text-[#7D301A]">
                {adminRequirementsError} <button type="button" className="underline" onClick={() => refreshAdminRequirements(adminToken)}>Retry</button>
              </div>
            ) : adminRequirements.length === 0 ? (
              <p className="text-xs font-bold text-[#2C2624]/70 border-2 border-[#2C2624] bg-[#FEF7EC] p-3">No builder requirements found.</p>
            ) : (
              <div className="space-y-3">
                {adminRequirements.map((rq: any) => (
                  <div key={rq.id} className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 space-y-2">
                    <div className="flex flex-wrap justify-between gap-2">
                      <div className="font-black text-xs text-[#2C2624]">{rq.requirement_code || rq.id} · {rq.title}</div>
                      <div className="text-[10px] font-bold text-[#2C2624]/70">
                        {rq.created_at ? new Date(rq.created_at).toLocaleDateString("en-IN", { year: "numeric", month: "short", day: "numeric" }) : "Date not available"}
                      </div>
                    </div>
                    {rq.description ? (
                      <p className="text-[11px] font-bold text-[#2C2624]/80 leading-relaxed line-clamp-2">{rq.description}</p>
                    ) : null}
                    <div className="border-t border-[#2C2624]/15 pt-2">
                      <div className="text-[10px] font-black uppercase tracking-wider text-[#2C2624]/60 mb-1">Posted By — Builder Contact</div>
                      <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs font-bold text-[#2C2624]">
                        <div>
                          <span className="text-[#2C2624]/60 uppercase text-[10px] font-black">Name: </span>
                          {rq.contact_name || <span className="text-[#2C2624]/50">Not provided</span>}
                        </div>
                        <div>
                          <span className="text-[#2C2624]/60 uppercase text-[10px] font-black">Phone: </span>
                          {rq.contact_phone ? (
                            <a href={`tel:${rq.contact_phone}`} className="text-[#B94D24] underline">{rq.contact_phone}</a>
                          ) : (
                            <span className="text-[#2C2624]/50">Not provided</span>
                          )}
                        </div>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

        </div>
      )}

      {/* TAB: BUILDER API INTEGRATIONS */}
      {activeTab === "integrations" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-hidden p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Builder API Integrations</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Health and counts reflect recent platform samples (up to 1,000 deliveries/jobs and 500 notifications); see overview for global failure counts. API keys and webhook signing secrets are never shown here.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Showing: {integrationsList.length}
            </span>
            <button type="button" onClick={() => loadIntegrations()} className="border-2 p-2 text-xs font-bold">Refresh Integrations</button>
          </div>

          <form
            className="grid grid-cols-1 md:grid-cols-5 gap-2 items-end bg-[#FEF7EC] border-2 border-[#2C2624] p-3"
            onSubmit={(e) => {
              e.preventDefault();
              loadIntegrations();
            }}
          >
            <div>
              <label className="block text-[10px] font-black uppercase text-[#2C2624]">Status</label>
              <select
                value={integrationStatusFilter}
                onChange={(e) => setIntegrationStatusFilter(e.target.value)}
                className="w-full border-2 border-[#2C2624] px-2 py-1 text-xs font-bold bg-white"
              >
                {["all", "healthy", "attention", "inactive", "disabled", "connected", "disconnected"].map((s) => (
                  <option key={s} value={s}>{s}</option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-[#2C2624]">Provider</label>
              <input
                value={integrationProviderFilter}
                onChange={(e) => setIntegrationProviderFilter(e.target.value)}
                placeholder="e.g. generic"
                className="w-full border-2 border-[#2C2624] px-2 py-1 text-xs font-bold bg-white"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-[#2C2624]">Organisation ID</label>
              <input
                value={integrationOrgFilter}
                onChange={(e) => setIntegrationOrgFilter(e.target.value)}
                placeholder="org_..."
                className="w-full border-2 border-[#2C2624] px-2 py-1 text-xs font-bold bg-white"
              />
            </div>
            <div>
              <label className="block text-[10px] font-black uppercase text-[#2C2624]">Search</label>
              <input
                value={integrationSearch}
                onChange={(e) => setIntegrationSearch(e.target.value)}
                placeholder="Builder or integration name"
                className="w-full border-2 border-[#2C2624] px-2 py-1 text-xs font-bold bg-white"
              />
            </div>
            <button
              type="submit"
              className="bg-[#2C2624] text-white border-2 border-[#2C2624] px-3 py-1.5 text-xs font-black uppercase hover:bg-[#B94D24]"
            >
              Apply Filters
            </button>
          </form>

          {integrationSummary && (
            <div className="flex flex-wrap gap-2 text-[11px] font-black uppercase text-[#2C2624]">
              <span className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2 py-1">Total: {integrationSummary.total ?? integrationsList.length}</span>
              <span className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2 py-1">Healthy: {integrationSummary.healthy ?? 0}</span>
              <span className="border-2 border-[#2C2624] bg-[#FFE1C3] px-2 py-1">Attention: {integrationSummary.attention ?? 0}</span>
              <span className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2 py-1">Disabled: {integrationSummary.disabled ?? 0}</span>
              <span className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2 py-1">Inactive: {integrationSummary.inactive ?? 0}</span>
            </div>
          )}

          {integrationError && (
            <div className="p-3 bg-[#FFE1C3] border-2 border-[#B94D24] text-xs font-black text-[#7D301A]">⚠ {integrationError}</div>
          )}
          {integrationNotice && (
            <div className="p-3 bg-[#FEF7EC] border-2 border-[#15803D] text-xs font-black text-[#15803D]">✓ {integrationNotice}</div>
          )}

          {integrationsList.length === 0 ? (
            <p className="text-xs font-bold text-[#2C2624]/80 border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
              {integrationError ? "Integration data unavailable. Refresh to try again." : "No builder integrations match these filters."}
            </p>
          ) : (
            <div className="space-y-3">
              {integrationsList.map((intg: any) => {
                const busy = integrationBusyId === intg.integration_id;
                const expanded = expandedIntegrationId === intg.integration_id;
                const credItems = intg.credentials?.items || [];
                const webhookEndpoints = intg.webhook?.endpoints || [];
                const recentDeliveries = intg.deliveries?.recent || [];
                const recentJobs = intg.scheduled_jobs?.recent || [];
                const health = String(intg.health_status || intg.connection_status || "unknown");
                const healthClass =
                  health === "healthy" || health === "connected"
                    ? "bg-[#15803D] text-white"
                    : health === "attention"
                    ? "bg-[#B94D24] text-white"
                    : "bg-[#FEF7EC] text-[#2C2624]";
                return (
                  <div key={intg.integration_id} className="border-2 border-[#2C2624] bg-white">
                    <div className="grid grid-cols-1 lg:grid-cols-6 gap-3 p-3 items-start">
                      <div className="lg:col-span-1">
                        <div className="font-black text-xs text-[#2C2624]">{intg.builder_name}</div>
                        <div className="text-[10px] font-bold text-[#2C2624]/70">{intg.display_name || "Integration"}</div>
                        <div className="font-mono text-[10px] text-[#2C2624]/70 break-all">{intg.integration_id}</div>
                      </div>
                      <div>
                        <span className={`inline-block border border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${healthClass}`}>
                          {health}
                        </span>
                        <div className="mt-1 text-[10px] font-bold text-[#2C2624]/70">
                          Provider: {intg.integration_identifier || "—"}
                        </div>
                        <div className="text-[10px] font-bold text-[#2C2624]/70">
                          API key: {String(intg.api_key_status || "").replace(/_/g, " ")} • Webhook: {String(intg.webhook_status || "").replace(/_/g, " ")}
                        </div>
                      </div>
                      <div className="text-[10px] font-bold text-[#2C2624]/80 space-y-0.5">
                        <div>Last activity: {formatAdminDate(intg.last_activity)}</div>
                        <div>Last API success: {formatAdminDate(intg.last_successful_api_request)}</div>
                        <div>Last webhook success: {formatAdminDate(intg.last_successful_webhook_delivery)}</div>
                        <div>Created: {formatAdminDate(intg.created_at)}</div>
                      </div>
                      <div className="text-[10px] font-bold text-[#2C2624]/80 space-y-0.5">
                        <div>Deliveries: {intg.deliveries?.total_count ?? 0}</div>
                        <div>Retrying: {intg.retrying_delivery_count ?? 0}</div>
                        <div>Terminal failures: {intg.terminal_failure_count ?? 0}</div>
                        <div>Retry attempts: {intg.deliveries?.retry_attempts_total ?? 0}</div>
                        <div>Jobs failed: {intg.scheduled_jobs?.failed_count ?? 0}</div>
                      </div>
                      <div className="text-[10px] font-bold text-[#2C2624]/80 space-y-0.5">
                        <div>Active credentials: {intg.credentials?.active_count ?? 0}</div>
                        <div>Revoked credentials: {intg.credentials?.revoked_count ?? 0}</div>
                        <div>Webhook endpoints: {webhookEndpoints.length}</div>
                        <div>Subscribed events: {(intg.webhook?.subscribed_events || []).length}</div>
                      </div>
                      <div className="flex flex-col gap-1">
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() =>
                            runIntegrationAction(
                              intg.integration_id,
                              `/admin/integrations/${intg.integration_id}/${intg.is_active ? "disable" : "enable"}`,
                              intg.is_active ? "Disable integration and webhooks" : "Re-enable integration",
                              intg.is_active ? "Integration disabled and webhook endpoints stopped." : "Integration re-enabled. Webhook endpoints remain disabled until enabled individually.",
                              { reason: "admin console action" }
                            )
                          }
                          className={`border-2 border-[#2C2624] px-2 py-1 text-[10px] font-black uppercase disabled:opacity-50 ${
                            intg.is_active ? "bg-[#B94D24] text-white" : "bg-[#15803D] text-white"
                          }`}
                        >
                          {busy ? "Working..." : intg.is_active ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          disabled={busy || (intg.credentials?.active_count ?? 0) === 0}
                          onClick={() =>
                            runIntegrationAction(
                              intg.integration_id,
                              `/admin/integrations/${intg.integration_id}/credentials/revoke-all`,
                              "Revoke all active API credentials",
                              "All active credentials revoked.",
                              { reason: "admin console credential revocation" }
                            )
                          }
                          className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2 py-1 text-[10px] font-black uppercase disabled:opacity-40"
                        >
                          Revoke All Keys
                        </button>
                        <button
                          type="button"
                          onClick={() => setExpandedIntegrationId(expanded ? null : intg.integration_id)}
                          className="border-2 border-[#2C2624] bg-white px-2 py-1 text-[10px] font-black uppercase"
                        >
                          {expanded ? "Hide Details" : "View Details"}
                        </button>
                      </div>
                    </div>

                    {(intg.attention_reasons || []).length > 0 && (
                      <div className="px-3 pb-2 text-[10px] font-bold text-[#B94D24]">
                        Attention: {(intg.attention_reasons || []).map((r: string) => r.replace(/_/g, " ")).join(", ")}
                      </div>
                    )}

                    {expanded && (
                      <div className="border-t-2 border-[#2C2624] bg-[#FEF7EC] p-3 grid grid-cols-1 lg:grid-cols-2 gap-3 text-[11px] font-bold text-[#2C2624]">
                        <div className="space-y-2">
                          <div className="font-black uppercase text-[10px]">API Credentials</div>
                          {credItems.length === 0 ? (
                            <div className="text-[10px] text-[#2C2624]/70">No credentials configured.</div>
                          ) : (
                            credItems.map((cred: any) => (
                              <div key={cred.id} className="border border-[#2C2624] bg-white p-2 flex justify-between gap-2 items-center">
                                <div>
                                  <div className="font-mono text-[10px]">{cred.key_prefix || cred.id}</div>
                                  <div className="text-[10px] text-[#2C2624]/70">
                                    {cred.key_label || "Unlabelled"} • {cred.is_active ? "active" : "revoked"}
                                  </div>
                                  <div className="text-[10px] text-[#2C2624]/60">Last used: {formatAdminDate(cred.last_used_at)}</div>
                                </div>
                                <button
                                  type="button"
                                  disabled={busy || !cred.is_active}
                                  onClick={() =>
                                    runIntegrationAction(
                                      intg.integration_id,
                                      `/admin/integrations/${intg.integration_id}/credentials/${cred.id}/revoke`,
                                      "Revoke API credential",
                                      "Credential revoked.",
                                      { reason: "admin console credential revocation" }
                                    )
                                  }
                                  className="border-2 border-[#2C2624] bg-[#B94D24] text-white px-2 py-1 text-[9px] font-black uppercase disabled:opacity-40"
                                >
                                  Revoke
                                </button>
                              </div>
                            ))
                          )}
                          <div className="font-black uppercase text-[10px] pt-2">Webhook Configuration</div>
                          {webhookEndpoints.length === 0 ? (
                            <div className="text-[10px] text-[#2C2624]/70">No webhook endpoints configured.</div>
                          ) : (
                            webhookEndpoints.map((ep: any) => (
                              <div key={ep.id} className="border border-[#2C2624] bg-white p-2 space-y-1">
                                <div className="font-mono text-[10px] break-all">{ep.url || ep.id}</div>
                                <div className="text-[10px] text-[#2C2624]/70">
                                  {ep.is_enabled ? "enabled" : "disabled"} • secret {ep.secret_prefix || "not set"} • verified {formatAdminDate(ep.last_verified_at)}
                                </div>
                                <div className="text-[10px] text-[#2C2624]/70">
                                  Events: {(ep.subscribed_events || []).join(", ") || "none"}
                                </div>
                                <button
                                  type="button"
                                  disabled={busy}
                                  onClick={() =>
                                    runIntegrationAction(
                                      intg.integration_id,
                                      `/admin/integrations/${intg.integration_id}/webhooks/${ep.id}/${ep.is_enabled ? "disable" : "enable"}`,
                                      ep.is_enabled ? "Disable webhook endpoint" : "Enable webhook endpoint",
                                      ep.is_enabled ? "Webhook endpoint disabled." : "Webhook endpoint enabled.",
                                      { reason: "admin console webhook control" }
                                    )
                                  }
                                  className="border-2 border-[#2C2624] bg-white px-2 py-1 text-[9px] font-black uppercase disabled:opacity-40"
                                >
                                  {ep.is_enabled ? "Disable Webhook" : "Enable Webhook"}
                                </button>
                              </div>
                            ))
                          )}
                        </div>

                        <div className="space-y-2">
                          <div className="font-black uppercase text-[10px]">Recent Deliveries (sample count: {intg.deliveries?.total_count ?? 0})</div>
                          <div className="text-[10px] text-[#2C2624]/70">
                            Status counts: {Object.entries(intg.deliveries?.status_counts || {}).map(([k, v]) => `${k}: ${v}`).join(", ") || "none"}
                          </div>
                          {recentDeliveries.length === 0 ? (
                            <div className="text-[10px] text-[#2C2624]/70">No deliveries recorded.</div>
                          ) : (
                            recentDeliveries.slice(0, 10).map((d: any) => (
                              <div key={d.id} className="border border-[#2C2624] bg-white p-2 text-[10px]">
                                <div className="font-black">{d.event_type || "event"} • {d.status}</div>
                                <div>Attempts: {d.attempt_count ?? 0} • HTTP: {d.last_http_status ?? "—"}</div>
                                <div>Next retry: {formatAdminDate(d.next_retry_at)} • Delivered: {formatAdminDate(d.delivered_at)}</div>
                                {d.last_error ? <div className="text-[#B94D24] break-all">Error: {d.last_error}</div> : null}
                              </div>
                            ))
                          )}

                          <div className="font-black uppercase text-[10px] pt-2">Scheduled Digests (sample count: {intg.scheduled_jobs?.total_count ?? 0})</div>
                          <div className="text-[10px] text-[#2C2624]/70">
                            Pending: {intg.scheduled_jobs?.pending_count ?? 0} • Processing: {intg.scheduled_jobs?.processing_count ?? 0} • Dispatched: {intg.scheduled_jobs?.dispatched_count ?? 0} • Failed: {intg.scheduled_jobs?.failed_count ?? 0} • Retry attempts: {intg.scheduled_jobs?.retry_attempts_total ?? 0}
                          </div>
                          {recentJobs.length === 0 ? (
                            <div className="text-[10px] text-[#2C2624]/70">No scheduled jobs recorded.</div>
                          ) : (
                            recentJobs.slice(0, 10).map((j: any) => (
                              <div key={j.id} className="border border-[#2C2624] bg-white p-2 text-[10px]">
                                <div className="font-black">{j.event_type || "digest"} • {j.status}</div>
                                <div>RFQ: {j.rfq_id || "—"} • Scheduled: {formatAdminDate(j.scheduled_for)}</div>
                                <div>Attempts: {j.attempts ?? 0} • Dispatched: {formatAdminDate(j.dispatched_at)}</div>
                                {j.last_error ? <div className="text-[#B94D24] break-all">Error: {j.last_error}</div> : null}
                              </div>
                            ))
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {integrationNotifications && (
            <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 space-y-1">
              <div className="font-black uppercase text-xs text-[#2C2624]">Notification Dispatch Status</div>
              <div className="text-[11px] font-bold text-[#2C2624]/80">
                {Object.entries(integrationNotifications.status_counts || {}).map(([k, v]) => `${k}: ${v}`).join(", ") || "No notification logs recorded."}
              </div>
              {(integrationNotifications.recent || []).slice(0, 5).map((n: any) => (
                <div key={n.id} className="text-[10px] font-bold text-[#2C2624]/70">
                  {n.channel || "channel"} • {n.template_name || "template"} • {n.status || "status"} • {n.recipient_masked || "recipient hidden"} • {formatAdminDate(n.created_at)}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* TAB 4: ADD MATERIAL TO CATALOGUE */}
      {activeTab === "materials" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-6">
          <div className="border-b-2 border-[#2C2624] pb-3">
            <h3 className="text-base font-black uppercase text-[#2C2624]">Add New Material Item to Platform Catalogue</h3>
            <p className="text-xs text-[#2C2624] font-bold">
              Expand the 6,319 verified catalogue items with new materials, trade specifications, and standardized units.
            </p>
          </div>

          {addMatSuccess && (
            <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-[#7D301A] text-xs font-black">
              ✓ {addMatSuccess}
            </div>
          )}
          {addMatError && (
            <div className="p-3 bg-[#B94D24] border-2 border-[#2C2624] text-[#7D301A] text-xs font-black">
              ⚠ {addMatError}
            </div>
          )}

          <form onSubmit={handleAddMaterial} className="space-y-4 max-w-2xl">
            <div>
              <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                Material Name <span className="text-[#B94D24]">*</span>
              </label>
              <input
                type="text"
                required
                value={newMatName}
                onChange={(e) => setNewMatName(e.target.value)}
                placeholder="e.g. Rapid Hardening Portland Cement 53 Grade"
                className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
              />
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                  Target Category <span className="text-[#B94D24]">*</span>
                </label>
                <select
                  value={newMatCatId}
                  onChange={(e) => setNewMatCatId(e.target.value)}
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
                >
                  {categoriesList.map((cat) => (
                    <option key={cat.id} value={cat.id}>
                      {cat.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                  Target Subcategory <span className="text-[#B94D24]">*</span>
                </label>
                <select required value={newMatSubId} onChange={(e) => setNewMatSubId(e.target.value)}
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624]">
                  <option value="">Choose subcategory</option>
                  {newMatSubcategories.map((sub) => <option key={sub.id} value={sub.id}>{sub.name}</option>)}
                </select>
              </div>
              <div>
                <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                  Standard Unit
                </label>
                <input
                  type="text"
                  value={newMatUnit}
                  onChange={(e) => setNewMatUnit(e.target.value)}
                  placeholder="e.g. Bags, MT, Sq.Ft, Nos"
                  className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
                />
              </div>
            </div>

            <div>
              <label className="block text-xs font-black uppercase tracking-wider mb-1 text-[#2C2624]">
                Specification / Standard Notes
              </label>
              <textarea
                value={newMatSpec}
                onChange={(e) => setNewMatSpec(e.target.value)}
                rows={2}
                placeholder="e.g. Conforming to IS 12269; 50 kg moisture-proof HDPE packaging"
                className="w-full bg-white border-2 border-[#2C2624] p-2.5 font-bold text-xs text-[#2C2624] shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
              />
            </div>

            <button
              type="submit"
              disabled={isAddingMat || !newMatSubId}
              className="px-6 py-2.5 bg-[#B94D24] hover:bg-[#7D301A] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] active:translate-x-[1px] active:translate-y-[1px] transition"
            >
              {isAddingMat ? "Publishing Material..." : "+ Add Material to Catalogue →"}
            </button>
          </form>
        </div>
      )}

      {/* TAB 2B: CANDIDATE MATERIAL/SERVICE MAPPINGS QUEUE */}
      {activeTab === "mappings" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex justify-between items-center">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Candidate Vendor Mappings Queue</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Approve or reject automated directory-imported material and service mappings.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              {mappingsList.length} pending
            </span>
          </div>

          {mappingsList.length === 0 ? (
            <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              All candidate mappings have been reviewed.
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[520px]">
              <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Type</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Vendor</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Target Material / Service</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Source</th>
                    <th className="px-4 py-2.5 text-right">Review</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-[#2C2624] font-bold">
                  {mappingsList.map((m) => (
                    <tr key={m.id} className="hover:bg-[#FFE1C3]/40">
                      <td className="px-4 py-2.5 uppercase border-r border-[#2C2624]">{m.mapping_type}</td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{m.vendor_name}</td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{m.target_name}</td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{m.mapping_source || "directory_import"}</td>
                      <td className="px-4 py-2.5 text-right space-x-2">
                        <button
                          onClick={() => handleReviewMapping(m.mapping_type, m.id, "verified")}
                          className="px-2.5 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624]"
                        >
                          Verify
                        </button>
                        <button
                          onClick={() => handleReviewMapping(m.mapping_type, m.id, "rejected")}
                          className="px-2.5 py-1 bg-[#FFE1C3] text-[#7D301A] font-black uppercase text-[10px] border border-[#2C2624]"
                        >
                          Reject
                        </button>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* CATALOGUE REVIEW QUEUE */}
      {activeTab === "catalogue_review" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-3">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Catalogue Review Queue</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Review unresolved materials, aliases, candidate brands, product evidence and variant templates. Uncertain records remain unverified.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              {catalogueReview?.counts?.review_queue_total ?? 0} pending
            </span>
          </div>

          {adminError && (
            <div className="p-3 border-2 border-[#7D301A] bg-[#FEF7EC] text-[#7D301A] text-xs font-black uppercase">
              {adminError}
            </div>
          )}

          {catalogueReviewError ? (
            <div role="alert" className="p-4 text-xs font-bold text-[#7D301A]">
              {catalogueReviewError} <button type="button" className="underline" onClick={() => refreshCatalogueReview(adminToken)}>Retry</button>
            </div>
          ) : !catalogueReview ? (
            <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              Loading catalogue review queue...
            </div>
          ) : (catalogueReview.review_items || []).length === 0 ? (
            <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              No pending catalogue review records.
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[560px]">
              <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Type / Status</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Record and Evidence</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Entity</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-[#2C2624] font-bold">
                  {(catalogueReview.review_items || []).map((item: any) => {
                    let notes: any = {};
                    try { notes = JSON.parse(item.notes || "{}"); } catch { notes = { raw_notes: item.notes }; }
                    const evidenceUrls = String(notes.source_url || notes.reference_urls || notes.source_urls || "")
                      .split("|")
                      .map((u: string) => u.trim())
                      .filter((u: string) => /^https?:\/\//i.test(u));
                    const title = notes.product_or_model || notes.alias_name || notes.canonical_material_name || notes.material_family || item.source_record_key;
                    const subtitle = notes.brand_or_manufacturer || notes.material_family || notes.category || notes.subcategory || "";
                    const canApproveAlias = item.source_record_type === "material_alias_candidate" && String(item.canonical_entity_id || "").startsWith("mat_");
                    return (
                      <tr key={item.id} className="hover:bg-[#FFE1C3]/40 align-top">
                        <td className="px-4 py-2.5 border-r border-[#2C2624] uppercase">
                          <div>{String(item.source_record_type || "").replaceAll("_", " ")}</div>
                          <div className="mt-1 inline-block bg-[#FEF7EC] border border-[#2C2624] px-2 py-1 text-[10px]">
                            {item.mapping_status}
                          </div>
                        </td>
                        <td className="px-4 py-2.5 border-r border-[#2C2624] max-w-xl">
                          <div className="font-black text-[#2C2624]">{title}</div>
                          {subtitle && <div className="text-[#7D301A] mt-1">{subtitle}</div>}
                          {notes.review && <div className="mt-1 text-[11px]">{notes.review}</div>}
                          {notes.reason && <div className="mt-1 text-[11px]">{notes.reason}</div>}
                          {notes.what_remains_before_orderable_sku && (
                            <div className="mt-1 text-[11px]">Remaining verification: {notes.what_remains_before_orderable_sku}</div>
                          )}
                          {evidenceUrls.length > 0 && (
                            <div className="mt-2 flex flex-wrap gap-2">
                              {evidenceUrls.slice(0, 4).map((url: string) => (
                                <a key={url} href={url} target="_blank" rel="noreferrer" className="underline text-[#B94D24] text-[11px] break-all">
                                  Evidence link
                                </a>
                              ))}
                            </div>
                          )}
                        </td>
                        <td className="px-4 py-2.5 border-r border-[#2C2624] font-mono text-[10px] break-all">
                          {item.canonical_entity_id}
                        </td>
                        <td className="px-4 py-2.5 text-right space-x-2 whitespace-nowrap">
                          {canApproveAlias && (
                            <button
                              disabled={catalogueReviewBusy}
                              onClick={() => handleCatalogueReviewAction(item.id, "approve")}
                              className="px-2.5 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624] disabled:opacity-50"
                            >
                              Approve alias
                            </button>
                          )}
                          <button
                            disabled={catalogueReviewBusy}
                            onClick={() => handleCatalogueReviewAction(item.id, "request_verification")}
                            className="px-2.5 py-1 bg-white text-[#B94D24] font-black uppercase text-[10px] border border-[#2C2624] disabled:opacity-50"
                          >
                            Request info
                          </button>
                          <button
                            disabled={catalogueReviewBusy}
                            onClick={() => handleCatalogueReviewAction(item.id, "reject")}
                            className="px-2.5 py-1 bg-white text-[#7D301A] font-black uppercase text-[10px] border border-[#2C2624] disabled:opacity-50"
                          >
                            Reject
                          </button>
                          {!canApproveAlias && (
                            <div className="mt-2 text-[10px] font-bold text-[#2C2624] max-w-[180px] ml-auto">
                              Brand, product and variant records require primary-source verification; no automatic approval.
                            </div>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 2C: DUPLICATE VENDORS REVIEW */}
      {activeTab === "duplicates" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex justify-between items-center">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Possible Duplicate Vendors Review Queue</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Directory records flagged during CSV &amp; Web Research Leads ingestion for manual merge review.
              </p>
            </div>
            <span className="text-xs font-black bg-[#B94D24] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              {duplicatesList.length} flagged
            </span>
          </div>

          {duplicatesList.length === 0 ? (
            <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
              No pending duplicate reviews.
            </div>
          ) : (
            <div className="overflow-x-auto max-h-[520px]">
              <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                  <tr>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Vendor Name</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Town</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Phone</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Lead Origin</th>
                    <th className="px-4 py-2.5">Products / Specialties</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-[#2C2624] font-bold">
                  {duplicatesList.map((v) => (
                    <tr key={v.id} className="hover:bg-[#FFE1C3]/40">
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{v.name}</td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{v.town}</td>
                      <td className="px-4 py-2.5 font-mono border-r border-[#2C2624]">{v.phone}</td>
                      <td className="px-4 py-2.5 border-r border-[#2C2624]">{v.lead_origin}</td>
                      <td className="px-4 py-2.5 text-[#2C2624] max-w-sm truncate">{v.products_summary || "—"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* TAB 5: AUDIT LOGS */}
      {activeTab === "audit_logs" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-hidden p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex justify-between items-center">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">System Audit Trail</h3>
              <p className="text-xs text-[#2C2624] font-bold">Tamper-evident logs of logins, registrations, RFQs, quotes, and approvals</p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Showing {auditLogs.length} events
            </span>
          </div>

          <div className="overflow-x-auto max-h-[500px]">
            <table className="min-w-full divide-y-2 divide-black text-left text-xs">
              <thead className="bg-[#FEF7EC] text-[#2C2624] font-black uppercase tracking-wider sticky top-0">
                <tr>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Timestamp</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Action</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Entity Type</th>
                  <th className="px-4 py-2.5 border-r border-[#2C2624]">Entity ID</th>
                  <th className="px-4 py-2.5">Details</th>
                </tr>
              </thead>
              <tbody className="divide-y border-[#2C2624] font-bold text-[#2C2624]">
                {auditLogs.map((log) => (
                  <tr key={log.id} className="hover:bg-[#FEF7EC]">
                    <td className="px-4 py-2.5 font-mono text-[#2C2624] border-r border-[#2C2624]">{log.created_at}</td>
                    <td className="px-4 py-2.5 font-black text-[#2C2624] border-r border-[#2C2624]">{log.action}</td>
                    <td className="px-4 py-2.5 border-r border-[#2C2624]">{log.entity_type}</td>
                    <td className="px-4 py-2.5 font-mono text-[#2C2624] border-r border-[#2C2624]">{log.entity_id}</td>
                    <td className="px-4 py-2.5 text-[#2C2624] max-w-xs truncate">{log.details ? JSON.stringify(log.details) : "—"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
      {/* TAB 7: USER MANAGEMENT */}
      {activeTab === "users" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">User &amp; Role Administration</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Change organisation-compatible roles and suspend accounts. Administrator access is managed through secure provisioning.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1">{usersList.length} users</span>
          </div>
          {adminError && <div className="border-2 border-[#2C2624] bg-[#FFE1C3] p-2 text-xs font-black">{adminError}</div>}
          <div className="overflow-x-auto max-h-[520px]">
            <table className="w-full text-xs border-2 border-[#2C2624]">
              <thead className="bg-[#2C2624] text-white uppercase text-[10px] sticky top-0">
                <tr>
                  <th className="p-2 text-left">User</th>
                  <th className="p-2 text-left">Organisation</th>
                  <th className="p-2 text-left">Role</th>
                  <th className="p-2 text-left">Active</th>
                </tr>
              </thead>
              <tbody>
                {usersList.map((u) => (
                  <tr key={u.id} className="border-t border-[#2C2624] font-bold">
                    <td className="p-2">
                      <div className="font-black">{u.full_name}</div>
                      <div className="font-mono text-[10px] text-[#2C2624]">{u.email}</div>
                    </td>
                    <td className="p-2">
                      <div>{u.org_name || "—"}</div>
                      <div className="text-[10px] uppercase text-[#2C2624]">{u.org_type || ""}</div>
                    </td>
                    <td className="p-2">
                      <select
                        value={u.role}
                        disabled={adminBusy || u.org_type === "admin" || u.role === "admin"}
                        onChange={(e) => handleUpdateUser(u.id, { role: e.target.value })}
                        className="p-1 border-2 border-[#2C2624] text-[11px] font-black bg-white uppercase"
                      >
                        {Array.from(new Set([u.role, ...(u.org_type === "builder" ? ["buyer", "approver", "builder", "viewer"] : u.org_type === "vendor" ? ["vendor", "vendor_admin"] : ["admin"])] )).map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                    </td>
                    <td className="p-2">
                      <button
                        type="button"
                        disabled={adminBusy || u.org_type === "admin" || u.role === "admin"}
                        onClick={() => window.confirm(u.is_active ? "Suspend this user and revoke their sessions?" : "Reactivate this user?") && handleUpdateUser(u.id, { is_active: !u.is_active })}
                        className={`px-2 py-1 border-2 border-[#2C2624] text-[10px] font-black uppercase ${
                          u.is_active ? "bg-[#FFE1C3]" : "bg-[#FFE1C3]"
                        }`}
                      >
                        {u.is_active ? "Active" : "Inactive"}
                      </button>
                    </td>
                  </tr>
                ))}
                {usersList.length === 0 && (
                  <tr><td className="p-3 text-[#2C2624]" colSpan={4}>No users found.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}

      {/* TAB 8: ORGANISATION MANAGEMENT */}
      {activeTab === "orgs" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-4">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Organisation &amp; Approval Policy</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Set per-organisation approval tiers. Values are captured in ₹ and stored as integer paise.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1">{orgsList.length} organisations</span>
          </div>
          {adminError && <div className="border-2 border-[#2C2624] bg-[#FFE1C3] p-2 text-xs font-black">{adminError}</div>}
          <div className="space-y-3">
            {orgsList.map((o) => (
              <OrgPolicyRow
                key={o.id}
                org={o}
                busy={adminBusy}
                onToggle={() => handleToggleOrganization(o.id)}
                onSave={(auto: string, second: string) => handleUpdateOrganization(o, auto, second)}
              />
            ))}
            {orgsList.length === 0 && <p className="text-xs font-bold text-[#2C2624]">No organisations found.</p>}
          </div>
        </div>
      )}

      {/* TAB 6: WHATSAPP OPERATIONS */}
      {activeTab === "whatsapp" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 space-y-5">
          <div className="border-b-2 border-[#2C2624] pb-3 flex flex-wrap justify-between items-center gap-2">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">WhatsApp Cloud API Operations</h3>
              <p className="text-xs text-[#2C2624] font-bold">
                Provider status, approved templates, and delivery logs. Consent is managed per vendor under DPDP Act 2023.
              </p>
            </div>
            <button
              type="button"
              onClick={() => adminToken && loadAdminData(adminToken)}
              className="px-3 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#B94D24]"
            >
              ↻ Refresh
            </button>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <div className="text-[10px] font-black uppercase text-[#2C2624]">Provider</div>
              <div className="font-black uppercase">{waProvider?.provider || "—"}</div>
            </div>
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <div className="text-[10px] font-black uppercase text-[#2C2624]">Delivery Mode</div>
              <div className="font-black uppercase">{waProvider?.mock ? "Mock (no real sends)" : "Live Meta Cloud API"}</div>
            </div>
            <div className="p-3 border-2 border-[#2C2624] bg-[#FEF7EC]">
              <div className="text-[10px] font-black uppercase text-[#2C2624]">Consent Text Version</div>
              <div className="font-black uppercase">{waProvider?.consent_text_version || "—"}</div>
            </div>
          </div>

          <div>
            <h4 className="text-sm font-black uppercase mb-2">Active Templates ({waTemplates.length})</h4>
            <div className="overflow-x-auto">
              <table className="w-full text-xs border-2 border-[#2C2624]">
                <thead className="bg-[#2C2624] text-white uppercase text-[10px]">
                  <tr>
                    <th className="p-2 text-left">Name</th>
                    <th className="p-2 text-left">Category</th>
                    <th className="p-2 text-left">Language</th>
                    <th className="p-2 text-left">Status</th>
                  </tr>
                </thead>
                <tbody>
                  {waTemplates.map((t) => (
                    <tr key={t.id} className="border-t border-[#2C2624] font-bold">
                      <td className="p-2 font-mono">{t.name}</td>
                      <td className="p-2">{t.category || "—"}</td>
                      <td className="p-2">{t.language || "en"}</td>
                      <td className="p-2 uppercase">{t.status || (t.is_active ? "active" : "inactive")}</td>
                    </tr>
                  ))}
                  {waTemplates.length === 0 && (
                    <tr><td className="p-3 text-[#2C2624]" colSpan={4}>No templates found.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="flex flex-wrap items-center justify-between gap-2">
            <h4 className="text-sm font-black uppercase">Message Delivery Logs ({waMessages.length})</h4>
            <select
              value={waStatusFilter}
              onChange={(e) => setWaStatusFilter(e.target.value)}
              className="p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
            >
              <option value="">All statuses</option>
              <option value="queued">Queued</option>
              <option value="sent">Sent</option>
              <option value="delivered">Delivered</option>
              <option value="failed">Failed</option>
              <option value="read">Read</option>
            </select>
          </div>
          <div className="overflow-x-auto max-h-[420px]">
            <table className="w-full text-xs border-2 border-[#2C2624]">
              <thead className="bg-[#2C2624] text-white uppercase text-[10px] sticky top-0">
                <tr>
                  <th className="p-2 text-left">Recipient</th>
                  <th className="p-2 text-left">Template / Event</th>
                  <th className="p-2 text-left">Status</th>
                  <th className="p-2 text-left">Provider Ref</th>
                  <th className="p-2 text-left">Created</th>
                </tr>
              </thead>
              <tbody>
                {waMessages
                  .filter((m) => !waStatusFilter || String(m.status).toLowerCase() === waStatusFilter)
                  .map((m) => (
                    <tr key={m.id} className="border-t border-[#2C2624] font-bold">
                      <td className="p-2 font-mono">{m.recipient_phone || m.phone || "—"}</td>
                      <td className="p-2">{m.template_name || m.event_type || m.message_type || "—"}</td>
                      <td className="p-2 uppercase">{m.status || "—"}</td>
                      <td className="p-2 font-mono text-[#2C2624]">{m.provider_message_id || "—"}</td>
                      <td className="p-2 font-mono text-[#2C2624]">{m.created_at || "—"}</td>
                    </tr>
                  ))}
                {waMessages.filter((m) => !waStatusFilter || String(m.status).toLowerCase() === waStatusFilter).length === 0 && (
                  <tr><td className="p-3 text-[#2C2624]" colSpan={5}>No WhatsApp messages recorded.</td></tr>
                )}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
}

function OrgPolicyRow({
  org,
  busy,
  onToggle,
  onSave,
}: {
  org: any;
  busy: boolean;
  onToggle: () => void;
  onSave: (autoInr: string, secondInr: string) => void;
}) {
  const [autoInr, setAutoInr] = React.useState(String(Math.trunc((org.auto_approve_under_paise || 0) / 100)));
  const [secondInr, setSecondInr] = React.useState(String(Math.trunc((org.second_approval_above_paise || 0) / 100)));
  return (
    <div className="border-2 border-[#2C2624] p-3 grid grid-cols-1 lg:grid-cols-6 gap-2 items-end">
      <div className="lg:col-span-2">
        <div className="font-black text-sm">{org.name}</div>
        <div className="text-[10px] font-bold uppercase text-[#2C2624]">
          {org.org_type} · {org.users_count} users · {org.vendors_count} vendors ·{" "}
          <span className={org.is_active ? "text-[#7D301A]" : "text-[#7D301A]"}>
            {org.is_active ? "active" : "inactive"}
          </span>
        </div>
      </div>
      <label className="text-[10px] font-black uppercase">
        Auto-approve ≤ ₹
        <input
          value={autoInr}
          onChange={(e) => setAutoInr(e.target.value)}
          className="mt-1 w-full p-1.5 border-2 border-[#2C2624] text-xs font-bold bg-white"
        />
      </label>
      <label className="text-[10px] font-black uppercase">
        Two approvals above ₹
        <input
          value={secondInr}
          onChange={(e) => setSecondInr(e.target.value)}
          className="mt-1 w-full p-1.5 border-2 border-[#2C2624] text-xs font-bold bg-white"
        />
      </label>
      <button
        type="button"
        disabled={busy}
        onClick={() => onSave(autoInr, secondInr)}
        className="px-3 py-2 bg-[#B94D24] text-white text-[10px] font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
      >
        Save tiers
      </button>
      <button
        type="button"
        disabled={busy || org.org_type === "admin"}
        onClick={onToggle}
        className={`px-3 py-2 text-[10px] font-black uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50 ${
          org.is_active ? "bg-[#FFE1C3]" : "bg-[#FFE1C3]"
        }`}
      >
        {org.is_active ? "Deactivate" : "Activate"}
      </button>
    </div>
  );
}
