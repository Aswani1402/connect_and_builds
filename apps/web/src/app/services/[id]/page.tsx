"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { fetchApi } from "@/lib/api";

interface ServiceProviderMatch {
  vendor_id: string;
  name: string;
  town: string;
  district: string;
  pincode: string;
  is_verified: boolean;
  products_summary: string | null;
  service_unit: string;
  service_area: string;
  mapping_status: string;
  match_type: string;
  match_explanation: string;
  phone_masked: string;
}

export default function ServiceDetailPage() {
  const params = useParams();
  const router = useRouter();
  const serviceId = params.id as string;

  const [service, setService] = useState<any>(null);
  const [vendorsData, setVendorsData] = useState<{
    total_matched: number;
    verified_count: number;
    candidate_count: number;
    vendors: ServiceProviderMatch[];
    approved_vendors?: ServiceProviderMatch[];
    candidate_vendors?: ServiceProviderMatch[];
  } | null>(null);
  const [verifiedOnly, setVerifiedOnly] = useState<boolean>(false);
  const [townFilter, setTownFilter] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [loadingVendors, setLoadingVendors] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchApi(`/services/${encodeURIComponent(serviceId)}`)
      .then((res) => {
        setService(res);
        setLoading(false);
      })
      .catch((err) => {
        setError(err?.message || "Service not found");
        setLoading(false);
      });
  }, [serviceId]);

  useEffect(() => {
    setLoadingVendors(true);
    const qs = new URLSearchParams();
    if (verifiedOnly) qs.append("verified_only", "true");
    if (townFilter.trim()) qs.append("town", townFilter.trim());
    const suffix = qs.toString() ? `?${qs.toString()}` : "";

    fetchApi<any>(`/services/${encodeURIComponent(serviceId)}/vendors${suffix}`)
      .then((res) => {
        setVendorsData(res);
        setLoadingVendors(false);
      })
      .catch(() => setLoadingVendors(false));
  }, [serviceId, verifiedOnly, townFilter]);

  if (loading) {
    return (
      <div className="min-h-screen bg-white py-20 text-center font-black uppercase text-xs">
        Loading Service Specification...
      </div>
    );
  }

  if (error || !service) {
    return (
      <div className="max-w-3xl mx-auto py-20 px-4 text-center">
        <div className="border-4 border-[#2C2624] p-8 bg-white shadow-[4px_4px_0px_#2C2624] space-y-4">
          <span className="bg-[#B94D24] text-white px-3 py-1 font-black uppercase text-xs border-2 border-[#2C2624]">
            404 NOT FOUND
          </span>
          <h2 className="text-2xl font-black uppercase text-[#2C2624]">Service Not Found</h2>
          <p className="text-xs font-bold text-[#2C2624] uppercase">{error || "Service does not exist."}</p>
          <Link
            href="/services"
            className="inline-block px-5 py-3 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]"
          >
            ← Back to Services Directory
          </Link>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-white text-[#2C2624] py-10 px-4 sm:px-6 lg:px-8 space-y-8">
      <div className="max-w-5xl mx-auto space-y-8">
        <div className="flex justify-between items-center">
          <Link
            href="/services"
            className="inline-flex items-center px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:bg-[#FFE1C3] transition"
          >
            ← Back to Services
          </Link>
          <span className="text-xs font-black uppercase px-2 py-1 bg-white border-2 border-[#2C2624]">
            {service.category?.name || "Services"}
          </span>
        </div>

        <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-6">
          <div>
            <div className="inline-block bg-[#FFE1C3] text-[#2C2624] px-3 py-1 font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] mb-3">
              {service.category?.name || "Services"} &bull; {String(service.provider_type || "service").replace("_", " ")}
            </div>
            <h1 className="text-2xl sm:text-4xl font-black uppercase tracking-tight text-[#2C2624]">
              {service.name}
            </h1>
            <p className="text-sm font-bold text-[#2C2624]/80 mt-2">{service.description}</p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 pt-4 border-t-3 border-[#2C2624]">
            <div className="p-4 border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
              <span className="text-xs font-black uppercase text-[#2C2624]/60 block">Standard Pricing Unit</span>
              <div className="text-xl font-black uppercase mt-1">{service.pricing_unit}</div>
            </div>
            <div className="p-4 border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
              <span className="text-xs font-black uppercase text-[#2C2624]/60 block">Coverage</span>
              <div className="text-base font-black uppercase mt-1">Pan-India Network</div>
            </div>
            <div className="p-4 border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
              <span className="text-xs font-black uppercase text-[#2C2624]/60 block">Direct Mapped Providers</span>
              <div className="text-xl font-black uppercase mt-1">{service.mapped_providers_count}</div>
            </div>
          </div>

          {service.rfq_details_prompt && (
            <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-bold">
              <span className="font-black uppercase">RFQ Scope Checklist: </span>
              {service.rfq_details_prompt}
            </div>
          )}

          <div className="pt-4 border-t-3 border-[#2C2624] flex flex-col sm:flex-row justify-between items-center gap-4">
            <p className="text-xs font-black uppercase text-[#2C2624]/70">
              Ready to collect rates from service providers?
            </p>
            <div className="flex flex-wrap gap-3 w-full sm:w-auto justify-end">
              <button
                type="button"
                onClick={() =>
                  router.push(
                    `/post-requirement?service_id=${encodeURIComponent(service.id)}&service_name=${encodeURIComponent(service.name)}&unit=${encodeURIComponent(service.pricing_unit || "Job")}&mode=all_eligible`
                  )
                }
                className="w-full sm:w-auto px-5 py-3 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition"
              >
                Broadcast to Eligible Verified Providers
              </button>
              <button
                type="button"
                onClick={() =>
                  router.push(
                    `/post-requirement?service_id=${encodeURIComponent(service.id)}&service_name=${encodeURIComponent(service.name)}&unit=${encodeURIComponent(service.pricing_unit || "Job")}`
                  )
                }
                className="w-full sm:w-auto px-6 py-3 bg-[#B94D24] text-white font-black uppercase text-xs sm:text-sm border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] hover:translate-x-1 hover:translate-y-1 hover:shadow-none transition"
              >
                Request Service RFQ
              </button>
            </div>
          </div>
        </div>

        {/* Service Providers Section */}
        <div className="space-y-4">
          <div className="flex flex-col sm:flex-row justify-between items-start sm:items-center gap-3 border-b-4 border-[#2C2624] pb-3">
            <div>
              <h2 className="text-xl sm:text-2xl font-black uppercase flex flex-wrap items-center gap-2">
                <span>Matched Service &amp; Rental Providers</span>
                {vendorsData && (
                  <span className="text-xs font-black px-2 py-0.5 bg-[#2C2624] text-white">
                    {vendorsData.total_matched} Listed ({vendorsData.verified_count} Verified)
                  </span>
                )}
              </h2>
            </div>
            <div className="flex flex-wrap items-center gap-3">
              <input
                type="text"
                placeholder="Filter town..."
                value={townFilter}
                onChange={(e) => setTownFilter(e.target.value)}
                className="px-3 py-1.5 border-2 border-[#2C2624] text-xs font-bold"
              />
              <label className="inline-flex items-center gap-2 text-xs font-black uppercase cursor-pointer">
                <input
                  type="checkbox"
                  checked={verifiedOnly}
                  onChange={(e) => setVerifiedOnly(e.target.checked)}
                  className="w-4 h-4 accent-[#2C2624]"
                />
                Verified Only
              </label>
            </div>
          </div>

          {loadingVendors ? (
            <div className="p-8 border-4 border-[#2C2624] text-center font-black uppercase text-xs">
              Matching local service providers...
            </div>
          ) : !vendorsData || vendorsData.vendors.length === 0 ? (
            <div className="border-4 border-[#2C2624] p-8 shadow-[4px_4px_0px_#2C2624] text-center space-y-4">
              <span className="inline-block bg-[#2C2624] text-white text-xs font-black uppercase px-3 py-1">
                NO DIRECT PROVIDERS LISTED YET
              </span>
              <p className="text-xs font-bold uppercase text-[#2C2624]/70 max-w-xl mx-auto">
                No verified or candidate providers currently match your filter for this service. Create a custom RFQ to invite local contacts or broadcast to the district.
              </p>
              <button
                type="button"
                onClick={() =>
                  router.push(
                    `/post-requirement?service_id=${encodeURIComponent(service.id)}&service_name=${encodeURIComponent(service.name)}&unit=${encodeURIComponent(service.pricing_unit || "Job")}`
                  )
                }
                className="px-5 py-2.5 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-3 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
              >
                Post Custom Service RFQ
              </button>
            </div>
          ) : (
            <div className="space-y-8">
              {(() => {
                const approvedList =
                  vendorsData.approved_vendors ||
                  vendorsData.vendors.filter((v) => v.is_verified && String(v.match_type).includes("verified"));
                const candidateList =
                  vendorsData.candidate_vendors ||
                  vendorsData.vendors.filter((v) => !(v.is_verified && String(v.match_type).includes("verified")));
                const renderCard = (v: ServiceProviderMatch) => (
                  <div
                    key={v.vendor_id}
                    className="border-4 border-[#2C2624] bg-white shadow-[4px_4px_0px_#2C2624] p-6 flex flex-col justify-between space-y-4"
                  >
                    <div>
                      <div className="flex flex-wrap justify-between gap-2 mb-3">
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#FFE1C3] border-2 border-[#2C2624]">
                          {v.match_type.replace("_", " ")}
                        </span>
                        {v.is_verified ? (
                          <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#2C2624] text-white">
                            ✓ VERIFIED PROVIDER
                          </span>
                        ) : (
                          <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-white border-2 border-[#2C2624]">
                            UNVERIFIED LISTING
                          </span>
                        )}
                      </div>

                      <Link
                        href={`/vendors/${v.vendor_id}`}
                        className="text-lg font-black uppercase hover:text-[#B94D24] transition block"
                      >
                        {v.name}
                      </Link>
                      <div className="mt-1 text-xs font-bold uppercase text-[#2C2624]/80">
                        📍 {v.service_area || `${v.town}, ${v.district}`} &bull; Rate Unit: {v.service_unit}
                      </div>
                      <div className="mt-2 p-2 border-2 border-[#2C2624] text-[11px] font-bold uppercase">
                        {v.match_explanation}
                      </div>
                      {v.products_summary && (
                        <p className="mt-2 text-xs font-bold text-[#2C2624]/70 uppercase">{v.products_summary}</p>
                      )}
                    </div>

                    <div className="pt-4 border-t-3 border-[#2C2624] flex justify-between items-center">
                      <span className="font-mono text-xs font-bold">{v.phone_masked}</span>
                      <div className="flex gap-2">
                        <Link
                          href={`/vendors/${v.vendor_id}`}
                          className="px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#2C2624] hover:text-white transition"
                        >
                          Profile
                        </Link>
                        <button
                          type="button"
                          onClick={() =>
                            router.push(
                              `/post-requirement?service_id=${encodeURIComponent(service.id)}&service_name=${encodeURIComponent(service.name)}&unit=${encodeURIComponent(service.pricing_unit || "Job")}&vendor_id=${encodeURIComponent(v.vendor_id)}&vendor_name=${encodeURIComponent(v.name)}`
                            )
                          }
                          className="px-3 py-1.5 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                        >
                          Request Quote
                        </button>
                      </div>
                    </div>
                  </div>
                );
                return (
                  <>
                    <div className="space-y-3">
                      <div className="flex items-center justify-between border-b-2 border-[#2C2624] pb-2">
                        <h3 className="text-sm sm:text-base font-black uppercase">
                          Approved Service Providers ({approvedList.length})
                        </h3>
                        <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#FFE1C3] border border-[#2C2624]">
                          Verified Catalogue Mappings
                        </span>
                      </div>
                      {approvedList.length === 0 ? (
                        <div className="p-4 border-2 border-[#2C2624] bg-[#FEF7EC]/30 text-xs font-bold">
                          No verified service mappings approved yet for this filter.
                        </div>
                      ) : (
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">{approvedList.map(renderCard)}</div>
                      )}
                    </div>

                    {candidateList.length > 0 && (
                      <div className="space-y-3">
                        <div className="flex items-center justify-between border-b-2 border-[#2C2624] pb-2">
                          <h3 className="text-sm sm:text-base font-black uppercase">
                            Candidate Service Directory Matches ({candidateList.length})
                          </h3>
                          <span className="text-[10px] font-black uppercase px-2 py-0.5 bg-[#FFE1C3] border border-[#2C2624]">
                            Directory Leads • Pending Verification
                          </span>
                        </div>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-6">{candidateList.map(renderCard)}</div>
                      </div>
                    )}
                  </>
                );
              })()}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
