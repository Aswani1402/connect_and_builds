"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { useParams } from "next/navigation";
import { fetchApi } from "@/lib/api";
import { isVendorDisplayVerified, VendorVerificationTick } from "@/components/vendors/VendorVerificationTick";
import { VendorFavouriteHeart, vendorCardTone } from "@/components/vendors/VendorFavouriteHeart";

const focusRing = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]";

function telHref(phone: unknown): string {
  const raw = String(phone ?? "").trim();
  const digits = raw.replace(/[^0-9+]/g, "");
  return digits ? `tel:${digits}` : "";
}
export default function VendorDetailPage() {
  const params = useParams();
  const vendorId = params.id as string;
  const [vendor, setVendor] = useState<any>(null);
  const [loading, setLoading] = useState(true);
  const [authToken, setAuthToken] = useState("");
  const [isBuilder, setIsBuilder] = useState(false);
  const [fav, setFav] = useState<any>(null);
  const [modalOpen, setModalOpen] = useState(false);
  const [contacted, setContacted] = useState<"yes" | "no" | "">("");
  const [materials, setMaterials] = useState<any[]>([]);
  const [materialQuery, setMaterialQuery] = useState("");
  const [materialOptions, setMaterialOptions] = useState<any[]>([]);
  const [notes, setNotes] = useState("");
  const [savingFav, setSavingFav] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  useEffect(() => {
    try {
      const tok = localStorage.getItem("nb_token") || "";
      const usr = localStorage.getItem("nb_user");
      const u = usr ? JSON.parse(usr) : null;
      setAuthToken(tok);
      setIsBuilder(Boolean(tok && u && (u.org_type === "builder" || u.role === "builder" || u.role === "buyer")));
    } catch { setAuthToken(""); setIsBuilder(false); }
  }, []);

  const loadVendor = async () => {
    setLoading(true);
    try {
      const data = await fetchApi(`/vendors/${vendorId}`);
      setVendor(data);
    } catch (e) { console.error(e); setVendor(null); }
    finally { setLoading(false); }
  };
  useEffect(() => { loadVendor(); }, [vendorId]);
  useEffect(() => {
    try {
      const sp = new URLSearchParams(window.location.search);
      if (sp.get("fav") === "1") setModalOpen(true);
    } catch {}
  }, []);

  useEffect(() => {
    if (!authToken || !isBuilder || !vendorId) return;
    fetchApi(`/vendors/${vendorId}/favourite`, { headers: { Authorization: `Bearer ${authToken}` } })
      .then((r: any) => {
        const f = r?.favourite || null;
        setFav(f);
        if (new URLSearchParams(window.location.search).get("fav") === "1" && f) {
          setMaterials((f.reported_material_names || []).map((name: string, i: number) => ({ id: f.reported_material_ids?.[i] || name, name })));
          setNotes(f.notes || "");
        }
      })
      .catch(() => setFav(null));
  }, [authToken, isBuilder, vendorId]);

  useEffect(() => {
    const q = materialQuery.trim();
    if (!q) { setMaterialOptions([]); return; }
    const t = setTimeout(() => {
      fetchApi<{ items: any[] }>(`/catalogue/materials?q=${encodeURIComponent(q)}&limit=8`)
        .then((res) => setMaterialOptions(res.items || []))
        .catch(() => setMaterialOptions([]));
    }, 300);
    return () => clearTimeout(t);
  }, [materialQuery]);

  const openFavModal = () => {
    setErr(null); setMsg(null);
    setContacted(fav?.phone_confirmed_status === "confirmed" ? "yes" : fav?.phone_confirmed_status === "invalid" ? "no" : "");
    setMaterials((fav?.reported_material_names || []).map((name: string, i: number) => ({ id: fav?.reported_material_ids?.[i] || name, name })));
    setNotes(fav?.notes || "");
    setModalOpen(true);
  };

  const saveFavourite = async () => {
    if (!authToken) { setErr("Please sign in as a builder."); return; }
    const needsPhoneConfirmation = !isVendorDisplayVerified(vendor) && Boolean(vendor?.phone);
    if (needsPhoneConfirmation && contacted !== "yes" && contacted !== "no") { setErr("Please confirm whether the vendor phone number was valid."); return; }
    setSavingFav(true); setErr(null);
    try {
      await fetchApi(`/vendors/${vendorId}/favourite`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
          vendor_id: vendorId,
          confirm_phone: needsPhoneConfirmation,
          phone_snapshot: needsPhoneConfirmation ? vendor.phone : undefined,
          phone_confirmation_submitted: needsPhoneConfirmation,
          phone_valid: contacted === "yes",
          reported_material_ids: materials.map((m) => m.id).filter(Boolean),
          reported_material_names: materials.map((m) => m.name).filter(Boolean),
          notes,
        }),
      });
      setMsg(needsPhoneConfirmation && contacted === "yes" ? "Saved to favourites. Vendor verified." : "Saved to favourites.");
      setModalOpen(false);
      await loadVendor();
      const r: any = await fetchApi(`/vendors/${vendorId}/favourite`, { headers: { Authorization: `Bearer ${authToken}` } });
      setFav(r?.favourite || null);
    } catch (e: any) {
      setErr(e?.message || "Could not save favourite.");
    } finally { setSavingFav(false); }
  };

  const removeFavourite = async () => {
    if (!authToken) return;
    try {
      await fetchApi(`/vendors/${vendorId}/favourite`, { method: "DELETE", headers: { Authorization: `Bearer ${authToken}` } });
      setFav(null); setMsg("Removed from favourites.");
    } catch (e: any) { setErr(e?.message || "Could not remove favourite."); }
  };

  const toggleMaterial = (m: any) => {
    setMaterials((prev) => prev.some((x) => String(x.id) === String(m.id) || x.name === m.name) ? prev.filter((x) => !(String(x.id) === String(m.id) || x.name === m.name)) : [...prev, { id: m.id, name: m.name }]);
    setMaterialQuery(""); setMaterialOptions([]);
  };

  if (loading) return <div className="py-20 text-center text-sm font-black uppercase tracking-wide text-[#2C2624]">Loading vendor profile…</div>;
  if (!vendor) return <div className="py-20 text-center text-sm font-black uppercase tracking-wide text-[#2C2624]">Vendor profile not found.</div>;

  const verified = isVendorDisplayVerified(vendor);
  const tone = vendorCardTone(verified, Boolean(fav?.is_favourite));
  const phoneValue = vendor.phone || "Not provided";
  const addressValue = vendor.address || "Not provided";
  const localityValue = [vendor.town, vendor.district, vendor.state].filter(Boolean).join(", ") || "Not provided";
  const pincodeValue = vendor.pincode || "Not provided";

  return (
    <div className="max-w-5xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-6">
      <div className="flex justify-between items-center gap-3 border-b-4 border-[#2C2624] pb-3">
        <Link href="/vendors" className={`text-xs font-black uppercase tracking-wide text-[#B94D24] hover:text-[#2C2624] hover:underline ${focusRing}`}>← Back to Vendor Directory</Link>
        <span className="text-xs font-black uppercase tracking-wide text-[#2C2624]/60">{vendor.town || "Vendor"}</span>
      </div>

      {msg && <div className="border-2 border-green-700 bg-green-50 px-4 py-3 text-sm font-semibold text-green-800">{msg}</div>}
      {err && <div className="border-2 border-red-700 bg-red-50 px-4 py-3 text-sm font-semibold text-red-800">{err}</div>}

      <div className={`border-4 ${tone} p-6 sm:p-8 shadow-[6px_6px_0px_#2C2624] space-y-6`} data-testid="vendor-detail-card">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-start lg:justify-between">
          <div className="space-y-3">
            <div className="flex items-center gap-4">
              {vendor.logo_url ? <img src={vendor.logo_url} alt={`${vendor.name} logo`} className="h-16 w-16 object-contain border-2 border-[#2C2624] bg-white" /> : null}
              <div>
                <h1 className="flex items-center gap-2 text-3xl sm:text-4xl font-black uppercase tracking-tight text-[#2C2624]"><span>{vendor.name}</span><VendorVerificationTick verified={verified} /></h1>
                <p className="text-base font-semibold text-[#2C2624]/75">{localityValue}</p>
              </div>
            </div>
          </div>
          {isBuilder && (
            <button type="button" onClick={openFavModal} className={`inline-flex items-center gap-2 self-start border-2 border-[#2C2624] bg-white px-4 py-3 text-sm font-black uppercase shadow-[3px_3px_0px_#2C2624] hover:bg-[#FFE1C3] ${focusRing}`} aria-label={fav?.is_favourite ? "Edit saved favourite" : "Add to favourites"} aria-pressed={Boolean(fav?.is_favourite)}>
              <VendorFavouriteHeart saved={Boolean(fav?.is_favourite)} />
              <span>{fav?.is_favourite ? "Saved Favourite" : "Add to Favourites"}</span>
            </button>
          )}
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 text-base">
          <div className="space-y-4">
            <div>
              <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Public Business Phone</div>
              <div className="mt-1 flex flex-wrap gap-3 items-center">
                {telHref(vendor.phone) ? <a href={telHref(vendor.phone)} className={`font-mono text-lg font-black text-[#B94D24] underline ${focusRing}`}>📞 {vendor.phone}</a> : <span className="font-semibold text-[#2C2624]/70">{phoneValue}</span>}
                {telHref(vendor.phone) && <a href={telHref(vendor.phone)} className={`border-2 border-[#2C2624] bg-[#2C2624] px-3 py-2 text-xs font-black uppercase text-white ${focusRing}`}>Call</a>}
              </div>
            </div>
            <div><div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Address</div><p className="mt-1 font-medium text-[#2C2624] whitespace-pre-line">{addressValue}</p></div>
            <div><div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Locality</div><p className="mt-1 font-medium text-[#2C2624]">{localityValue}</p></div>
            <div><div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">PIN Code</div><p className="mt-1 font-medium text-[#2C2624]">{pincodeValue}</p></div>
            <div><div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">WhatsApp</div><p className="mt-1 font-medium text-[#2C2624]">{vendor.whatsapp_number ? <a className="text-[#B94D24] underline" href={`https://wa.me/${String(vendor.whatsapp_number).replace(/[^0-9]/g,"")}`}>{vendor.whatsapp_number}</a> : "Not provided"}</p></div>
          </div>
          <div className="space-y-4">
            <div><div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">About This Business</div><p className="mt-1 font-medium text-[#2C2624] whitespace-pre-line">{vendor.description || vendor.products_summary || "Not provided"}</p></div>
            <div><div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Products / Materials</div><p className="mt-1 font-medium text-[#2C2624] whitespace-pre-line">{vendor.products_summary || "Not provided"}</p></div>
            <div>
              <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Direct RFQ</div>
              <Link href={`/post-requirement?vendor_id=${encodeURIComponent(vendor.id)}&vendor_name=${encodeURIComponent(vendor.name)}`} className={`mt-2 inline-flex border-2 border-[#B94D24] bg-[#B94D24] px-4 py-2 text-xs font-black uppercase text-white ${focusRing}`}>Send Direct RFQ</Link>
            </div>
          </div>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 gap-5 pt-4 border-t-2 border-[#2C2624]/20">
          <div>
            <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Categories</div>
            <div className="mt-2 flex flex-wrap gap-2">
              {(vendor.categories || []).length > 0 ? vendor.categories.map((c: any, i: number) => <span key={i} className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2.5 py-1 text-xs font-bold text-[#2C2624]">{c.category}{c.subcategory ? ` (${c.subcategory})` : ""}</span>) : <span className="text-sm font-medium text-[#2C2624]/70">Not provided</span>}
            </div>
          </div>
          <div>
            <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Mapped Materials / Services</div>
            <div className="mt-2 flex flex-wrap gap-2">
              {((vendor.mapped_materials || vendor.material_mappings) || []).slice(0,20).map((m: any, i:number) => <span key={`m-${i}`} className="border border-[#2C2624] bg-white px-2 py-1 text-xs font-semibold">{m.material_name || m.name}</span>)}
              {((vendor.mapped_services || vendor.service_mappings) || []).slice(0,12).map((s: any, i:number) => <span key={`s-${i}`} className="border border-[#2C2624] bg-[#F5F5F5] px-2 py-1 text-xs font-semibold">{s.service_name || s.name}</span>)}
              {!((vendor.mapped_materials || vendor.material_mappings) || []).length && !((vendor.mapped_services || vendor.service_mappings) || []).length && <span className="text-sm font-medium text-[#2C2624]/70">Not provided</span>}
            </div>
          </div>
        </div>

        {isBuilder && fav?.is_favourite && (
          <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-4 space-y-2">
            <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">My Private Notes / Reported Materials</div>
            <div className="text-sm text-[#2C2624]"><span className="font-bold">Reported materials:</span> {(fav.reported_material_names || []).join(", ") || "Not provided"}</div>
            <div className="text-sm text-[#2C2624] whitespace-pre-line"><span className="font-bold">Notes:</span> {fav.notes || "Not provided"}</div>
            <button type="button" onClick={removeFavourite} className={`text-xs font-black uppercase text-red-700 underline ${focusRing}`}>Remove from favourites</button>
          </div>
        )}
      </div>

      {modalOpen && isBuilder && (
        <div className="fixed inset-0 z-50 bg-black/40 flex items-center justify-center p-4" role="dialog" aria-modal="true">
          <div className="w-full max-w-2xl border-4 border-[#2C2624] bg-[#FEF7EC] p-5 sm:p-6 shadow-[8px_8px_0px_#2C2624] max-h-[90vh] overflow-auto">
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-xl font-black uppercase text-[#2C2624]">Add to Favourites</h2>
                <p className="mt-1 text-sm text-[#2C2624]/80">Save the vendor and the materials they sell. Your notes stay private.</p>
              </div>
              <button type="button" onClick={() => setModalOpen(false)} className={`border-2 border-[#2C2624] bg-white px-2 py-1 text-xs font-black ${focusRing}`}>Close</button>
            </div>

            <div className="mt-4 space-y-4">
              <div className="border-2 border-[#2C2624] bg-white p-4">
                <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Vendor phone (actual current number)</div>
                <div className="mt-1 font-mono text-lg font-black text-[#2C2624]">{vendor.phone || "Not provided"}</div>
                {verified ? <p className="mt-3 flex items-center gap-2 text-sm font-semibold text-green-800"><VendorVerificationTick verified={true} /> Already verified. No need to verify again.</p> : !vendor.phone ? <p className="mt-3 text-sm">No phone to verify. You can still save this favourite.</p> : <><p className="mt-3 text-sm font-semibold text-[#2C2624]">Did you contact this vendor and confirm this phone number is valid?</p>
                <div className="mt-2 flex gap-3">
                  <label className="flex items-center gap-2 text-sm font-bold"><input type="radio" name="contacted" checked={contacted==="yes"} onChange={() => setContacted("yes")} /> Yes</label>
                  <label className="flex items-center gap-2 text-sm font-bold"><input type="radio" name="contacted" checked={contacted==="no"} onChange={() => setContacted("no")} /> No</label>
                </div>
                <p className="mt-2 text-xs text-[#2C2624]/70">Only select Yes after confirming the number by phone. No does not verify the vendor.</p></>}
              </div>

              <div className="border-2 border-[#2C2624] bg-white p-4">
                <div className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Materials the vendor confirmed they sell</div>
                <input value={materialQuery} onChange={(e) => setMaterialQuery(e.target.value)} placeholder="Search material catalogue (e.g. PVC pipe)" className={`mt-2 w-full border-2 border-[#2C2624] px-3 py-2 text-sm ${focusRing}`} />
                {materialOptions.length > 0 && (
                  <div className="mt-2 border-2 border-[#2C2624] bg-white max-h-40 overflow-auto">
                    {materialOptions.map((m: any) => (
                      <button key={m.id} type="button" onClick={() => toggleMaterial(m)} className="block w-full text-left px-3 py-2 text-sm hover:bg-[#FFE1C3] border-b border-[#2C2624]/10">{m.name}</button>
                    ))}
                  </div>
                )}
                <div className="mt-2 flex flex-wrap gap-2">
                  {materials.map((m) => (
                    <span key={m.id || m.name} className="inline-flex items-center gap-2 border border-[#2C2624] bg-[#FEF7EC] px-2 py-1 text-xs font-semibold">
                      {m.name}
                      <button type="button" onClick={() => setMaterials((prev)=>prev.filter(x=>!(x.id===m.id && x.name===m.name)))} className="font-black">×</button>
                    </span>
                  ))}
                  {materials.length === 0 && <span className="text-xs text-[#2C2624]/60">No materials selected.</span>}
                </div>
              </div>

              <div className="border-2 border-[#2C2624] bg-white p-4">
                <label className="text-xs font-black uppercase tracking-wide text-[#B94D24]">Private notes (optional)</label>
                <textarea value={notes} onChange={(e)=>setNotes(e.target.value)} rows={3} className={`mt-2 w-full border-2 border-[#2C2624] px-3 py-2 text-sm ${focusRing}`} placeholder="Private note for your team only" />
              </div>

              {err && <div className="text-sm font-semibold text-red-700">{err}</div>}
              <div className="flex gap-3 justify-end">
                <button type="button" onClick={() => setModalOpen(false)} className={`border-2 border-[#2C2624] bg-white px-4 py-2 text-xs font-black uppercase ${focusRing}`}>Cancel</button>
                <button type="button" disabled={savingFav} onClick={saveFavourite} className={`border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 text-xs font-black uppercase text-white disabled:opacity-60 ${focusRing}`}>{savingFav ? "Saving..." : "Save Favourite"}</button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
