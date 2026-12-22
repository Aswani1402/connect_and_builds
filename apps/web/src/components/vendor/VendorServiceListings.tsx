"use client";

import React, { useEffect, useState } from "react";
import { fetchApi } from "@/lib/api";

interface VendorServiceListingsProps {
  token: string;
}

export default function VendorServiceListings({ token }: VendorServiceListingsProps) {
  const [listings, setListings] = useState<any[]>([]);
  const [catalogue, setCatalogue] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [serviceId, setServiceId] = useState("");
  const [serviceArea, setServiceArea] = useState("");
  const [serviceUnit, setServiceUnit] = useState("");
  const [notes, setNotes] = useState("");
  const [query, setQuery] = useState("");

  const authHeaders = { Authorization: `Bearer ${token}` };

  const load = async () => {
    setLoading(true);
    setError(null);
    try {
      const [mine, available] = await Promise.all([
        fetchApi<any>("/vendors/me/services", { headers: authHeaders }).catch(() => []),
        fetchApi<any>("/services").catch(() => ({ services: [] })),
      ]);
      setListings(Array.isArray(mine) ? mine : []);
      const list = Array.isArray(available) ? available : available?.items || available?.services || [];
      setCatalogue(list);
    } catch (e: any) {
      setError(e?.message || "Could not load service listings.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (token) load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [token]);

  const addListing = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!serviceId) {
      setError("Select a service from the catalogue first.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await fetchApi("/vendors/me/services", {
        method: "POST",
        headers: authHeaders,
        body: JSON.stringify({
          service_id: serviceId,
          service_area: serviceArea || undefined,
          service_unit: serviceUnit || undefined,
          notes: notes || undefined,
        }),
      });
      setNotice("Service submitted for admin review. It will go live once verified.");
      setServiceId("");
      setNotes("");
      setServiceUnit("");
      await load();
    } catch (e: any) {
      setError(e?.message || "Could not add service listing.");
    } finally {
      setSaving(false);
    }
  };

  const setActive = async (id: string, active: boolean) => {
    setSaving(true);
    setError(null);
    try {
      await fetchApi(`/vendors/me/services/${encodeURIComponent(id)}/${active ? "activate" : "deactivate"}`, {
        method: "POST",
        headers: authHeaders,
      });
      await load();
    } catch (e: any) {
      setError(e?.message || "Could not update service listing.");
    } finally {
      setSaving(false);
    }
  };

  const filtered = catalogue.filter((s) => {
    if (!query.trim()) return true;
    const q = query.trim().toLowerCase();
    return (
      String(s.name || "").toLowerCase().includes(q) ||
      String(s.service_code || "").toLowerCase().includes(q) ||
      String(s.service_category_name || s.category_name || "").toLowerCase().includes(q)
    );
  });

  return (
    <div className="space-y-6 text-[#2C2624]">
      <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-3">
          <div>
            <h2 className="text-lg font-black uppercase tracking-tight">Service Listings</h2>
            <p className="text-xs font-bold text-[#2C2624]">
              Declare the services you provide. New declarations are reviewed by the platform admin before going live.
            </p>
          </div>
          <span className="text-xs font-black bg-[#B94D24] text-white px-2 py-1 border-2 border-[#2C2624]">
            {listings.length} listed
          </span>
        </div>

        {error && <div className="border-2 border-[#2C2624] bg-[#FFE1C3] p-2 text-xs font-black">{error}</div>}
        {notice && <div className="border-2 border-[#2C2624] bg-[#FFE1C3] p-2 text-xs font-black">{notice}</div>}

        <form onSubmit={addListing} className="grid grid-cols-1 sm:grid-cols-2 gap-3">
          <div className="sm:col-span-2 space-y-1">
            <label className="text-[11px] font-black uppercase">Search Service Catalogue</label>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="e.g. electrical, plumbing, crane"
              className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
            />
          </div>
          <div className="sm:col-span-2 space-y-1">
            <label className="text-[11px] font-black uppercase">Service *</label>
            <select
              value={serviceId}
              onChange={(e) => {
                setServiceId(e.target.value);
                const chosen = catalogue.find((s) => s.id === e.target.value);
                setServiceUnit(chosen?.pricing_unit || "");
              }}
              className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
              required
            >
              <option value="">Select a service…</option>
              {filtered.map((s) => (
                <option key={s.id} value={s.id}>
{s.name}
                  {s.service_category_name || s.category_name ? ` (${s.service_category_name || s.category_name})` : ""}
                </option>
              ))}
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-black uppercase">Service Area</label>
            <input
              value={serviceArea}
              onChange={(e) => setServiceArea(e.target.value)}
              className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
            />
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-black uppercase">Pricing Unit</label>
            <input
              value={serviceUnit}
              onChange={(e) => setServiceUnit(e.target.value)}
              placeholder="Job / Day / Sq.Ft"
              className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
            />
          </div>
          <div className="sm:col-span-2 space-y-1">
            <label className="text-[11px] font-black uppercase">Notes</label>
            <input
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Coverage, capacity, certifications"
              className="w-full p-2 border-2 border-[#2C2624] text-xs font-bold bg-white"
            />
          </div>
          <div className="sm:col-span-2">
            <button
              type="submit"
              disabled={saving || !serviceId}
              className="px-4 py-2 bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] disabled:opacity-50"
            >
              {saving ? "Saving…" : "+ Add Service Listing"}
            </button>
          </div>
        </form>
      </div>

      <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624]">
        <h3 className="text-sm font-black uppercase border-b-2 border-[#2C2624] pb-2 mb-3">My Service Offerings</h3>
        {loading ? (
          <p className="text-xs font-bold text-[#2C2624]">Loading service listings…</p>
        ) : listings.length === 0 ? (
          <p className="text-xs font-bold text-[#2C2624]">No service listings yet. Add one above.</p>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-xs border-2 border-[#2C2624]">
              <thead className="bg-[#2C2624] text-white uppercase text-[10px]">
                <tr>
                  <th className="p-2 text-left">Service</th>
                  <th className="p-2 text-left">Area</th>
                  <th className="p-2 text-left">Unit</th>
                  <th className="p-2 text-left">Status</th>
                  <th className="p-2 text-right">Action</th>
                </tr>
              </thead>
              <tbody>
                {listings.map((l) => (
                  <tr key={l.id} className="border-t border-[#2C2624] font-bold">
                    <td className="p-2">
{l.service_name || "Service"}
                    </td>
                    <td className="p-2">{l.service_area || "—"}</td>
                    <td className="p-2">{l.pricing_unit || "—"}</td>
                    <td className="p-2 uppercase">
                      {l.mapping_status}
                      {l.is_active ? "" : " · inactive"}
                    </td>
                    <td className="p-2 text-right">
                      <button
                        type="button"
                        disabled={saving}
                        onClick={() => setActive(l.id, !l.is_active)}
                        className="px-2 py-1 border-2 border-[#2C2624] bg-white hover:bg-[#FEF7EC] text-[10px] font-black uppercase"
                      >
                        {l.is_active ? "Deactivate" : "Activate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
