"use client";

import React, { useState, useEffect } from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

interface VendorMatch {
  vendor_id: string;
  name: string;
  town: string;
  district: string;
  state: string;
  pincode: string;
  is_verified: boolean;
  products_summary: string | null;
  match_type: "material_match" | "subcategory_match" | "alias_match" | "keyword_candidate";
  match_types: string[];
  match_explanation: string;
  phone_masked: string;
}

interface ApprovedProductListing {
  id: string;
  vendor_id: string;
  vendor_name: string;
  vendor_town: string;
  product_name: string;
  brand: string | null;
  specification: string | null;
  unit: string;
  unit_price_inr: string | null;
  gst_rate_bps: number | null;
  gst_included: boolean;
  availability_status: string;
  min_order_qty: number | null;
  delivery_locations: string[];
  updated_at: string | null;
}

interface MaterialVendorsResponse {
  material_id: string;
  material_name: string;
  subcategory_name: string;
  total_matched: number;
  verified_count?: number;
  candidate_count?: number;
  approved_listings?: ApprovedProductListing[];
  vendors: VendorMatch[];
}

export default function MaterialDetailPage() {
  const params = useParams();
  const router = useRouter();
  const materialId = params.id as string;

  const [material, setMaterial] = useState<any>(null);
  const [vendorsData, setVendorsData] = useState<MaterialVendorsResponse | null>(null);
  const [verifiedOnly, setVerifiedOnly] = useState<boolean>(false);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingVendors, setLoadingVendors] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [cartNotice, setCartNotice] = useState<string | null>(null);

  useEffect(() => {
    fetchApi(`/catalogue/materials/${materialId}`)
      .then((data) => {
        setMaterial(data);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });
  }, [materialId]);

  useEffect(() => {
    setLoadingVendors(true);
    const qs = verifiedOnly ? "?verified_only=true" : "";
    fetchApi<MaterialVendorsResponse>(`/catalogue/materials/${materialId}/vendors${qs}`)
      .then((data) => {
        setVendorsData(data);
        setLoadingVendors(false);
      })
      .catch((err) => {
        console.error("Error loading matching vendors:", err);
        setLoadingVendors(false);
      });
  }, [materialId, verifiedOnly]);

  const [products, setProducts] = useState<any[]>([]);
  const [loadingProducts, setLoadingProducts] = useState<boolean>(false);
  const [selectedBrandId, setSelectedBrandId] = useState<string>("");
  const [selectedProductId, setSelectedProductId] = useState<string>("");
  const [selectedVariantId, setSelectedVariantId] = useState<string>("");
  const [selectedOrderableVariantId, setSelectedOrderableVariantId] = useState<string>("");

  useEffect(() => {
    setLoadingProducts(true);
    fetchApi<any>(`/catalogue/materials/${materialId}/products?include_unverified=true`)
      .then((data) => { setProducts(Array.isArray(data?.products) ? data.products : []); setLoadingProducts(false); })
      .catch(() => { setProducts([]); setLoadingProducts(false); });
  }, [materialId]);

  const brands = Array.from(new Map(products.map((p: any) => [p.brand?.id || "__unbranded__", { id: p.brand?.id || "", name: p.brand?.name || "Unbranded / Manufacturer not specified", verification_status: p.brand?.verification_status || "Needs Verification" }])).values());
  const filteredProducts = products.filter((p: any) => !selectedBrandId ? true : (p.brand?.id || "") === selectedBrandId);
  const selectedProduct = products.find((p: any) => p.id === selectedProductId) || null;
  const selectedVariant = selectedProduct?.variants?.find((v: any) => v.id === selectedVariantId) || null;
  const selectedOrderable = selectedProduct?.orderable_variants?.find((ov: any) => ov.id === selectedOrderableVariantId) || null;

  const addToRequisitionCart = () => {
    if (!material) return;
    try {
      const raw = localStorage.getItem("nb_requisition_cart");
      const parsed = raw ? JSON.parse(raw) : [];
      const cart = Array.isArray(parsed) ? parsed : [];
      const key = `${material.id}::${selectedOrderableVariantId || selectedProductId || "material"}`;
      if (!cart.find((item: any) => (item._cart_key || item.material_id) === key)) {
        cart.push({
          _cart_key: key,
          material_id: material.id,
          material_name: material.name,
          subcategory_name: material.subcategory?.name || material.subcategory_name || "General",
          unit: selectedOrderable?.unit || material.unit || "Unit",
          quantity: 1,
          brand_id: selectedProduct?.brand?.id || null,
          product_id: selectedProduct?.id || null,
          product_variant_id: selectedVariant?.id || null,
          orderable_variant_id: selectedOrderable?.id || null,
          selected_product_label: selectedProduct ? `${selectedProduct.brand?.name ? selectedProduct.brand.name + " - " : ""}${selectedProduct.name}` : null,
          selected_variant_label: selectedOrderable?.display_label || selectedVariant?.variant_name || null,
          verification_status: selectedOrderable?.verification_status || selectedProduct?.verification_status || null,
          spec_notes: [selectedProduct?.model_name, selectedVariant?.grade, selectedVariant?.size_label, selectedVariant?.finish].filter(Boolean).join(" | ") || "",
        });
      }
      localStorage.setItem("nb_requisition_cart", JSON.stringify(cart));
      setCartNotice(selectedOrderable ? "Added selected variant to requisition cart" : "Added material to requisition cart");
      setTimeout(() => setCartNotice(null), 2500);
    } catch {
      // ignore storage errors
    }
  };

  if (loading) {
    return (
      <div className="min-h-screen bg-white py-20 text-center font-black uppercase text-[#2C2624]">
        <div className="inline-block p-6 border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
          Loading Material Specifications...
        </div>
      </div>
    );
  }

  if (error || !material) {
    return (
      <div className="max-w-3xl mx-auto py-20 px-4 text-center">
        <div className="border-4 border-[#2C2624] p-8 bg-white shadow-[4px_4px_0px_#2C2624] space-y-4">
          <span className="bg-[#B94D24] text-white px-3 py-1 font-black uppercase text-xs border-2 border-[#2C2624]">
            404 NOT FOUND
          </span>
          <h2 className="text-2xl font-black uppercase text-[#2C2624]">Material Not Found</h2>
          <p className="text-xs font-bold text-[#2C2624] uppercase tracking-wide">
            {error || "The requested material ID does not exist in the catalogue."}
          </p>
          <div className="pt-4">
            <Link
              href="/catalogue"
              className="inline-block px-5 py-3 bg-[#B94D24] text-white font-black uppercase text-xs border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition"
            >
              ← Back to Materials Catalogue
            </Link>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white text-[#2C2624] py-10 px-4 sm:px-6 lg:px-8 font-sans selection:bg-[#B94D24] selection:text-white">
      <div className="max-w-5xl mx-auto space-y-8">
        
        {/* Navigation Breadcrumb */}
        <div className="flex justify-between items-center">
          <Link
            href="/catalogue"
            className="inline-flex items-center px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:bg-[#B94D24] transition"
          >
            ← Back to Catalogue
          </Link>
          <span className="font-mono text-xs font-black uppercase px-2 py-1 bg-white border-2 border-[#2C2624]">
            {material.category?.name || material.subcategory_name || "Materials"}
          </span>
        </div>

        {/* Material Specification Card (Neo-Brutalist) */}
        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-6">
          <div>
            <div className="inline-block bg-[#B94D24] text-white px-3 py-1 font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] mb-3">
              {material.category?.name || "General"} &bull; {material.subcategory?.name || "Standard"}
            </div>
            <h1 className="text-2xl sm:text-4xl font-black uppercase tracking-tight text-[#2C2624]">
              {material.name}
            </h1>
            <p className="text-sm font-bold text-[#2C2624]/80 mt-2 uppercase tracking-wide">
              {material.spec || "Standard Construction Grade Specification"}
              {material.grade_variant ? ` • Grade: ${material.grade_variant}` : ""}
            </p>
            {Array.isArray(material.aliases) && material.aliases.length > 0 && (
              <div className="mt-3 flex flex-wrap gap-1.5 items-center">
                <span className="text-[10px] font-black uppercase text-[#2C2624]/60 mr-1">Also searched as:</span>
                {material.aliases.map((al: string) => (
                  <span key={al} className="text-[10px] font-bold uppercase px-2 py-0.5 bg-[#FEF7EC] border border-[#2C2624]">
                    {al}
                  </span>
                ))}
              </div>
            )}
          </div>

          {/* Properties Grid */}
          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t-3 border-[#2C2624]">
            <div className="bg-white p-4 border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
              <span className="text-xs font-black uppercase tracking-wider block text-[#2C2624]/70">
                Standard Unit
              </span>
              <div className="text-xl font-black uppercase mt-1">{material.unit}</div>
            </div>
            <div className="bg-white p-4 border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
              <span className="text-xs font-black uppercase tracking-wider block text-[#2C2624]/70">
                Regional Availability
              </span>
              <div className="text-base font-black uppercase mt-1">Pan-India Network</div>
            </div>
            <div className="bg-white p-4 border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
              <span className="text-xs font-black uppercase tracking-wider block text-[#2C2624]/70">
                Procurement
              </span>
              <div className="text-base font-black uppercase mt-1">Digital RFQ Broadcast</div>
            </div>
          </div>

          {/* Call-to-Action Bar */}
          <div className="pt-4 border-t-3 border-[#2C2624] flex flex-col sm:flex-row justify-between items-center gap-4">
            <p className="text-xs font-black uppercase text-[#2C2624]/70">
              {cartNotice ? `✓ ${cartNotice}` : "Procuring for a project?"}
            </p>
            <div className="flex flex-wrap gap-3 w-full sm:w-auto">
              <div className="w-full space-y-3 border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
                <div className="text-[10px] font-black uppercase tracking-widest text-[#2C2624]">Product / Variant Selection (optional)</div>
                <div className="text-[11px] text-[#2C2624]">Select a verified orderable variant when available. Unbranded/material-only requests remain supported. Candidate records are shown as unverified and are not confirmed orderable products.</div>
                {loadingProducts ? <div className="text-xs font-bold">Loading products...</div> : null}
                {!loadingProducts && products.length === 0 ? <div className="text-xs font-bold">No mapped products/brands for this material yet. You can still add the material.</div> : null}
                {!loadingProducts && products.length > 0 ? (
                  <div className="grid gap-2">
                    <select value={selectedBrandId} onChange={(e)=>{setSelectedBrandId(e.target.value); setSelectedProductId(""); setSelectedVariantId(""); setSelectedOrderableVariantId("");}} className="w-full border-2 border-[#2C2624] p-2 text-xs font-bold bg-white">
                      <option value="">All brands / unbranded</option>
                      {brands.map((b:any)=> <option key={b.id || b.name} value={b.id}>{b.name} ({b.verification_status || "Needs Verification"})</option>)}
                    </select>
                    <select value={selectedProductId} onChange={(e)=>{setSelectedProductId(e.target.value); setSelectedVariantId(""); setSelectedOrderableVariantId("");}} className="w-full border-2 border-[#2C2624] p-2 text-xs font-bold bg-white">
                      <option value="">Select product/model (optional)</option>
                      {filteredProducts.map((pr:any)=> <option key={pr.id} value={pr.id}>{(pr.brand?.name ? pr.brand.name + " - " : "")}{pr.name} [{pr.verification_status || "Needs Verification"}]</option>)}
                    </select>
                    <select value={selectedVariantId} onChange={(e)=>{setSelectedVariantId(e.target.value); setSelectedOrderableVariantId("");}} className="w-full border-2 border-[#2C2624] p-2 text-xs font-bold bg-white" disabled={!selectedProduct}>
                      <option value="">Select variant/spec (optional)</option>
                      {(selectedProduct?.variants || []).map((v:any)=> <option key={v.id} value={v.id}>{v.variant_name || [v.grade,v.size_label,v.finish,v.thickness,v.color].filter(Boolean).join(" / ") || v.id} [{v.verification_status || "Needs Verification"}]</option>)}
                    </select>
                    <select value={selectedOrderableVariantId} onChange={(e)=>setSelectedOrderableVariantId(e.target.value)} className="w-full border-2 border-[#2C2624] p-2 text-xs font-bold bg-white" disabled={!selectedProduct}>
                      <option value="">Select orderable variant (optional)</option>
                      {(selectedProduct?.orderable_variants || []).filter((ov:any)=> !selectedVariantId || ov.variant_id===selectedVariantId).map((ov:any)=> <option key={ov.id} value={ov.id} disabled={!ov.is_orderable || String(ov.verification_status||'').toLowerCase()==='discontinued'}>{ov.display_label} [{ov.verification_status || "Needs Verification"}]{ov.is_orderable ? "" : " (not orderable)"}</option>)}
                    </select>
                    {selectedProduct ? <div className="text-[11px] text-[#2C2624] space-y-1"><div><span className="font-black">Status:</span> {selectedOrderable?.verification_status || selectedProduct.verification_status || "Needs Verification"}</div>{selectedProduct.official_url ? <div><a className="underline" href={selectedProduct.official_url} target="_blank" rel="noreferrer">Source / evidence link</a></div> : <div className="text-[#2C2624]/70">No official source link recorded.</div>}<div className="text-[#2C2624]/70">Specs: {[selectedProduct.model_name, selectedVariant?.grade, selectedVariant?.size_label, selectedVariant?.thickness, selectedVariant?.finish, selectedVariant?.color, selectedVariant?.pack_size].filter(Boolean).join(" | ") || "Not specified"}</div></div> : null}
                    <button type="button" onClick={()=>{setSelectedBrandId(""); setSelectedProductId(""); setSelectedVariantId(""); setSelectedOrderableVariantId("");}} className="text-[10px] font-black uppercase underline text-left">Clear selection</button>
                  </div>
                ) : null}
                <button
                  type="button"
                  onClick={addToRequisitionCart}
                  className="flex-1 sm:flex-initial px-5 py-3 bg-white text-[#2C2624] font-black uppercase tracking-wider text-xs border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:bg-[#FEF7EC] transition"
                >
                  + Add to Cart
                </button>
              </div>
              <button
                type="button"
                onClick={() =>
                  router.push(
                    `/post-requirement?material_id=${encodeURIComponent(material.id)}&material_name=${encodeURIComponent(material.name)}&unit=${encodeURIComponent(material.unit || "Unit")}`
                  )
                }
                className="flex-1 sm:flex-initial px-6 py-3 bg-[#B94D24] text-white font-black uppercase tracking-wider text-xs sm:text-sm border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:translate-x-1 hover:translate-y-1 hover:shadow-[2px_2px_0px_#2C2624] active:translate-x-1.5 active:translate-y-1.5 active:shadow-none transition"
              >
                Post Requirement for this Item
              </button>
            </div>
          </div>
        </div>

        {/* IN-PAGE RELATED VENDORS SECTION */}
        <div className="space-y-6">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-2 border-b-4 border-[#2C2624] pb-3">
            <div>
              <h2 className="text-xl sm:text-2xl font-black uppercase tracking-tight text-[#2C2624] flex flex-wrap items-center gap-2">
                <span>Related Vendors</span>
                {vendorsData && (
                  <span className="text-xs font-black px-2 py-0.5 bg-[#2C2624] text-white border-2 border-[#2C2624]">
                    {vendorsData.total_matched} Matched ({vendorsData.verified_count ?? 0} Verified)
                  </span>
                )}
              </h2>
              <p className="text-xs font-bold uppercase tracking-wider text-[#2C2624]/70 mt-1">
                Local directory suppliers matching this material mapping, subcategory, or catalogued specialties
              </p>
            </div>
            <label className="inline-flex items-center gap-2 text-xs font-black uppercase cursor-pointer">
              <input
                type="checkbox"
                checked={verifiedOnly}
                onChange={(e) => setVerifiedOnly(e.target.checked)}
                className="w-4 h-4 accent-[#2C2624]"
              />
              Verified Vendors Only
            </label>
          </div>

          {/* VERIFIED APPROVED SUPPLIER PRODUCT LISTINGS (SEPARATE FROM CANDIDATES) */}
          {vendorsData?.approved_listings && vendorsData.approved_listings.length > 0 && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-2">
                <h3 className="text-lg font-black uppercase text-[#2C2624]">
                  Verified Branded Product Listings ({vendorsData.approved_listings.length})
                </h3>
                <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#FFE1C3] border border-[#2C2624]">
                  Admin-Approved Listings
                </span>
              </div>
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {vendorsData.approved_listings.map((pl) => (
                  <div key={pl.id} className="border-4 border-[#2C2624] bg-[#FFE1C3]/40 shadow-[4px_4px_0px_#2C2624] p-5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="font-black text-base uppercase text-[#2C2624]">{pl.product_name}</div>
                        <div className="text-xs font-bold text-[#2C2624]">
                          {pl.vendor_name} ({pl.vendor_town})
                          {pl.brand ? ` • Brand: ${pl.brand}` : ""}
                        </div>
                      </div>
                      <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-white border border-[#2C2624]">
                        {pl.availability_status}
                      </span>
                    </div>
                    {pl.specification && (
                      <p className="text-xs font-bold text-[#2C2624]">{pl.specification}</p>
                    )}
                    <div className="flex flex-wrap gap-3 text-xs font-bold pt-1">
                      <span>Price: {pl.unit_price_inr ? `${pl.unit_price_inr} / ${pl.unit}` : "On RFQ"}</span>
                      {pl.gst_rate_bps !== null && (
                        <span>GST: {pl.gst_rate_bps / 100}% ({pl.gst_included ? "Incl." : "Excl."})</span>
                      )}
                      {pl.min_order_qty !== null && <span>MOQ: {pl.min_order_qty} {pl.unit}</span>}
                    </div>
                    {pl.delivery_locations?.length > 0 && (
                      <div className="text-[11px] font-bold text-[#2C2624]">
                        Delivers to: {pl.delivery_locations.join(", ")}
                      </div>
                    )}
                    <div className="text-[10px] font-bold text-[#2C2624] flex justify-between items-center pt-2 border-t border-[#2C2624]/20">
                      <span>Updated: {pl.updated_at ? String(pl.updated_at).split("T")[0] : "—"}</span>
                      <button
                        type="button"
                        onClick={() =>
                          router.push(
                            `/post-requirement?material_id=${encodeURIComponent(material.id)}&material_name=${encodeURIComponent(pl.product_name)}&unit=${encodeURIComponent(pl.unit || material.unit || "Unit")}&vendor_id=${encodeURIComponent(pl.vendor_id)}&vendor_name=${encodeURIComponent(pl.vendor_name)}`
                          )
                        }
                        className="px-3 py-1 bg-[#B94D24] text-white font-black uppercase border-2 border-[#2C2624]"
                      >
                        Request Quote
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {loadingVendors ? (
            <div className="p-8 border-4 border-[#2C2624] bg-white text-center font-black uppercase text-xs tracking-wider">
              Finding matching suppliers in database...
            </div>
          ) : !vendorsData || vendorsData.vendors.length === 0 ? (
            /* EMPTY STATE */
            <div className="border-4 border-[#2C2624] bg-white p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-4">
              <span className="inline-block bg-[#2C2624] text-white text-xs font-black uppercase px-3 py-1 border-2 border-[#2C2624]">
                NO MATCHING SUPPLIERS LISTED
              </span>
              <h3 className="text-lg font-black uppercase text-[#2C2624]">
                No local suppliers are currently listed for this specific subcategory
              </h3>
              <p className="text-xs font-bold uppercase text-[#2C2624]/70 max-w-xl mx-auto leading-relaxed">
                The catalogue contains 6,319 construction items. While 53 subcategories have direct supplier mappings, this item currently has no verified suppliers in the local directory.
              </p>
              <div className="pt-2">
                <button
                  type="button"
                  onClick={() => router.push(`/portal/builder`)}
                  className="px-5 py-2.5 bg-white text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-[#B94D24] transition"
                >
                  Create Custom RFQ in Builder Portal
                </button>
              </div>
            </div>
          ) : (
            /* MATCHED VENDORS LIST */
            <div className="grid grid-cols-1 md:grid-cols-2 gap-6">
              {vendorsData.vendors.map((vendor) => {
                // Formatting match type badge
                let matchLabel = "Subcategory Match";
                if (vendor.match_type === "material_match") matchLabel = "Direct Material Mapping";
                if (vendor.match_type === "alias_match") matchLabel = "Alias Cross-Reference";
                if (vendor.match_type === "keyword_candidate") matchLabel = "Keyword Candidate";

                return (
                  <div
                    key={vendor.vendor_id}
                    className="border-4 border-[#2C2624] bg-white shadow-[4px_4px_0px_#2C2624] p-6 flex flex-col justify-between space-y-4"
                  >
                    <div>
                      {/* Top Badges */}
                      <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#B94D24] text-white border-2 border-[#2C2624]">
                          {matchLabel}
                        </span>

                        {vendor.is_verified ? (
                          <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#2C2624] text-white border-2 border-[#2C2624]">
                            ✓ VERIFIED VENDOR
                          </span>
                        ) : (
                          <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-white text-[#2C2624] border-2 border-[#2C2624]">
                            UNVERIFIED DIRECTORY LISTING
                          </span>
                        )}
                      </div>

                      {/* Vendor Name & Location */}
                      <Link
                        href={`/vendors/${vendor.vendor_id}`}
                        className="text-lg font-black uppercase hover:text-[#B94D24] transition block"
                      >
                        {vendor.name}
                      </Link>
                      
                      <div className="mt-1 text-xs font-bold uppercase text-[#2C2624]/80 flex items-center gap-1.5">
                        <span>📍 {vendor.town}, {vendor.district}</span>
                        <span>&bull;</span>
                        <span>PIN {vendor.pincode}</span>
                      </div>

                      {/* Match Explanation */}
                      <div className="mt-3 p-2 bg-white border-2 border-[#2C2624] text-[11px] font-bold uppercase text-[#2C2624]/90">
                        <span className="font-black text-[#2C2624]">Match: </span>
                        {vendor.match_explanation}
                      </div>

                      {/* Products Summary */}
                      {vendor.products_summary && (
                        <div className="mt-3 text-xs font-bold text-[#2C2624]/70 uppercase">
                          <span className="text-[#2C2624] font-black">Specialties: </span>
                          {vendor.products_summary}
                        </div>
                      )}
                    </div>

                    {/* Card Actions */}
                    <div className="pt-4 border-t-3 border-[#2C2624] flex items-center justify-between gap-3">
                      <div className="text-xs font-black uppercase">
                        Price: <span className="underline">On RFQ</span>
                      </div>
                      <div className="flex gap-2">
                        <Link
                          href={`/vendors/${vendor.vendor_id}`}
                          className="px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                        >
                          View Profile
                        </Link>
                        <button
                          type="button"
                          onClick={() =>
                            router.push(
                              `/post-requirement?material_id=${encodeURIComponent(material.id)}&material_name=${encodeURIComponent(material.name)}&unit=${encodeURIComponent(material.unit || "Unit")}&vendor_id=${encodeURIComponent(vendor.vendor_id)}&vendor_name=${encodeURIComponent(vendor.name)}`
                            )
                          }
                          className="px-3 py-1.5 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
                        >
                          Request Quote
                        </button>
                      </div>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

      </div>
    </div>
  );
}
