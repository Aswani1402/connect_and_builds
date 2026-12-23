"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]";

export default function BuilderFavouritesPage() {
  const [token, setToken] = useState("");
  const [items, setItems] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [q, setQ] = useState("");

  useEffect(() => {
    try { setToken(localStorage.getItem("nb_token") || ""); } catch { setToken(""); }
  }, []);

  const load = async (tok: string) => {
    setLoading(true); setError(null);
    try {
      const r: any = await fetchApi("/builder/favourites", { headers: { Authorization: `Bearer ${tok}` } });
      setItems(r?.items || []);
    } catch (e: any) { setError(e?.message || "Failed to load favourites."); }
    finally { setLoading(false); }
  };

  useEffect(() => { if (token) load(token); else setLoading(false); }, [token]);

  const remove = async (vendorId: string) => {
    if (!token) return;
    await fetchApi(`/vendors/${vendorId}/favourite`, { method: "DELETE", headers: { Authorization: `Bearer ${token}` } }).catch(() => {});
    await load(token);
  };

  const filtered = items.filter((v) => {
    const hay = `${v.vendor_name || ""} ${v.vendor_town || ""} ${(v.reported_material_names || []).join(" ")} ${v.notes || ""}`.toLowerCase();
    return !q.trim() || hay.includes(q.toLowerCase());
  });

  if (!token) {
    return <div className="max-w-4xl mx-auto px-4 py-10"><p className="text-sm font-bold">Please sign in as a builder.</p><Link href="/login?role=builder" className="text-[#B94D24] underline">Sign in</Link></div>;
  }

  return (
    <div className="max-w-6xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-6">
      <div className="flex items-end justify-between gap-4 border-b-4 border-[#2C2624] pb-4">
        <div>
          <h1 className="text-3xl font-black uppercase tracking-tight text-[#2C2624]">My Favourite Vendors</h1>
          <p className="mt-1 text-sm font-semibold text-[#2C2624]/70">Private to your builder account. Shared phone confirmations are shown as badges, but your notes are not public.</p>
        </div>
        <Link href="/vendors" className={`border-2 border-[#2C2624] bg-white px-4 py-2 text-xs font-black uppercase ${focusRing}`}>Browse Vendors</Link>
      </div>

      <input value={q} onChange={(e)=>setQ(e.target.value)} placeholder="Search saved vendors, materials, notes..." className={`w-full max-w-xl border-2 border-[#2C2624] bg-white px-3 py-2.5 text-sm ${focusRing}`} />

      {loading ? <div className="text-sm font-bold">Loading...</div> : error ? <div className="text-sm font-bold text-red-700">{error}</div> : filtered.length === 0 ? (
        <div className="border-2 border-[#2C2624] bg-white p-6 text-sm font-semibold">No favourite vendors yet.</div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-5">
          {filtered.map((v) => {
            const business = Boolean(v.business_verified ?? v.vendor_is_verified);
            const phoneConfirmed = Boolean(v.phone_confirmed_by_builder);
            const tone = business ? "bg-[#F2FAF2] border-[#2E7D32]" : phoneConfirmed ? "bg-[#FFF4E8] border-[#D97706]" : "bg-white border-[#2C2624]";
            return (
              <div key={v.vendor_id} className={`border-2 ${tone} p-5 shadow-[3px_3px_0px_#2C2624] space-y-3`}>
                <div className="flex items-start justify-between gap-3">
                  <div>
                    <Link href={`/vendors/${v.vendor_id}`} className="text-lg font-black text-[#2C2624] hover:text-[#B94D24] underline">{v.vendor_name}</Link>
                    <div className="mt-1 flex flex-wrap gap-1.5">
                      {business ? <span className="text-[10px] font-black px-2 py-0.5 border border-green-700 bg-green-100 text-green-800">🛡️ Business Verified ✓</span> : <span className="text-[10px] font-black px-2 py-0.5 border border-[#2C2624] bg-white">⚪ Unverified</span>}
                      {phoneConfirmed && <span className="text-[10px] font-black px-2 py-0.5 border border-orange-500 bg-orange-100 text-orange-800">📞 Phone Confirmed ✓</span>}
                    </div>
                  </div>
                  <button type="button" onClick={() => remove(v.vendor_id)} className={`text-xs font-black uppercase text-red-700 underline ${focusRing}`}>Remove</button>
                </div>
                <div className="text-sm text-[#2C2624]"><span className="font-bold">Phone:</span> {v.vendor_phone ? <a className="text-[#B94D24] underline font-mono" href={`tel:${String(v.vendor_phone).replace(/[^0-9+]/g,'')}`}>{v.vendor_phone}</a> : "Not provided"}</div>
                <div className="text-sm text-[#2C2624]"><span className="font-bold">Location:</span> {[v.vendor_town, v.vendor_pincode].filter(Boolean).join(" - ") || "Not provided"}</div>
                <div className="text-sm text-[#2C2624]"><span className="font-bold">Confirmed materials:</span> {(v.reported_material_names || []).join(", ") || "Not provided"}</div>
                <div className="text-sm text-[#2C2624] whitespace-pre-line"><span className="font-bold">Private notes:</span> {v.notes || "Not provided"}</div>
                <div className="flex gap-2 pt-1">
                  {v.vendor_phone && <a href={`tel:${String(v.vendor_phone).replace(/[^0-9+]/g,'')}`} className={`border-2 border-[#2C2624] bg-white px-3 py-2 text-[11px] font-black uppercase ${focusRing}`}>Call</a>}
                  <Link href={`/post-requirement?vendor_id=${encodeURIComponent(v.vendor_id)}&vendor_name=${encodeURIComponent(v.vendor_name || "")}`} className={`border-2 border-[#2C2624] bg-[#B94D24] px-3 py-2 text-[11px] font-black uppercase text-white ${focusRing}`}>Direct RFQ</Link>
                  <Link href={`/vendors/${v.vendor_id}?fav=1`} className={`border-2 border-[#2C2624] bg-[#FEF7EC] px-3 py-2 text-[11px] font-black uppercase ${focusRing}`}>Edit</Link>
                </div>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
