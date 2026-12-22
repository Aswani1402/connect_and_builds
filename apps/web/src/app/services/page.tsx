"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

interface ServiceCategory {
  id: string;
  name: string;
  slug: string;
  description: string | null;
  sort_order: number;
  services_count: number;
  verified_providers_count: number;
  mapped_providers_count: number;
}

interface ServiceItem {
  id: string;
  service_code: string;
  service_category_id: string;
  category_name: string;
  name: string;
  slug: string;
  provider_type: string;
  description: string | null;
  pricing_unit: string;
  rfq_details_prompt: string | null;
  mapped_providers_count: number;
}

export default function ServicesPage() {
  const [categories, setCategories] = useState<ServiceCategory[]>([]);
  const [services, setServices] = useState<ServiceItem[]>([]);
  const [selectedCat, setSelectedCat] = useState<string>("");
  const [providerType, setProviderType] = useState<string>("");
  const [search, setSearch] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    fetchApi<ServiceCategory[]>("/services/categories")
      .then((res) => setCategories(Array.isArray(res) ? res : []))
      .catch((err) => setError(err?.message || "Failed to load service categories"));
  }, []);

  useEffect(() => {
    setLoading(true);
    const params = new URLSearchParams({ limit: "100" });
    if (selectedCat) params.append("category_id", selectedCat);
    if (providerType) params.append("provider_type", providerType);
    if (search.trim()) params.append("q", search.trim());

    fetchApi<{ items: ServiceItem[]; total: number }>(`/services?${params.toString()}`)
      .then((res) => {
        setServices(res.items || []);
        setLoading(false);
      })
      .catch((err) => {
        setError(err?.message || "Failed to load services");
        setLoading(false);
      });
  }, [selectedCat, providerType, search]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-10 selection:bg-[#FFE1C3] selection:text-[#2C2624]">
      <div className="bg-white border-4 border-[#2C2624] p-6 sm:p-10 shadow-[4px_4px_0px_#2C2624]">
        <div className="inline-block bg-[#FFE1C3] text-[#2C2624] px-3 py-1 text-xs font-black uppercase tracking-wider border-2 border-[#2C2624] mb-3 shadow-[2px_2px_0px_#2C2624]">
          LIVE SERVICE &amp; RENTAL TAXONOMY
        </div>
        <h1 className="text-3xl sm:text-5xl font-black uppercase tracking-tight text-[#2C2624] mb-3">
          Services, Contractors &amp; Equipment Rental
        </h1>
        <p className="text-sm sm:text-base font-bold text-[#2C2624] max-w-4xl leading-relaxed">
          Browse persisted engineering services, testing labs, scaffolding, transport fleets, and earthmoving equipment rentals across India — each linked directly to RFQ workflows and service providers.
        </p>

        {/* Search & Provider-Type Filter */}
        <div className="mt-8 space-y-4">
          <div className="flex flex-col sm:flex-row gap-3">
            <input
              type="text"
              placeholder="Search services or rentals (e.g. JCB Backhoe, Core Cutting, Soil Testing, Masonry)..."
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              className="flex-1 p-3.5 text-sm font-bold border-2 border-[#2C2624] focus:outline-none focus:ring-2 focus:ring-[#FFE1C3] shadow-[3px_3px_0px_#2C2624]"
            />
            <select
              value={providerType}
              onChange={(e) => setProviderType(e.target.value)}
              className="w-full sm:w-56 p-3.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-white shadow-[3px_3px_0px_#2C2624]"
            >
              <option value="">All Service Types</option>
              <option value="equipment_rental">Equipment Rentals</option>
              <option value="service_provider">Trade &amp; Contractors</option>
              <option value="testing_lab">Testing &amp; Inspection</option>
            </select>
            {search && (
              <button
                onClick={() => setSearch("")}
                className="px-4 py-3 bg-white text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
              >
                Clear
              </button>
            )}
          </div>

          <div className="flex flex-wrap gap-2 pt-2">
            <button
              onClick={() => setSelectedCat("")}
              className={`px-3 py-1.5 text-xs font-black uppercase tracking-wider border-2 border-[#2C2624] transition ${
                selectedCat === ""
                  ? "bg-[#2C2624] text-white shadow-[2px_2px_0px_#B94D24]"
                  : "bg-white text-[#2C2624] hover:bg-[#FEF7EC] shadow-[2px_2px_0px_#2C2624]"
              }`}
            >
              All Groups ({categories.reduce((acc, c) => acc + c.services_count, 0)})
            </button>
            {categories.map((c) => (
              <button
                key={c.id}
                onClick={() => setSelectedCat(c.id)}
                className={`px-3 py-1.5 text-xs font-black uppercase tracking-wider border-2 border-[#2C2624] transition ${
                  selectedCat === c.id
                    ? "bg-[#FFE1C3] text-[#2C2624] shadow-[2px_2px_0px_#2C2624]"
                    : "bg-white text-[#2C2624] hover:bg-[#FEF7EC] shadow-[2px_2px_0px_#2C2624]"
                }`}
              >
                {c.name} ({c.services_count})
              </button>
            ))}
          </div>
        </div>
      </div>

      {error && (
        <div className="p-4 border-3 border-[#2C2624] bg-[#B94D24] text-[#7D301A] font-bold text-xs uppercase">
          {error}
        </div>
      )}

      {/* Services Grid */}
      {loading ? (
        <div className="py-16 text-center font-black uppercase text-xs border-4 border-[#2C2624] bg-white shadow-[4px_4px_0px_#2C2624]">
          Loading persisted services &amp; rental offerings...
        </div>
      ) : services.length === 0 ? (
        <div className="p-10 border-4 border-[#2C2624] bg-white shadow-[4px_4px_0px_#2C2624] text-center space-y-3">
          <h2 className="text-lg font-black uppercase">No matching services found</h2>
          <p className="text-xs font-bold text-[#2C2624]">
            Try clearing your search or category filter, or post a custom service RFQ directly.
          </p>
          <Link
            href="/post-requirement"
            className="inline-block px-5 py-2.5 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
          >
            Post Custom Service RFQ →
          </Link>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {services.map((svc) => (
            <div
              key={svc.id}
              className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] flex flex-col justify-between space-y-4"
            >
              <div>
                <div className="flex items-center justify-between gap-2 mb-3">
                  <span className="text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] bg-white text-[#2C2624]">
                    {svc.mapped_providers_count} {svc.mapped_providers_count === 1 ? "provider" : "providers"}
                  </span>
                </div>

                <div className="text-[10px] font-black uppercase text-[#2C2624] mb-1">
                  {svc.category_name} &bull; {svc.provider_type.replace("_", " ")}
                </div>

                <Link
                  href={`/services/${svc.id}`}
                  className="text-lg font-black uppercase text-[#2C2624] hover:text-[#B94D24] transition block leading-snug"
                >
                  {svc.name}
                </Link>

                <p className="text-xs font-bold text-[#2C2624] mt-2 leading-relaxed">
                  {svc.description || "Commercial construction service & site execution package."}
                </p>

                <div className="mt-3 text-[11px] font-black uppercase text-[#2C2624]">
                  Billing Unit: <span className="px-1.5 py-0.5 bg-[#FEF7EC] border border-[#2C2624]">{svc.pricing_unit}</span>
                </div>
              </div>

              <div className="pt-4 border-t-2 border-[#2C2624] flex gap-2">
                <Link
                  href={`/services/${svc.id}`}
                  className="flex-1 py-2 text-center bg-white text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624] hover:bg-[#FEF7EC] transition"
                >
                  Providers ({svc.mapped_providers_count})
                </Link>
                <Link
                  href={`/post-requirement?service_id=${encodeURIComponent(svc.id)}&service_name=${encodeURIComponent(svc.name)}&unit=${encodeURIComponent(svc.pricing_unit || "Job")}`}
                  className="flex-1 py-2 text-center bg-[#2C2624] hover:bg-[#2C2624] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#B94D24] transition"
                >
                  Request RFQ →
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
