"use client";

import React, { useState, useEffect, useRef } from "react";
import { fetchApi } from "@/lib/api";
import { isVendorDisplayVerified, VendorVerificationTick } from "@/components/vendors/VendorVerificationTick";
import { VendorFavouriteHeart, vendorCardTone } from "@/components/vendors/VendorFavouriteHeart";
import { MapPin, Phone } from "lucide-react";
import PromotionBoard from "@/components/sponsorship/PromotionBoard";

interface Vendor {
  id: string;
  name: string;
  phone: string;
  address: string | null;
  town: string;
  pincode: string;
  products_summary: string | null;
  is_verified: boolean;
}

interface MaterialOption {
  id: string;
  name: string;
  unit?: string;
}

function mapLocationToTown(location: string | null): string {
  if (!location) return "";
  const value = location.toLowerCase();
  const known: Array<[string, string]> = [
    ["nagercoil", "Nagercoil"],
    ["thuckalay", "Thuckalay"],
    ["padmanabhapuram", "Thuckalay"],
    ["marthandam", "Marthandam"],
    ["kuzhithurai", "Marthandam"],
    ["colachel", "Colachel"],
    ["karungal", "Karungal"],
    ["kottaram", "Kottaram"],
    ["kanyakumari", "Kanyakumari"],
    ["suchindram", "Suchindram"],
    ["thingalnagar", "Thingalnagar"],
    ["asaripallam", "Asaripallam"],
    ["vadasery", "Vadasery"],
    ["kottar", "Kottar"],
  ];
  for (const [needle, town] of known) {
    if (value.includes(needle)) return town;
  }
  return "";
}

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]";

export default function VendorsDirectoryPage() {
  const [vendors, setVendors] = useState<Vendor[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const [pageCount, setPageCount] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [search, setSearch] = useState<string>("");
  const [town, setTown] = useState<string>("");
  const [verifiedOnly, setVerifiedOnly] = useState<boolean>(false);
  const [locationFallback, setLocationFallback] = useState<boolean>(false);
  const [materialFilter, setMaterialFilter] = useState<string>("");
  const [materialFilterName, setMaterialFilterName] = useState<string>("");
  const [serviceFilter, setServiceFilter] = useState<string>("");
  const [serviceFilterName, setServiceFilterName] = useState<string>("");
  const [claimVendorId, setClaimVendorId] = useState<string | null>(null);
  const [claimName, setClaimName] = useState<string>("");
  const [claimPhone, setClaimPhone] = useState<string>("");
  const [claimConsent, setClaimConsent] = useState<boolean>(false);
  const [claimSuccess, setClaimSuccess] = useState<boolean>(false);
  const [authToken, setAuthToken] = useState<string>("");
  const [isBuilder, setIsBuilder] = useState<boolean>(false);
  const [favByVendor, setFavByVendor] = useState<Record<string, any>>({});
  useEffect(() => {
    try {
      const tok = localStorage.getItem("nb_token") || "";
      const usr = localStorage.getItem("nb_user");
      const u = usr ? JSON.parse(usr) : null;
      setAuthToken(tok);
      setIsBuilder(Boolean(tok && u && (u.org_type === "builder" || u.role === "builder" || u.role === "buyer")));
    } catch { setAuthToken(""); setIsBuilder(false); }
  }, []);
  useEffect(() => {
    if (!authToken || !isBuilder) return;
    fetchApi<any>("/builder/favourites", { headers: { Authorization: `Bearer ${authToken}` } })
      .then((r) => { const map: Record<string, any> = {}; for (const it of (r?.items || [])) map[it.vendor_id] = it; setFavByVendor(map); })
      .catch(() => {});
  }, [authToken, isBuilder]);
  const saveQuickFavourite = async (v: any) => {
    if (!authToken) { alert("Please sign in as a builder to save favourites."); return; }
    window.location.href = `/vendors/${v.id}?fav=1`;
  };

  // Material / service quick-pick search boxes
  const [materialQuery, setMaterialQuery] = useState<string>("");
  const [materialOptions, setMaterialOptions] = useState<MaterialOption[]>([]);
  const [materialPickerOpen, setMaterialPickerOpen] = useState<boolean>(false);
  const materialRef = useRef<HTMLDivElement>(null);
  const [serviceQuery, setServiceQuery] = useState<string>("");
  const [serviceOptions, setServiceOptions] = useState<MaterialOption[]>([]);
  const [servicePickerOpen, setServicePickerOpen] = useState<boolean>(false);
  const serviceRef = useRef<HTMLDivElement>(null);

  const LIMIT = 50;

  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get("material_id")) {
        setMaterialFilter(sp.get("material_id") || "");
        setMaterialFilterName(sp.get("material_name") || sp.get("material_id") || "");
      }
      if (sp.get("service_id")) {
        setServiceFilter(sp.get("service_id") || "");
        setServiceFilterName(sp.get("service_name") || sp.get("service_id") || "");
      }
      if (sp.get("verified_only") === "true") setVerifiedOnly(true);
    } catch {
      // ignore
    }
    const applyStoredLocation = () => {
      try {
        const stored = localStorage.getItem("nb_location");
        const mapped = mapLocationToTown(stored);
        if (mapped) setTown(mapped);
      } catch {
        // ignore storage errors
      }
    };
    applyStoredLocation();
    window.addEventListener("nb-location-changed", applyStoredLocation);
    window.addEventListener("storage", applyStoredLocation);
    return () => {
      window.removeEventListener("nb-location-changed", applyStoredLocation);
      window.removeEventListener("storage", applyStoredLocation);
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    const params = new URLSearchParams({ limit: String(LIMIT), page: String(page) });
    if (search) params.append("q", search);
    if (town) params.append("town", town);
    if (verifiedOnly) params.append("verified_only", "true");
    if (materialFilter) params.append("material_id", materialFilter);
    if (serviceFilter) params.append("service_id", serviceFilter);
    const options = { signal: controller.signal };
    const timer = window.setTimeout(async () => {
      try {
        let res = await fetchApi<{ items: Vendor[]; total: number; pages?: number }>(`/vendors?${params.toString()}`, options);
        let fallback = false;
        if (res.total === 0 && town && !search && !materialFilter && !serviceFilter && !verifiedOnly) {
          const fallbackParams = new URLSearchParams({ limit: String(LIMIT), page: String(page) });
          res = await fetchApi<{ items: Vendor[]; total: number; pages?: number }>(`/vendors?${fallbackParams.toString()}`, options);
          fallback = true;
        }
        if (!active) return;
        setLocationFallback(fallback);
        setVendors(res.items);
        setTotal(res.total);
        setPageCount(Math.max(1, res.pages || Math.ceil(res.total / LIMIT)));
      } catch (err) {
        if (active) console.error("Error loading vendors:", err);
      } finally {
        if (active) setLoading(false);
      }
    }, search ? 250 : 0);
    return () => { active = false; window.clearTimeout(timer); controller.abort(); };
  }, [search, town, verifiedOnly, materialFilter, serviceFilter, page]);

  // Click-outside handlers for pickers
  useEffect(() => {
    const onClick = (e: MouseEvent) => {
      if (materialRef.current && !materialRef.current.contains(e.target as Node)) {
        setMaterialPickerOpen(false);
      }
      if (serviceRef.current && !serviceRef.current.contains(e.target as Node)) {
        setServicePickerOpen(false);
      }
    };
    document.addEventListener("mousedown", onClick);
    return () => document.removeEventListener("mousedown", onClick);
  }, []);

  // Debounced material search for the picker
  useEffect(() => {
    const q = materialQuery.trim();
    if (!q) {
      setMaterialOptions([]);
      return;
    }
    const t = setTimeout(() => {
      fetchApi<{ items: MaterialOption[] }>(`/catalogue/materials?q=${encodeURIComponent(q)}&limit=8`)
        .then((res) => setMaterialOptions(res.items || []))
        .catch(() => setMaterialOptions([]));
    }, 350);
    return () => clearTimeout(t);
  }, [materialQuery]);

  useEffect(() => {
    const q = serviceQuery.trim();
    if (!q) {
      setServiceOptions([]);
      return;
    }
    const t = setTimeout(() => {
      fetchApi<{ items: MaterialOption[] }>(`/services?q=${encodeURIComponent(q)}&limit=8`)
        .then((res) => setServiceOptions(res.items || []))
        .catch(() => setServiceOptions([]));
    }, 350);
    return () => clearTimeout(t);
  }, [serviceQuery]);

  const selectMaterial = (m: MaterialOption) => {
    setMaterialFilter(m.id);
    setMaterialFilterName(m.name);
    setMaterialQuery("");
    setMaterialPickerOpen(false);
    setPage(1);
  };

  const clearMaterial = () => {
    setMaterialFilter("");
    setMaterialFilterName("");
    setMaterialQuery("");
    setPage(1);
  };

  const selectService = (s: MaterialOption) => {
    setServiceFilter(s.id);
    setServiceFilterName(s.name);
    setServiceQuery("");
    setServicePickerOpen(false);
    setPage(1);
  };

  const clearService = () => {
    setServiceFilter("");
    setServiceFilterName("");
    setServiceQuery("");
    setPage(1);
  };

  const resetPage = () => setPage(1);

  const handleSearchChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setSearch(e.target.value);
    setPage(1);
  };

  const handleTownChange = (e: React.ChangeEvent<HTMLSelectElement>) => {
    setTown(e.target.value);
    setPage(1);
  };

  const handleVerifiedChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    setVerifiedOnly(e.target.checked);
    setPage(1);
  };

  const handleClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!claimVendorId) return;

    try {
      await fetchApi(`/vendors/${claimVendorId}/claim`, {
        method: "POST",
        body: JSON.stringify({
          contact_person: claimName,
          phone: claimPhone,
          whatsapp_opt_in: claimConsent,
        }),
      });
      setClaimSuccess(true);
      setTimeout(() => {
        setClaimVendorId(null);
        setClaimSuccess(false);
      }, 2000);
    } catch (err: any) {
      alert(`Claim failed: ${err.message}`);
    }
  };

  const towns = [
    "Nagercoil",
    "Thuckalay",
    "Marthandam",
    "Colachel",
    "Kottaram",
    "Karungal",
    "Suchindram",
    "Kanyakumari",
    "Thingalnagar",
    "Asaripallam",
    "Vadasery",
    "Kottar",
  ];

  const controlClass = `w-full border-2 border-[#2C2624] bg-white px-3 py-2.5 text-sm text-[#2C2624] placeholder:text-[#2C2624]/45 shadow-[3px_3px_0px_#2C2624] transition focus:border-[#B94D24] focus:shadow-[3px_3px_0px_#B94D24] ${focusRing}`;

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      {/* Page header */}
      <div className="flex flex-col justify-between gap-3 border-b-4 border-[#2C2624] pb-4 sm:flex-row sm:items-end">
        <div>
          <div className="inline-flex items-center gap-2 border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-1.5 text-[10px] font-black uppercase tracking-wider text-[#2C2624]">
            <span aria-hidden="true">📍</span>
            <span>India</span>
          </div>
          <h1 className="mt-2 text-3xl font-black uppercase tracking-tight text-[#2C2624] sm:text-4xl">
            Vendor Directory
          </h1>
          <p className="mt-1 text-xs font-bold text-[#2C2624]/70 sm:text-sm">
            {total > 0 ? `${total.toLocaleString("en-IN")} listed local` : "Local"} building material
            suppliers, ready-mix yards, quarry operators, and fabricators.
          </p>
        </div>
        <div className="space-y-2 sm:text-right text-xs font-black uppercase tracking-wide text-[#B94D24]">
          <a href="/vendors/featured" className="inline-block border-2 border-[#286A8F] bg-[#E1F5FD] px-3 py-2 text-[#164D69] shadow-[2px_2px_0px_#2C2624]">◆ Premium & Category Top 10 →</a>
          <p>{loading ? "Loading…" : `${vendors.length} shown`}</p>
        </div>
      </div>

      {/* Search & filters */}
      <div className="space-y-3 border-2 border-[#2C2624] bg-white p-4 shadow-[4px_4px_0px_#2C2624] sm:p-5">
        {locationFallback && (
          <div className="border-2 border-[#B94D24] bg-[#FEF7EC] p-3 text-xs font-bold text-[#2C2624]">
            No public vendors are listed in {town}. Showing vendors from nearby towns instead.
          </div>
        )}
        <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
          <input
            type="text"
            placeholder="Search by vendor name or product (e.g. Hollow bricks, M-sand, Ready mix)..."
            value={search}
            onChange={handleSearchChange}
            aria-label="Search vendors by name or product"
            className={controlClass}
          />
          <select
            value={town}
            onChange={handleTownChange}
            aria-label="Filter by town"
            className={controlClass}
          >
            <option value="">All Localities</option>
            {towns.map((t) => (
              <option key={t} value={t}>
                {t}
              </option>
            ))}
          </select>
        </div>

        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {/* Material search picker */}
          <div ref={materialRef} className="relative">
            {materialFilterName ? (
              <div className="flex items-center gap-2 border-2 border-[#B94D24] bg-[#FEF7EC] px-3 py-2.5 text-sm shadow-[3px_3px_0px_#B94D24]">
                <span className="flex-1 truncate font-black text-[#2C2624]">
                  <span className="text-[10px] font-black uppercase text-[#B94D24]">Material · </span>
                  {materialFilterName}
                </span>
                <button
                  type="button"
                  onClick={clearMaterial}
                  className={`border-2 border-[#2C2624] bg-white px-2 py-0.5 text-[10px] font-black uppercase hover:bg-[#FFE1C3] ${focusRing}`}
                >
                  Clear
                </button>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  placeholder="Filter by material — search & pick (e.g. TMT 12mm)"
                  value={materialQuery}
                  onChange={(e) => {
                    setMaterialQuery(e.target.value);
                    setMaterialPickerOpen(true);
                  }}
                  onFocus={() => setMaterialPickerOpen(true)}
                  aria-label="Search materials to filter vendors"
                  className={controlClass}
                />
                {materialPickerOpen && materialOptions.length > 0 && (
                  <ul className="absolute z-30 mt-1 w-full border-2 border-[#2C2624] bg-white shadow-[3px_3px_0px_#2C2624]">
                    {materialOptions.map((m) => (
                      <li key={m.id}>
                        <button
                          type="button"
                          onClick={() => selectMaterial(m)}
                          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold text-[#2C2624] hover:bg-[#FFE1C3]"
                        >
                          <span className="truncate">{m.name}</span>
                          {m.unit && (
                            <span className="shrink-0 border border-[#2C2624] bg-[#FEF7EC] px-1.5 py-0.5 text-[10px] font-black">
                              {m.unit}
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>

          {/* Service search picker */}
          <div ref={serviceRef} className="relative">
            {serviceFilterName ? (
              <div className="flex items-center gap-2 border-2 border-[#2C2624] bg-[#2C2624] px-3 py-2.5 text-sm text-white shadow-[3px_3px_0px_#B94D24]">
                <span className="flex-1 truncate font-black">
                  <span className="text-[10px] font-black uppercase text-[#FFE1C3]">Service · </span>
                  {serviceFilterName}
                </span>
                <button
                  type="button"
                  onClick={clearService}
                  className={`border-2 border-white bg-white px-2 py-0.5 text-[10px] font-black uppercase text-[#2C2624] hover:bg-[#FFE1C3] ${focusRing}`}
                >
                  Clear
                </button>
              </div>
            ) : (
              <>
                <input
                  type="text"
                  placeholder="Filter by service or rental — search & pick"
                  value={serviceQuery}
                  onChange={(e) => {
                    setServiceQuery(e.target.value);
                    setServicePickerOpen(true);
                  }}
                  onFocus={() => setServicePickerOpen(true)}
                  aria-label="Search services to filter vendors"
                  className={controlClass}
                />
                {servicePickerOpen && serviceOptions.length > 0 && (
                  <ul className="absolute z-30 mt-1 w-full border-2 border-[#2C2624] bg-white shadow-[3px_3px_0px_#2C2624]">
                    {serviceOptions.map((s) => (
                      <li key={s.id}>
                        <button
                          type="button"
                          onClick={() => selectService(s)}
                          className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left text-xs font-semibold text-[#2C2624] hover:bg-[#FFE1C3]"
                        >
                          <span className="truncate">{s.name}</span>
                          {s.unit && (
                            <span className="shrink-0 border border-[#2C2624] bg-[#FEF7EC] px-1.5 py-0.5 text-[10px] font-black">
                              {s.unit}
                            </span>
                          )}
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </>
            )}
          </div>
        </div>

        <label className="inline-flex items-center gap-2 border-2 border-[#2C2624] bg-[#FEF7EC] px-3 py-2 text-xs font-black uppercase tracking-wide text-[#2C2624] cursor-pointer">
          <input
            type="checkbox"
            checked={verifiedOnly}
            onChange={handleVerifiedChange}
            className="h-4 w-4 border-2 border-[#2C2624] accent-[#B94D24]"
          />
          Verified Suppliers Only
        </label>
      </div>

      {/* Separate paid placements; organic list, trust and favourite cards stay unchanged. */}
      {!search && !verifiedOnly && Boolean(materialFilter) !== Boolean(serviceFilter) && (
        <PromotionBoard materialId={materialFilter} serviceId={serviceFilter} town={town} />
      )}
      {/* Vendors grid */}
      {loading ? (
        <div className="border-4 border-[#2C2624] bg-white py-16 text-center text-sm font-black uppercase tracking-wide text-[#2C2624] shadow-[4px_4px_0px_#2C2624]">
          Loading vendor directory…
        </div>
      ) : vendors.length === 0 ? (
        <div className="border-4 border-[#2C2624] bg-white py-16 text-center shadow-[4px_4px_0px_#2C2624]">
          <p className="text-sm font-black uppercase tracking-wide text-[#2C2624]">
            No vendors match these filters.
          </p>
          <p className="mt-1 text-xs font-semibold text-[#2C2624]/70">
            Try clearing the material, service, or locality filter.
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 md:grid-cols-2 lg:grid-cols-3">
          {vendors.map((v: any) => {
            const verified = isVendorDisplayVerified(v);
            const fav = favByVendor[v.id];
            const saved = Boolean(fav?.is_favourite);
            const tone = vendorCardTone(verified, saved);
            return (
            <div key={v.id} role="link" tabIndex={0}
              onClick={() => { window.location.href = `/vendors/${v.id}`; }}
              onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); window.location.href = `/vendors/${v.id}`; } }}
              className={`flex cursor-pointer flex-col justify-between space-y-4 border-2 ${tone} p-5 shadow-[3px_3px_0px_#2C2624] transition hover:-translate-y-0.5 hover:shadow-[5px_5px_0px_#2C2624]`}>
              <div className="space-y-3">
                <div className="flex justify-between items-start gap-2">
                  <div>
                    <div className="flex items-center gap-2 text-lg font-black text-[#2C2624] hover:text-[#B94D24]"><span>{v.name}</span><VendorVerificationTick verified={verified} /></div>
                  </div>
                  {isBuilder && (
                    <button type="button" aria-label={saved ? "Edit saved favourite" : "Add to favourites"} aria-pressed={saved} onKeyDown={(e) => e.stopPropagation()} onClick={(e) => { e.stopPropagation(); saveQuickFavourite(v); }} className={`shrink-0 border-2 border-[#2C2624] bg-white px-2 py-1 text-lg leading-none shadow-[2px_2px_0px_#2C2624] ${focusRing}`}><VendorFavouriteHeart saved={saved} /></button>
                  )}
                </div>
                <div className="text-sm font-bold text-[#2C2624] flex items-center gap-2 flex-wrap">
                  <span className="inline-flex items-center gap-1 border border-[#2C2624] bg-[#FEF7EC] px-2 py-1"><MapPin aria-hidden="true" className="h-4 w-4 text-[#B94D24]" />{v.town || "Not provided"}</span>
                  <span className="font-mono">PIN {v.pincode || "N/A"}</span>
                </div>
                <p className="text-sm font-medium text-[#2C2624]/80 line-clamp-3">{v.products_summary || v.description || "Building materials supplier"}</p>
                <div className="text-sm font-mono text-[#2C2624]/70 border-t-2 border-[#2C2624]/20 pt-2">
                  {v.phone ? (<a href={`tel:${String(v.phone).replace(/[^0-9+]/g, "")}`} onClick={(e)=>e.stopPropagation()} className={`font-black text-[#B94D24] hover:text-[#2C2624] hover:underline ${focusRing}`}><Phone aria-hidden="true" className="inline h-4 w-4 mr-1" /> {v.phone}</a>) : ("Phone not provided")}
                </div>
              </div>
              <div className="pt-2 border-t-2 border-[#2C2624]/20 flex flex-wrap justify-between items-center gap-2">
                <button onClick={(e) => { e.stopPropagation(); setClaimVendorId(v.id); }} className={`text-[11px] font-black uppercase tracking-wide text-[#B94D24] hover:text-[#2C2624] hover:underline ${focusRing}`}>Claim Profile &rarr;</button>
                <div className="flex gap-2">
                  {v.phone && <a href={`tel:${String(v.phone).replace(/[^0-9+]/g, "")}`} onClick={(e)=>e.stopPropagation()} className={`inline-flex items-center border-2 border-[#2C2624] bg-white px-3 py-2 text-[11px] font-black uppercase text-[#2C2624] ${focusRing}`}>Call</a>}
                  <a href={`/post-requirement?vendor_id=${encodeURIComponent(v.id)}&vendor_name=${encodeURIComponent(v.name)}`} onClick={(e)=>e.stopPropagation()} className={`inline-flex items-center border-2 border-[#2C2624] bg-[#B94D24] px-3 py-2 text-[11px] font-black uppercase tracking-wide text-white shadow-[3px_3px_0px_#2C2624] transition hover:bg-[#7D301A] ${focusRing}`}>Direct RFQ</a>
                </div>
              </div>
            </div>
          ); })}
        </div>
      )}

      {/* Pagination */}
      {pageCount > 1 && !loading && (
        <div className="flex items-center justify-between gap-3 border-t-4 border-[#2C2624] pt-4">
          <button
            type="button"
            disabled={page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className={`inline-flex items-center border-2 border-[#2C2624] bg-white px-4 py-2 text-xs font-black uppercase text-[#2C2624] shadow-[3px_3px_0px_#2C2624] transition hover:bg-[#FFE1C3] disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none ${focusRing}`}
          >
            ← Prev
          </button>
          <span className="text-xs font-black uppercase tracking-wide text-[#2C2624]">
            Page {page} of {pageCount}
          </span>
          <button
            type="button"
            disabled={page >= pageCount}
            onClick={() => setPage((p) => Math.min(pageCount, p + 1))}
            className={`inline-flex items-center border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 text-xs font-black uppercase text-white shadow-[3px_3px_0px_#2C2624] transition hover:bg-[#7D301A] disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none ${focusRing}`}
          >
            Next →
          </button>
        </div>
      )}

      {/* Claim Modal */}
      {claimVendorId && (
        <div className="fixed inset-0 bg-[#2C2624]/70 flex items-center justify-center p-4 z-50">
          <div className="bg-[#FEF7EC] border-4 border-[#2C2624] shadow-[4px_4px_0px_#B94D24] max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-black uppercase tracking-tight text-[#2C2624]">
              Claim Vendor Profile
            </h3>
            <p className="text-xs font-semibold text-[#2C2624]/70">
              Provide authorized contact details. In accordance with DPDP Act 2023, automated RFQs
              will only be sent upon confirmation.
            </p>

            {claimSuccess ? (
              <div className="p-4 bg-[#FFE1C3] border-2 border-[#2C2624] text-[#2C2624] text-xs font-black uppercase text-center">
                ✓ Claim submitted! Admin review in progress.
              </div>
            ) : (
              <form onSubmit={handleClaim} className="space-y-4">
                <div>
                  <label className="text-xs font-black uppercase tracking-wide text-[#2C2624]">
                    Contact Person Name
                  </label>
                  <input
                    required
                    type="text"
                    value={claimName}
                    onChange={(e) => setClaimName(e.target.value)}
                    className={`mt-1 w-full border-2 border-[#2C2624] bg-white px-3 py-2 text-sm text-[#2C2624] shadow-[3px_3px_0px_#2C2624] ${focusRing}`}
                  />
                </div>
                <div>
                  <label className="text-xs font-black uppercase tracking-wide text-[#2C2624]">
                    Verified WhatsApp Phone Number
                  </label>
                  <input
                    required
                    type="tel"
                    value={claimPhone}
                    onChange={(e) => setClaimPhone(e.target.value)}
                    className={`mt-1 w-full border-2 border-[#2C2624] bg-white px-3 py-2 text-sm text-[#2C2624] shadow-[3px_3px_0px_#2C2624] ${focusRing}`}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="consent"
                    checked={claimConsent}
                    onChange={(e) => setClaimConsent(e.target.checked)}
                    className="h-4 w-4 border-2 border-[#2C2624] accent-[#B94D24]"
                  />
                  <label htmlFor="consent" className="text-xs font-semibold text-[#2C2624]/75">
                    I consent to receiving digital RFQ notifications on WhatsApp.
                  </label>
                </div>
                <div className="flex justify-end gap-3 pt-2">
                  <button
                    type="button"
                    onClick={() => setClaimVendorId(null)}
                    className={`border-2 border-[#2C2624] bg-white px-4 py-2 text-xs font-black uppercase text-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:bg-[#FFE1C3] ${focusRing}`}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className={`border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 text-xs font-black uppercase text-white shadow-[3px_3px_0px_#2C2624] hover:bg-[#7D301A] ${focusRing}`}
                  >
                    Submit Claim
                  </button>
                </div>
              </form>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
