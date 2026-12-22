"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";
import RequirementFormView, { type RequirementLineInput } from "@/components/procurement/RequirementFormView";
import VendorInviteLinksPanel from "@/components/procurement/VendorInviteLinksPanel";

// URL text is only a navigation hint. Never present a user-controlled name as
// the shop being invited; resolve the selected vendor to the actual record.
async function fetchDirectVendor(vendorId: string, token: string): Promise<{ id: string; name: string }> {
  const vendor: any = await fetchApi(`/vendors/${encodeURIComponent(vendorId)}`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!vendor || String(vendor.id) !== vendorId || !String(vendor.name || "").trim() || vendor.is_active === false) {
    throw new Error("The selected supplier could not be confirmed.");
  }
  return { id: vendorId, name: String(vendor.name).trim() };
}

export default function PostRequirementPage() {
  const [loading, setLoading] = useState(true);
  const [token, setToken] = useState("");
  const [user, setUser] = useState<any>(null);
  const [projects, setProjects] = useState<any[]>([]);
  const [submittedResult, setSubmittedResult] = useState<any>(null);
  const [prefillTitle, setPrefillTitle] = useState<string>("");
  const [directVendorError, setDirectVendorError] = useState<string | null>(null);
  const [prefillItems, setPrefillItems] = useState<RequirementLineInput[] | undefined>(undefined);
  const [prefillEligibilityMode, setPrefillEligibilityMode] = useState<"invite_only" | "all_eligible">("invite_only");
  const [prefillVendors, setPrefillVendors] = useState<Array<{ id: string; name: string }>>([]);
  const [fromCart, setFromCart] = useState<boolean>(false);
  const [authNextPath, setAuthNextPath] = useState<string>("/post-requirement");

  useEffect(() => {
    async function init() {
      const currentPath = window.location.pathname + window.location.search;
      setAuthNextPath(currentPath || "/post-requirement");

      const storedToken = localStorage.getItem("nb_token") || "";
      const storedUserStr = localStorage.getItem("nb_user");
      if (!storedToken || !storedUserStr) {
        setLoading(false);
        return;
      }

      try {
        const parsedUser = JSON.parse(storedUserStr);
        setToken(storedToken);
        setUser(parsedUser);

        if (
          parsedUser.role === "admin" ||
          parsedUser.role === "buyer" ||
          parsedUser.role === "approver" ||
          parsedUser.org_type === "builder"
        ) {
          const projData: any = await fetchApi("/projects", {
            headers: { Authorization: `Bearer ${storedToken}` },
          }).catch(() => []);
          setProjects(Array.isArray(projData) ? projData : []);
        }

        const sp = new URLSearchParams(window.location.search);
        const openCart = sp.get("cart") === "1";
        const modeParam = sp.get("mode");
        if (modeParam === "all_eligible") {
          setPrefillEligibilityMode("all_eligible");
        }
        const service = sp.get("rfq_service") || sp.get("service_name");
        const serviceId = sp.get("service_id");
        const materialId = sp.get("material_id");
        const materialName = sp.get("material_name");
        const unitParam = sp.get("unit");
        const vendorId = sp.get("vendor_id");
        let vendorName = "";

        if (vendorId) {
          // A direct RFQ always begins as an individual invitation, even if
          // someone edits the URL to include an all-eligible distribution mode.
          setPrefillEligibilityMode("invite_only");
          try {
            const confirmedVendor = await fetchDirectVendor(vendorId, storedToken);
            vendorName = confirmedVendor.name;
            setPrefillVendors([confirmedVendor]);
          } catch {
            setDirectVendorError("This supplier is unavailable or could not be confirmed. No requirement has been created.");
            return;
          }
        }

        if (openCart) {
          const rawCart = JSON.parse(localStorage.getItem("nb_requisition_cart") || "[]");
          if (Array.isArray(rawCart) && rawCart.length > 0) {
            setPrefillItems(
              rawCart.map((c: any) => ({
                material_id: c.material_id || null,
                service_id: c.service_id || null,
                material_name: c.material_name || "",
                subcategory_name: c.subcategory_name || "General",
                quantity: Number(c.quantity) || 1,
                unit: c.unit || "Unit",
                spec_notes: c.spec_notes || "",
                search_query: c.material_name || "",
                search_results: [],
                is_searching: false,
                brand_id: c.brand_id || null,
                product_id: c.product_id || null,
                product_variant_id: c.product_variant_id || null,
                orderable_variant_id: c.orderable_variant_id || null,
                selected_product_label: c.selected_product_label || null,
                selected_variant_label: c.selected_variant_label || null,
                verification_status: c.verification_status || null,
              }))
            );
            setPrefillTitle(
              rawCart.length > 1
                ? "Requisition Cart Material Request"
                : `Requirement for ${rawCart[0].material_name || "Material"}`
            );
            setFromCart(true);
          }
        } else if (service || serviceId) {
          setPrefillTitle(`Service Quote: ${service || "Service Request"}`);
          setPrefillItems([
            {
              material_id: null,
              service_id: serviceId || null,
              requirement_kind: "service",
              material_name: service || "",
              subcategory_name: service || "General",
              quantity: 1,
              unit: unitParam || "Job",
              spec_notes: "Service quotation request",
              search_query: service || "",
              search_results: [],
              is_searching: false,
            },
          ]);
        } else if (materialName || materialId) {
          setPrefillTitle(`Requirement for ${materialName || "Catalogue Material"}`);
          setPrefillItems([
            {
              material_id: materialId || null,
              service_id: null,
              material_name: materialName || "",
              subcategory_name: "General",
              quantity: 1,
              unit: unitParam || "Unit",
              spec_notes: "",
              search_query: materialName || "",
              search_results: [],
              is_searching: false,
            },
          ]);
        } else if (vendorId) {
          setPrefillTitle(`Direct RFQ to ${vendorName || "Selected Vendor"}`);
        }
      } catch (e) {
        console.error(e);
      } finally {
        setLoading(false);
      }
    }
    init();
  }, []);

  if (loading) {
    return (
      <div className="max-w-4xl mx-auto px-4 py-16 text-center font-black uppercase text-xs">
        Loading Purchase Requirement Form...
      </div>
    );
  }

  if (!token || !user) {
    return (
      <div className="min-h-[70vh] flex items-center justify-center p-6 bg-[#FEF7EC]">
        <div className="max-w-md w-full bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-5">
          <div className="w-14 h-14 bg-[#B94D24] text-white border-2 border-[#2C2624] flex items-center justify-center text-2xl font-black mx-auto shadow-[3px_3px_0px_#2C2624]">
            🔒
          </div>
          <h1 className="text-2xl font-black uppercase text-[#2C2624]">Builder Sign In Required</h1>
          <p className="text-xs font-bold text-[#2C2624]">
            Sign in as a Builder or Admin to post a purchase requirement and generate signed vendor quotation links.
          </p>
          <div className="space-y-3">
            <Link
              href={`/auth?role=builder&mode=login&next=${encodeURIComponent(authNextPath)}`}
              className="block w-full py-3 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
            >
              Sign In to Post Requirement &rarr;
            </Link>
            <Link
              href={`/auth?role=builder&mode=register&next=${encodeURIComponent(authNextPath)}`}
              className="block w-full py-2.5 bg-white text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624]"
            >
              Create Builder Account
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (user.org_type === "vendor" && user.role !== "admin") {
    return (
      <div className="max-w-xl mx-auto px-4 py-16">
        <div className="bg-white border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-4">
          <h1 className="text-xl font-black uppercase text-[#2C2624]">Builder Account Required</h1>
          <p className="text-xs font-bold text-[#2C2624]">
            Posting purchase requirements is reserved for Builder accounts. You are currently signed in as a Vendor.
          </p>
          <Link
            href="/portal/vendor"
            className="inline-block px-5 py-2.5 bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
          >
            Go to Vendor Portal &rarr;
          </Link>
        </div>
      </div>
    );
  }

  if (directVendorError) {
    return (
      <div className="max-w-xl mx-auto px-4 py-16">
        <div className="bg-white border-4 border-[#2C2624] p-8 space-y-4 text-center">
          <h1 className="text-xl font-black uppercase">Selected supplier unavailable</h1>
          <p role="alert" className="text-xs font-bold">{directVendorError}</p>
          <Link href="/vendors" className="inline-block p-3 border-2 border-[#2C2624] font-black text-xs">Choose another supplier</Link>{" "}
          <a href="/post-requirement" className="inline-block p-3 bg-[#2C2624] text-white font-black text-xs">Create a general requirement</a>
        </div>
      </div>
    );
  }

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 py-10 space-y-6">
      {submittedResult ? (
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-6">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b-3 border-[#2C2624] pb-4">
            <div>
              <span className="bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs px-2.5 py-1 border-2 border-[#2C2624]">
                ✓ REQUIREMENT &amp; VENDOR FORM CREATED
              </span>
              <h1 className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-[#2C2624] mt-2">
                {submittedResult.title}
              </h1>
            </div>
            <div className="text-right font-mono text-xs space-y-1">
              <div className="bg-[#2C2624] text-white px-2.5 py-1 font-black">
                {submittedResult.requirement_code}
              </div>
              {submittedResult.rfq_number && (
                <div className="bg-[#B94D24] text-white px-2.5 py-1 font-black border border-[#2C2624]">
                  {submittedResult.rfq_number}
                </div>
              )}
            </div>
          </div>

          <div className="p-4 bg-[#FEF7EC] border-3 border-[#2C2624] text-xs font-bold text-[#2C2624]">
            Share a <strong>signed vendor link</strong> from the section below with each supplier (Copy Signed Link / WhatsApp). The vendor opens that link, enters unit rates and GST, and submits the quote back — the generic <code>/quote/&lt;rfq&gt;</code> URL is a read-only preview only.
          </div>

          {submittedResult.rfq_id && (
            <Link href={`/portal/builder/rfqs/${submittedResult.rfq_id}`} className="inline-block bg-[#2C2624] px-4 py-3 text-sm font-bold text-white">
              View RFQ and collection deadline
            </Link>
          )}

          {submittedResult.rfq_id && (
            <VendorInviteLinksPanel
              rfqId={submittedResult.rfq_id}
              rfqNumber={submittedResult.rfq_number}
              title={submittedResult.title}
              token={token}
            />
          )}

          <div className="flex flex-wrap justify-between items-center gap-3 pt-2 border-t-2 border-[#2C2624]">
            <button
              type="button"
              onClick={() => {
                // A generic new requirement must not silently inherit a previous
                // direct recipient, shopping-cart context or broadcast mode.
                setPrefillVendors([]);
                setPrefillEligibilityMode("invite_only");
                setPrefillItems(undefined);
                setPrefillTitle("");
                setFromCart(false);
                setAuthNextPath("/post-requirement");
                window.history.replaceState(window.history.state, "", "/post-requirement");
                setSubmittedResult(null);
              }}
              className="px-4 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#FEF7EC]"
            >
              + Post Another Requirement
            </button>
            <div className="flex flex-wrap gap-3">
              <Link
                href="/purchase-management"
                className="px-5 py-2.5 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
              >
                📋 Go to Purchase Management &rarr;
              </Link>
            </div>
          </div>
        </div>
      ) : (
        <RequirementFormView
          mode="create"
          token={token}
          projects={projects}
          initialProjectId=""
          initialDeliveryAddress=""
          initialTitle={prefillTitle}
          initialItems={prefillItems}
          initialEligibilityMode={prefillEligibilityMode}
          initialVendorIds={prefillVendors}
          onProjectCreated={(newProj) => setProjects((prev) => [newProj, ...prev])}
          onSubmitted={(res) => {
            if (fromCart) {
              localStorage.removeItem("nb_requisition_cart");
              setFromCart(false);
            }
            setPrefillItems(undefined);
            setPrefillTitle("");
            setSubmittedResult(res);
          }}
        />
      )}
    </div>
  );
}
