"use client";

import React, { useState, useEffect } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

type AdminTab = "overview" | "verifications" | "listings" | "vendors" | "mappings" | "duplicates" | "builders" | "integrations" | "materials" | "audit_logs" | "whatsapp" | "users" | "orgs";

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
                Connection status and delivery health for builder integrations. API keys and webhook signing secrets are never shown here.
              </p>
            </div>
            <span className="text-xs font-black bg-[#2C2624] text-white px-2.5 py-1 border-2 border-[#2C2624]">
              Total: {integrationsList.length}
            </span>
          </div>

          {integrationsList.length === 0 ? (
            <p className="text-xs font-bold text-[#2C2624]/80 border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
              No builder integrations have been configured yet.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="min-w-full divide-y-2 divide-black text-left text-xs">
                <thead className="bg-[#FEF7EC] text-[#2C2624] font-black uppercase tracking-wider">
                  <tr>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Builder Name</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Integration Identifier</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Status</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Created</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Last Activity</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Last Successful Request</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Last Successful Webhook</th>
                    <th className="px-4 py-2.5 border-r border-[#2C2624]">Failed / Retrying Deliveries</th>
                    <th className="px-4 py-2.5">Active</th>
                  </tr>
                </thead>
                <tbody className="divide-y border-[#2C2624] font-bold text-[#2C2624]">
                  {integrationsList.map((intg: any) => (
                    <tr key={intg.integration_id} className="hover:bg-[#FEF7EC] align-top">
                      <td className="px-4 py-3 font-black border-r border-[#2C2624]">
                        {intg.builder_name}
                        {intg.display_name ? (
                          <div className="text-[10px] font-bold text-[#2C2624]/70">{intg.display_name}</div>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 font-mono border-r border-[#2C2624]">
                        {intg.integration_identifier}
                        <div className="text-[10px] text-[#2C2624]/60">{intg.integration_id}</div>
                      </td>
                      <td className="px-4 py-3 border-r border-[#2C2624]">
                        <span
                          className={`inline-block border border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${
                            intg.connection_status === "connected" ? "bg-[#15803D] text-white" : "bg-[#FEF7EC] text-[#2C2624]"
                          }`}
                        >
                          {intg.connection_status === "connected" ? "Connected" : "Disconnected"}
                        </span>
                        <div className="mt-1 text-[10px] font-bold text-[#2C2624]/70">
                          API key: {String(intg.api_key_status || "").replace(/_/g, " ")} • Webhook: {String(intg.webhook_status || "").replace(/_/g, " ")}
                        </div>
                      </td>
                      <td className="px-4 py-3 border-r border-[#2C2624]">{formatAdminDate(intg.created_at)}</td>
                      <td className="px-4 py-3 border-r border-[#2C2624]">{formatAdminDate(intg.last_activity)}</td>
                      <td className="px-4 py-3 border-r border-[#2C2624]">{formatAdminDate(intg.last_successful_api_request)}</td>
                      <td className="px-4 py-3 border-r border-[#2C2624]">{formatAdminDate(intg.last_successful_webhook_delivery)}</td>
                      <td className="px-4 py-3 border-r border-[#2C2624] font-mono">
                        {intg.failed_delivery_count ?? 0}
                      </td>
                      <td className="px-4 py-3 uppercase">{intg.is_active ? "Active" : "Inactive"}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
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
