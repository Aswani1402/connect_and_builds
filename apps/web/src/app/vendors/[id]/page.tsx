"use client";

import React, { useState, useEffect } from "react";
import { useParams } from "next/navigation";
import Link from "next/link";
import { fetchApi } from "@/lib/api";

const focusRing =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]";

function telHref(phone: unknown): string {
  const raw = String(phone ?? "").trim();
  const digits = raw.replace(/[^0-9+]/g, "");
  return digits ? `tel:${digits}` : "";
}

export default function VendorDetailPage() {
  const params = useParams();
  const vendorId = params.id as string;

  const [vendor, setVendor] = useState<any>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [claimOpen, setClaimOpen] = useState<boolean>(false);
  const [claimName, setClaimName] = useState<string>("");
  const [claimPhone, setClaimPhone] = useState<string>("");
  const [claimConsent, setClaimConsent] = useState<boolean>(false);
  const [claimedSuccess, setClaimedSuccess] = useState<boolean>(false);
  const [authToken, setAuthToken] = useState<string>("");
  const [canClaimAuth, setCanClaimAuth] = useState<boolean>(false);

  useEffect(() => {
    try {
      const tok = localStorage.getItem("nb_token") || "";
      const usrStr = localStorage.getItem("nb_user");
      const usr = usrStr ? JSON.parse(usrStr) : null;
      setAuthToken(tok);
      setCanClaimAuth(
        Boolean(tok && usr && (usr.org_type === "vendor" || usr.role === "vendor" || usr.role === "vendor_admin" || usr.role === "admin"))
      );
    } catch {
      setAuthToken("");
      setCanClaimAuth(false);
    }
  }, []);

  useEffect(() => {
    fetchApi(`/vendors/${vendorId}`)
      .then((data) => {
        setVendor(data);
        setLoading(false);
      })
      .catch((err) => {
        console.error("Error loading vendor:", err);
        setLoading(false);
      });
  }, [vendorId]);

  const handleClaim = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!authToken || !canClaimAuth) {
      alert("Please sign in with a supplier account first to claim this listing.");
      return;
    }
    try {
      await fetchApi(`/vendors/${vendorId}/claim`, {
        method: "POST",
        headers: { Authorization: `Bearer ${authToken}` },
        body: JSON.stringify({
          contact_person: claimName,
          phone: claimPhone,
          whatsapp_opt_in: claimConsent,
        }),
      });
      setClaimedSuccess(true);
      setTimeout(() => {
        setClaimOpen(false);
        setClaimedSuccess(false);
        fetchApi(`/vendors/${vendorId}`).then(setVendor);
      }, 2000);
    } catch (err: any) {
      alert(`Claim failed: ${err.message}`);
    }
  };

  if (loading)
    return (
      <div className="py-20 text-center text-sm font-black uppercase tracking-wide text-[#2C2624]">
        Loading vendor profile…
      </div>
    );
  if (!vendor)
    return (
      <div className="py-20 text-center text-sm font-black uppercase tracking-wide text-[#2C2624]">
        Vendor profile not found.
      </div>
    );

  return (
    <div className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      <div className="flex justify-between items-center gap-3 border-b-4 border-[#2C2624] pb-3">
        <Link
          href="/vendors"
          className={`text-xs font-black uppercase tracking-wide text-[#B94D24] hover:text-[#2C2624] hover:underline ${focusRing}`}
        >
          ← Back to Vendor Directory
        </Link>
        <span className="text-xs font-black uppercase tracking-wide text-[#2C2624]/60">{vendor.town}</span>
      </div>

      <div className="border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_#2C2624] space-y-6 sm:p-8">
        <div className="flex justify-between items-start flex-wrap gap-3">
          <div className="flex items-start gap-3">
            {vendor.logo_url && (
              // eslint-disable-next-line @next/next/no-img-element
              <img
                src={vendor.logo_url}
                alt={`${vendor.name} logo`}
                className="h-16 w-16 object-contain border-2 border-[#2C2624] bg-white p-1"
              />
            )}
            <div>
              <h1 className="text-3xl font-black uppercase tracking-tight text-[#2C2624]">
                {vendor.name}
              </h1>
              <p className="text-sm font-bold text-[#2C2624]/70 mt-1">
                {[vendor.town, vendor.district, vendor.state].filter(Boolean).join(", ") || "India"}{vendor.pincode ? ` • PIN ${vendor.pincode}` : ""}
              </p>
            </div>
          </div>
          {vendor.is_verified ? (
            <span className="px-3 py-1.5 border-2 border-[#2C2624] bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase whitespace-nowrap">
              ✓ VERIFIED VENDOR
            </span>
          ) : (
            <span className="px-3 py-1.5 border-2 border-[#2C2624] bg-[#2C2624] text-white text-xs font-black uppercase whitespace-nowrap">
              Unverified Directory Listing
            </span>
          )}
        </div>

        <div className="space-y-4 pt-4 border-t-2 border-[#2C2624] text-sm">
          <div>
            <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
              Public Business Phone
            </span>
            <p className="mt-1">
              {vendor.phone && telHref(vendor.phone) ? (
                <a
                  href={telHref(vendor.phone)}
                  className={`inline-flex items-center gap-1.5 font-mono font-black text-[#B94D24] underline decoration-2 underline-offset-2 hover:text-[#7D301A] ${focusRing}`}
                >
                  📞 {vendor.phone}
                </a>
              ) : (
                <span className="font-medium text-[#2C2624]/70">Not published</span>
              )}
            </p>
          </div>

          {vendor.whatsapp_number && String(vendor.whatsapp_number).replace(/[^0-9]/g, "").length >= 10 && (
            <div>
              <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
                WhatsApp Business Contact
              </span>
              <p className="mt-1">
                <a
                  href={`https://wa.me/${String(vendor.whatsapp_number).replace(/[^0-9]/g, "")}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className={`inline-flex items-center gap-1.5 font-mono font-black text-[#B94D24] underline decoration-2 underline-offset-2 hover:text-[#7D301A] ${focusRing}`}
                >
                  💬 {vendor.whatsapp_number}
                </a>
              </p>
            </div>
          )}

          <div>
            <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
              Operational Address
            </span>
            <p className="text-[#2C2624]/80 mt-0.5 font-medium">
              {vendor.address || "Contact confirmed during direct RFQ"}
            </p>
          </div>

          <div>
            <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
              About This Business
            </span>
            <p className="text-[#2C2624]/80 mt-0.5 font-medium whitespace-pre-line">
              {vendor.description || vendor.products_summary || "General construction supplies"}
            </p>
          </div>

          {vendor.categories?.length > 0 && (
            <div>
              <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
                Mapped Categories
              </span>
              <div className="flex flex-wrap gap-2 mt-2">
                {vendor.categories.map((c: any, i: number) => (
                  <span
                    key={i}
                    className="text-xs font-bold text-[#2C2624] px-2.5 py-1 border-2 border-[#2C2624] bg-[#FEF7EC]"
                  >
                    {c.category} ({c.subcategory})
                  </span>
                ))}
              </div>
            </div>
          )}

          {(() => {
            const materials = vendor.mapped_materials || vendor.material_mappings || [];
            if (!Array.isArray(materials) || materials.length === 0) return null;
            return (
              <div>
                <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
                  Mapped Materials ({materials.length})
                </span>
                <div className="flex flex-wrap gap-2 mt-2">
                  {materials.slice(0, 12).map((m: any) => (
                    <Link
                      key={m.material_id}
                      href={`/catalogue/${m.material_id}`}
                      className={`text-xs font-bold text-[#2C2624] px-2.5 py-1 border-2 border-[#2C2624] bg-white shadow-[2px_2px_0px_#2C2624] hover:bg-[#FFE1C3] ${focusRing}`}
                    >
                      {m.material_name || m.name}
                    </Link>
                  ))}
                </div>
              </div>
            );
          })()}

          {(() => {
            const services = vendor.mapped_services || vendor.service_mappings || [];
            if (!Array.isArray(services) || services.length === 0) return null;
            return (
              <div>
                <span className="text-xs font-black uppercase tracking-wide text-[#B94D24]">
                  Mapped Services & Rentals ({services.length})
                </span>
                <div className="flex flex-wrap gap-2 mt-2">
                  {services.slice(0, 12).map((s: any) => (
                    <Link
                      key={s.service_id}
                      href={`/services/${s.service_id}`}
                      className={`text-xs font-bold text-[#2C2624] px-2.5 py-1 border-2 border-[#2C2624] bg-white shadow-[2px_2px_0px_#2C2624] hover:bg-[#FFE1C3] ${focusRing}`}
                    >
                      {s.service_name || s.name}
                    </Link>
                  ))}
                </div>
              </div>
            );
          })()}
        </div>

        <div className="pt-4 border-t-2 border-[#2C2624] flex justify-between items-center flex-wrap gap-3">
          {!vendor.is_verified && (
            <button
              onClick={() => setClaimOpen(true)}
              className={`border-2 border-[#2C2624] bg-[#FFE1C3] px-4 py-2.5 text-xs font-black uppercase text-[#2C2624] shadow-[3px_3px_0px_#2C2624] hover:bg-white ${focusRing}`}
            >
              Are you the owner? Claim Profile
            </button>
          )}
          <Link
            href={`/post-requirement?vendor_id=${encodeURIComponent(vendor.id)}&vendor_name=${encodeURIComponent(vendor.name)}`}
            className={`inline-flex items-center border-2 border-[#2C2624] bg-[#B94D24] px-6 py-2.5 text-xs font-black uppercase text-white shadow-[4px_4px_0px_#2C2624] transition hover:bg-[#7D301A] hover:shadow-[2px_2px_0px_#2C2624] active:translate-x-[2px] active:translate-y-[2px] active:shadow-none ${focusRing}`}
          >
            Invite to Commercial RFQ
          </Link>
        </div>
      </div>

      {claimOpen && (
        <div className="fixed inset-0 bg-[#2C2624]/70 flex items-center justify-center p-4 z-50">
          <div className="bg-[#FEF7EC] border-4 border-[#2C2624] shadow-[4px_4px_0px_#B94D24] max-w-md w-full p-6 space-y-4">
            <h3 className="text-lg font-black uppercase tracking-tight text-[#2C2624]">
              Claim Profile for {vendor.name}
            </h3>
            {claimedSuccess ? (
              <div className="p-4 bg-[#FFE1C3] border-2 border-[#2C2624] text-[#2C2624] text-xs font-black uppercase text-center">
                ✓ Claim submitted! Admin review in progress.
              </div>
            ) : !canClaimAuth ? (
              <div className="space-y-3 text-xs font-semibold text-[#2C2624]/80">
                <p>
                  For account security, only signed-in supplier accounts can submit an ownership claim for{" "}
                  <strong>{vendor.name}</strong>.
                </p>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setClaimOpen(false)}
                    className={`border-2 border-[#2C2624] bg-white px-3 py-1.5 text-xs font-black uppercase hover:bg-[#FFE1C3] ${focusRing}`}
                  >
                    Cancel
                  </button>
                  <Link
                    href={`/auth?role=vendor&next=${encodeURIComponent(`/vendors/${vendorId}`)}`}
                    className={`border-2 border-[#2C2624] bg-[#B94D24] px-4 py-1.5 text-xs font-black uppercase text-white shadow-[2px_2px_0px_#2C2624] hover:bg-[#7D301A] ${focusRing}`}
                  >
                    Sign In / Register as Supplier →
                  </Link>
                </div>
              </div>
            ) : (
              <form onSubmit={handleClaim} className="space-y-3">
                <div>
                  <label className="text-xs font-black uppercase tracking-wide text-[#2C2624]">
                    Contact Person
                  </label>
                  <input
                    required
                    type="text"
                    value={claimName}
                    onChange={(e) => setClaimName(e.target.value)}
                    className={`mt-1 w-full border-2 border-[#2C2624] bg-white px-3 py-2 text-sm text-[#2C2624] shadow-[2px_2px_0px_#2C2624] ${focusRing}`}
                  />
                </div>
                <div>
                  <label className="text-xs font-black uppercase tracking-wide text-[#2C2624]">
                    Phone
                  </label>
                  <input
                    required
                    type="tel"
                    value={claimPhone}
                    onChange={(e) => setClaimPhone(e.target.value)}
                    className={`mt-1 w-full border-2 border-[#2C2624] bg-white px-3 py-2 text-sm text-[#2C2624] shadow-[2px_2px_0px_#2C2624] ${focusRing}`}
                  />
                </div>
                <div className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    id="consentModal"
                    checked={claimConsent}
                    onChange={(e) => setClaimConsent(e.target.checked)}
                    className="h-4 w-4 border-2 border-[#2C2624] accent-[#B94D24]"
                  />
                  <label htmlFor="consentModal" className="text-xs font-semibold text-[#2C2624]/75">
                    I consent to receiving digital RFQ notifications on WhatsApp.
                  </label>
                </div>
                <div className="flex justify-end gap-2 pt-2">
                  <button
                    type="button"
                    onClick={() => setClaimOpen(false)}
                    className={`border-2 border-[#2C2624] bg-white px-3 py-1.5 text-xs font-black uppercase hover:bg-[#FFE1C3] ${focusRing}`}
                  >
                    Cancel
                  </button>
                  <button
                    type="submit"
                    className={`border-2 border-[#2C2624] bg-[#B94D24] px-4 py-1.5 text-xs font-black uppercase text-white shadow-[3px_3px_0px_#2C2624] hover:bg-[#7D301A] ${focusRing}`}
                  >
                    Submit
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
