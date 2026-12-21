"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

type AdminTab = "overview" | "verifications" | "listings" | "vendors" | "mappings" | "duplicates" | "builders" | "integrations" | "materials" | "audit_logs" | "whatsapp" | "users" | "orgs" | "procurement";

function formatAdminDate(value: any): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}

export default function AdminConsolePage() {
  const [activeTab, setActiveTab] = useState<AdminTab>("overview");
  const [overview, setOverview] = useState<any>(null);
  const [verifications, setVerifications] = useState<any[]>([]);
  const [productListings, setProductListings] = useState<any[]>([]);
  const [verifFilter, setVerifFilter] = useState<"all" | "pending" | "approved" | "rejected">("all");
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [vendorsList, setVendorsList] = useState<any[]>([]);
  const [mappingsList, setMappingsList] = useState<any[]>([]);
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
  const [newMatUnit, setNewMatUnit] = useState("Unit");
  const [newMatSpec, setNewMatSpec] = useState("");
  const [addMatSuccess, setAddMatSuccess] = useState<string | null>(null);
  const [addMatError, setAddMatError] = useState<string | null>(null);
  const [isAddingMat, setIsAddingMat] = useState(false);

  const [adminRequirements, setAdminRequirements] = useState<any[]>([]);
  const [procurementHistory, setProcurementHistory] = useState<any>(null);
  const [procurementLoading, setProcurementLoading] = useState(false);
  const [procurementQuery, setProcurementQuery] = useState("");
  const [procurementStatus, setProcurementStatus] = useState("");
  const [procurementError, setProcurementError] = useState<string | null>(null);
  const [expandedProcurementPoId, setExpandedProcurementPoId] = useState<string | null>(null);

  const loadAdminData = async (token: string) => {
    try {
      const authHeaders = { Authorization: `Bearer ${token}` };
      const [ov, verifs, pListings, logs, vends, maps, dups, blds, cats, waProv, waTpl, waMsgs, usrs, orgs, intgs] = await Promise.all([
        fetchApi<any>("/admin/overview", { headers: authHeaders }).catch(() => null),
        fetchApi<any>("/admin/verifications", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/admin/listings?status=pending_review&limit=100", { headers: authHeaders }).catch(() => ({ listings: [] })),
        fetchApi<any>("/admin/audit-logs", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/admin/vendors?limit=100", { headers: authHeaders }).catch(() => ({ vendors: [] })),
        fetchApi<any>("/admin/mappings?mapping_status=candidate&limit=100", { headers: authHeaders }).catch(() => ({ mappings: [] })),
        fetchApi<any>("/admin/duplicate-reviews", { headers: authHeaders }).catch(() => ({ vendors: [] })),
        fetchApi<any>("/admin/builders", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/catalogue/categories").catch(() => []),
        fetchApi<any>("/notifications/whatsapp/provider-status", { headers: authHeaders }).catch(() => null),
        fetchApi<any>("/notifications/whatsapp/templates", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/notifications/whatsapp/messages?limit=100", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/admin/users", { headers: authHeaders }).catch(() => ({ users: [] })),
        fetchApi<any>("/admin/organizations", { headers: authHeaders }).catch(() => ({ organizations: [] })),
        fetchApi<any>("/admin/integrations", { headers: authHeaders }).catch(() => ({ integrations: [] })),
      ]);

      setOverview(ov);
      setVerifications(verifs || []);
      setProductListings(pListings?.listings || []);
      setAuditLogs(logs || []);
      setVendorsList(vends?.vendors || []);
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
      fetchApi<any>("/admin/requirements?limit=100", { headers: authHeaders })
        .then((rq) => setAdminRequirements(Array.isArray(rq?.requirements) ? rq.requirements : []))
        .catch(() => setAdminRequirements([]));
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

  const handleToggleVerifyVendor = async (vendorId: string) => {
    try {
      const res: any = await fetchApi(`/admin/vendors/${vendorId}/toggle-verify`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
      });
      setVendorsList((prev) =>
        prev.map((v) => (v.id === vendorId ? { ...v, is_verified: res.is_verified, verification_status: res.verification_status } : v))
      );
    } catch (err: any) {
      alert(`Error toggling vendor verification: ${err.message}`);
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
    setAdminBusy(true);
    setAdminError(null);
    try {
      const res: any = await fetchApi(`/admin/organizations/${orgId}/toggle-active`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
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

  const handleAddMaterial = async (e: React.FormEvent) => {
    e.preventDefault();
    setAddMatSuccess(null);
    setAddMatError(null);
    if (!newMatName.trim()) {
      setAddMatError("Material name is required");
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

  const handleReviewVerification = async (verificationId: string, decision: "approve" | "reject") => {
    let reason = "";
    if (decision === "reject") {
      const promptRes = window.prompt("Enter reason for rejecting this verification request:");
      if (!promptRes || !promptRes.trim()) return;
      reason = promptRes.trim();
    } else {
      reason = "Approved via Admin Verification Console";
    }
    try {
      await fetchApi(`/admin/verifications/${verificationId}/review`, {
        method: "POST",
        headers: { Authorization: `Bearer ${adminToken}` },
        body: JSON.stringify({ decision, reason, notes: reason }),
      });
      await loadAdminData(adminToken);
    } catch (err: any) {
      alert(`Verification review failed: ${err.message}`);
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
            Connect and Builds B2B Construction Procurement Marketplace &bull; Full Catalog &amp; User Oversight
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
          { id: "vendors", label: `🚛 Vendors Directory (${vendorsList.length})` },
          { id: "mappings", label: `🔗 Mapping Queue (${mappingsList.length})` },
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

          <div className="bg-[#FFE1C3] p-6 border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
            <h3 className="text-sm font-black uppercase text-[#2C2624] mb-2">⚡ Quick Administrative Actions</h3>
            <p className="text-xs text-[#2C2624] font-bold mb-4">
              As Super Administrator, you have unrestricted access to inspect both the Builder and Vendor portals in real-time, test requisition flows, verify local merchants, and expand the materials catalogue.
            </p>
            <div className="flex flex-wrap gap-3">
              <Link href="/portal/builder" className="px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] hover:bg-[#2C2624]">
                🏗️ Test Post Requirement &amp; Projects &rarr;
              </Link>
              <Link href="/portal/vendor" className="px-4 py-2 bg-[#B94D24] text-white text-xs font-black uppercase border-2 border-[#2C2624] hover:opacity-90">
                🚛 Test Supplier Quotation Submission &rarr;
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
                  onChange={(e) => setProcurementQuery(e.target.value)}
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
                  }}
                  className="px-3 py-2 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624]"
                >
                  Clear Filters
                </button>
              )}
              <div className="text-[10px] font-bold uppercase text-[#2C2624]/70 pb-1">
                {procurementHistory
                  ? `${procurementHistory.total ?? procurementHistory.count ?? 0} record(s) • Pending approval: ${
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
              {(["all", "pending", "approved", "rejected"] as const).map((st) => (
                <button
                  key={st}
                  onClick={() => setVerifFilter(st)}
                  className={`px-2.5 py-1 text-[11px] font-black uppercase border-2 border-[#2C2624] ${
                    verifFilter === st ? "bg-[#2C2624] text-white" : "bg-white text-[#2C2624] hover:bg-[#FEF7EC]"
                  }`}
                >
                  {st} ({st === "all" ? verifications.length : verifications.filter((v) => v.status === st).length})
                </button>
              ))}
            </div>
          </div>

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
                            {v.status}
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
                          <button
                            onClick={() => handleReviewVerification(v.id, "approve")}
                            className="px-2.5 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624]"
                          >
                            Approve
                          </button>
                          <button
                            onClick={() => handleReviewVerification(v.id, "reject")}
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

      {/* TAB 2: VENDORS DIRECTORY & VERIFICATION */}
      {activeTab === "vendors" && (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] overflow-hidden space-y-4 p-6">
          <div className="flex justify-between items-center border-b-2 border-[#2C2624] pb-3">
            <div>
              <h3 className="text-base font-black uppercase text-[#2C2624]">Local Supplier Directory &amp; Verification</h3>
              <p className="text-xs text-[#2C2624] font-bold">Manage vendor verification status across listed towns and cities</p>
            </div>
            <span className="text-xs font-black bg-[#B94D24] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Total: {vendorsList.length}
            </span>
          </div>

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
                        {v.is_verified ? "✓ Verified" : "⏳ Pending"}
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
                        onClick={() => handleToggleVerifyVendor(v.id)}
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
            {adminRequirements.length === 0 ? (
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
                Health, webhook delivery, scheduled jobs and credential lifecycle for builder integrations. API keys and webhook signing secrets are never shown here.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Showing: {integrationsList.length}
            </span>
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
              No builder integrations match these filters.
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
                          <div className="font-black uppercase text-[10px]">Recent Deliveries ({intg.deliveries?.total_count ?? 0})</div>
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

                          <div className="font-black uppercase text-[10px] pt-2">Scheduled Digests ({intg.scheduled_jobs?.total_count ?? 0})</div>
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
              disabled={isAddingMat}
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
                Change roles and deactivate accounts. The last active administrator cannot be removed.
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
                        disabled={adminBusy}
                        onChange={(e) => handleUpdateUser(u.id, { role: e.target.value })}
                        className="p-1 border-2 border-[#2C2624] text-[11px] font-black bg-white uppercase"
                      >
                        {["admin", "buyer", "approver", "vendor", "vendor_admin", "viewer"].map((r) => (
                          <option key={r} value={r}>{r}</option>
                        ))}
                      </select>
                    </td>
                    <td className="p-2">
                      <button
                        type="button"
                        disabled={adminBusy}
                        onClick={() => handleUpdateUser(u.id, { is_active: !u.is_active })}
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
        disabled={busy}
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
