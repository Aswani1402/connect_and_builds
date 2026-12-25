"use client";

import React, { useEffect, useMemo, useState } from "react";
import Link from "next/link";
import SharedRfqLinkPanel from "@/components/procurement/SharedRfqLinkPanel";
import { fetchApi } from "@/lib/api";

interface InvitedVendorLink {
  invitation_id: string;
  vendor_id: string;
  vendor_name: string;
  town: string;
  phone: string;
  is_verified: boolean;
  status: string; // invited, viewed, quoted
  invited_at?: string | null;
  first_opened_at?: string | null;
  first_responded_at?: string | null;
  signed_path: string;
}

interface DirectoryVendor {
  id: string;
  name: string;
  phone?: string;
  contact_person?: string;
  town?: string;
  district?: string;
  products_summary?: string;
  is_verified?: boolean;
  verification_status?: string;
  whatsapp_opt_in?: boolean;
}

function formatShortTimestamp(value?: string | null): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleString("en-IN", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  });
}

function verificationLabel(v: { is_verified?: boolean; verification_status?: string }): string {
  if (v.is_verified) return "Verified supplier";
  if (v.verification_status === "pending") return "Verification pending";
  return "Not verified";
}

function invitationStatusLabel(status: string): string {
  if (status === "quoted") return "Quotation submitted";
  if (status === "viewed") return "Link opened";
  return "Link generated";
}

interface VendorInviteLinksPanelProps {
  rfqId: string;
  rfqNumber?: string | null;
  title?: string;
  token: string;
  initialInvitations?: InvitedVendorLink[];
}

// A stable default prevents the synchronization effect from repeatedly clearing fetched links.
const EMPTY_INVITATIONS: InvitedVendorLink[] = [];

export default function VendorInviteLinksPanel({
  rfqId,
  rfqNumber,
  title,
  token,
  initialInvitations = EMPTY_INVITATIONS,
}: VendorInviteLinksPanelProps) {
  const [invitations, setInvitations] = useState<InvitedVendorLink[]>(initialInvitations);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedVendorId, setCopiedVendorId] = useState<string | null>(null);

  const [pickerOpen, setPickerOpen] = useState(false);
  const [pickerStep, setPickerStep] = useState<"select" | "review">("select");
  const [vendorSearch, setVendorSearch] = useState("");
  const [townFilter, setTownFilter] = useState("");
  const [verifiedOnly, setVerifiedOnly] = useState(false);
  const [searchResults, setSearchResults] = useState<DirectoryVendor[]>([]);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [selectedVendors, setSelectedVendors] = useState<Record<string, DirectoryVendor>>({});

  const selectedList = useMemo(() => Object.values(selectedVendors), [selectedVendors]);

  useEffect(() => {
    setInvitations(initialInvitations || []);
  }, [initialInvitations, rfqId]);

  useEffect(() => {
    if (!rfqId || !token) return;
    let cancelled = false;
    fetchApi(`/procurement/rfqs/${encodeURIComponent(rfqId)}/invite-links`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ vendor_ids: [], auto_match: false }),
    })
      .then((res: any) => {
        if (!cancelled && Array.isArray(res?.invited_vendors)) {
          setInvitations(res.invited_vendors);
        }
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [rfqId, token]);

  useEffect(() => {
    if (!pickerOpen) return;
    const q = vendorSearch.trim();
    const town = townFilter.trim();
    if (q.length === 0 && town.length === 0 && !verifiedOnly) {
      setSearchResults([]);
      setSearchError(null);
      return;
    }
    let cancelled = false;
    setSearching(true);
    setSearchError(null);
    const timer = setTimeout(() => {
      const params = new URLSearchParams();
      if (q) params.set("q", q);
      if (town) params.set("town", town);
      if (verifiedOnly) params.set("verified_only", "true");
      params.set("limit", "50");
      fetchApi(`/vendors?${params.toString()}`)
        .then((res: any) => {
          if (!cancelled) setSearchResults(Array.isArray(res?.items) ? res.items : []);
        })
        .catch((err: any) => {
          if (!cancelled) {
            setSearchResults([]);
            setSearchError(err?.message || "Could not load suppliers. Try again.");
          }
        })
        .finally(() => {
          if (!cancelled) setSearching(false);
        });
    }, 250);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [pickerOpen, vendorSearch, townFilter, verifiedOnly]);

  const toggleVendor = (vendor: DirectoryVendor) => {
    setSelectedVendors((prev) => {
      const next = { ...prev };
      if (next[vendor.id]) {
        delete next[vendor.id];
      } else {
        next[vendor.id] = vendor;
      }
      return next;
    });
  };

  const handleGenerateSelectedLinks = async () => {
    if (!rfqId || !token) return;
    const vendorIds = selectedList.map((v) => v.id);
    if (vendorIds.length === 0) {
      setError("Select at least one supplier before generating invitation links.");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const res: any = await fetchApi(`/procurement/rfqs/${encodeURIComponent(rfqId)}/invite-links`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ vendor_ids: vendorIds, auto_match: false }),
      });
      setInvitations(res.invited_vendors || []);
      setSelectedVendors({});
      setPickerOpen(false);
      setPickerStep("select");
    } catch (err: any) {
      setError(err.message || "Could not generate vendor invitation links.");
    } finally {
      setLoading(false);
    }
  };

  const getFullUrl = (path: string) =>
    typeof window !== "undefined" ? `${window.location.origin}${path}` : path;

  const handleCopy = async (vendorId: string, signedPath: string) => {
    const url = getFullUrl(signedPath);
    try {
      await navigator.clipboard.writeText(url);
      setCopiedVendorId(vendorId);
      setTimeout(() => setCopiedVendorId(null), 2500);
    } catch {
      setError("Could not copy automatically. Open the link and copy it from the address bar.");
    }
  };

  const getWhatsAppHref = (inv: InvitedVendorLink) => {
    const cleanDigits = String(inv.phone || "").replace(/\D/g, "");
    const phoneParam = cleanDigits.length === 10 ? `91${cleanDigits}` : cleanDigits;
    const url = getFullUrl(inv.signed_path);
    const msg = `Hello ${inv.vendor_name}, please submit your material rates for ${title || "Purchase Requirement"} (${rfqNumber || rfqId}) via your personal Connect and Build quote link:\n${url}`;
    return phoneParam
      ? `https://wa.me/${phoneParam}?text=${encodeURIComponent(msg)}`
      : `https://wa.me/?text=${encodeURIComponent(msg)}`;
  };

  const existingVendorIds = useMemo(() => new Set(invitations.map((i) => i.vendor_id)), [invitations]);

  return (
    <div className="p-4 bg-[#FEF7EC] border-3 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] space-y-3">
      <SharedRfqLinkPanel rfqId={rfqId} token={token} />
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="min-w-0">
          <span className="text-[10px] font-black uppercase bg-[#2C2624] text-[#FFE1C3] px-2 py-0.5">
            VENDOR SELECTION &amp; SIGNED INVITATIONS
          </span>
          <p className="text-[11px] font-bold text-[#2C2624] mt-1">
            Choose the suppliers you want to invite. Each selected supplier gets their own signed, time-limited quotation link. Links are not sent automatically — copy the link or open WhatsApp and send the prefilled message yourself.
          </p>
        </div>

        <button
          type="button"
          onClick={() => {
            setPickerOpen((v) => !v);
            setPickerStep("select");
            setError(null);
          }}
          disabled={!token}
          aria-expanded={pickerOpen}
          className="px-3 py-2 bg-[#B94D24] text-white font-black uppercase text-[11px] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] disabled:opacity-50"
        >
          {pickerOpen ? "Close Vendor Selection" : "Select Vendors"}
        </button>
      </div>

      {error && (
        <div role="alert" className="p-2 bg-[#B94D24] border-2 border-[#2C2624] text-[11px] font-bold text-white">
          {error}
        </div>
      )}

      {pickerOpen && token && (
        <div className="bg-white border-2 border-[#2C2624] p-3 space-y-3">
          {pickerStep === "select" ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                <div>
                  <label htmlFor="invite-vendor-search" className="block text-[10px] font-black uppercase text-[#2C2624] mb-1">
                    Material, service or supplier name
                  </label>
                  <input
                    id="invite-vendor-search"
                    type="text"
                    value={vendorSearch}
                    onChange={(e) => setVendorSearch(e.target.value)}
                    placeholder="e.g. Cement, bricks, JCB, Bharat"
                    className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold text-[#2C2624]"
                  />
                </div>
                <div>
                  <label htmlFor="invite-vendor-town" className="block text-[10px] font-black uppercase text-[#2C2624] mb-1">
                    Town, city or district
                  </label>
                  <input
                    id="invite-vendor-town"
                    type="text"
                    value={townFilter}
                    onChange={(e) => setTownFilter(e.target.value)}
                    placeholder="e.g. Coimbatore, Chennai"
                    className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold text-[#2C2624]"
                  />
                </div>
              </div>

              <label className="inline-flex items-center gap-2 text-xs font-bold text-[#2C2624]">
                <input
                  type="checkbox"
                  checked={verifiedOnly}
                  onChange={(e) => setVerifiedOnly(e.target.checked)}
                  className="h-4 w-4 accent-[#B94D24]"
                />
                Show verified suppliers only
              </label>

              {vendorSearch.trim().length === 0 && townFilter.trim().length === 0 && !verifiedOnly ? (
                <p className="text-[11px] font-bold text-[#2C2624]/80">
                  Search by material, service, supplier name or location to see suppliers. Only suppliers listed in the public directory are shown.
                </p>
              ) : searching ? (
                <p className="text-[11px] font-bold text-[#2C2624]">Searching suppliers...</p>
              ) : searchError ? (
                <p role="alert" className="text-[11px] font-bold text-[#7D301A]">{searchError}</p>
              ) : searchResults.length === 0 ? (
                <p className="text-[11px] font-bold text-[#2C2624]">No matching suppliers found. Try another material, service or location.</p>
              ) : (
                <div className="divide-y divide-[#2C2624] max-h-64 overflow-y-auto border-2 border-[#2C2624]">
                  {searchResults.map((v) => {
                    const checked = Boolean(selectedVendors[v.id]);
                    const alreadyInvited = existingVendorIds.has(v.id);
                    return (
                      <label
                        key={v.id}
                        className={`flex items-start gap-2 px-3 py-2 text-xs cursor-pointer ${checked ? "bg-[#FEF7EC]" : "bg-white"} hover:bg-[#FEF7EC]`}
                      >
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleVendor(v)}
                          className="mt-0.5 h-4 w-4 accent-[#B94D24]"
                        />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-1.5">
                            <span className="font-black text-[#2C2624] uppercase">{v.name}</span>
                            <span
                              className={`text-[9px] font-black uppercase px-1.5 py-0.5 border border-[#2C2624] ${
                                v.is_verified ? "bg-[#FFE1C3] text-[#2C2624]" : "bg-white text-[#2C2624]"
                              }`}
                            >
                              {verificationLabel(v)}
                            </span>
                            {alreadyInvited && (
                              <span className="text-[9px] font-black uppercase px-1.5 py-0.5 border border-[#2C2624] bg-white text-[#2C2624]">
                                Link already generated
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] font-bold text-[#2C2624] mt-0.5">
                            {[v.town, v.district].filter(Boolean).join(", ") || "Location not listed"}
                            {v.phone ? ` • ${v.phone}` : ""}
                          </div>
                          {v.products_summary && (
                            <div className="text-[10px] font-bold text-[#2C2624]/70 line-clamp-2">{v.products_summary}</div>
                          )}
                        </div>
                      </label>
                    );
                  })}
                </div>
              )}

              <div className="flex flex-wrap items-center justify-between gap-2 border-t-2 border-[#2C2624] pt-2">
                <span className="text-[11px] font-black text-[#2C2624]">
                  {selectedList.length} supplier{selectedList.length === 1 ? "" : "s"} selected
                </span>
                <button
                  type="button"
                  onClick={() => setPickerStep("review")}
                  disabled={selectedList.length === 0}
                  className="px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-[10px] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                >
                  Review Selection →
                </button>
              </div>
            </>
          ) : (
            <>
              <h4 className="text-xs font-black uppercase text-[#2C2624]">Review selected suppliers</h4>
              <p className="text-[11px] font-bold text-[#2C2624]">
                Confirm the suppliers below. A separate signed invitation link will be generated for each one. No message is sent automatically.
              </p>
              <div className="divide-y divide-[#2C2624] border-2 border-[#2C2624] max-h-56 overflow-y-auto">
                {selectedList.map((v) => (
                  <div key={v.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-black uppercase text-[#2C2624]">{v.name}</div>
                      <div className="text-[10px] font-bold text-[#2C2624]/80">
                        {[v.town, v.district].filter(Boolean).join(", ") || "Location not listed"} • {verificationLabel(v)}
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => toggleVendor(v)}
                      className="shrink-0 px-2 py-1 text-[10px] font-black uppercase border-2 border-[#2C2624] bg-white text-[#2C2624]"
                    >
                      Remove
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t-2 border-[#2C2624] pt-2">
                <button
                  type="button"
                  onClick={() => setPickerStep("select")}
                  className="px-3 py-1.5 bg-white text-[#2C2624] font-black uppercase text-[10px] border-2 border-[#2C2624]"
                >
                  ← Back
                </button>
                <button
                  type="button"
                  onClick={handleGenerateSelectedLinks}
                  disabled={loading || selectedList.length === 0}
                  className="px-3 py-1.5 bg-[#B94D24] text-white font-black uppercase text-[10px] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                >
                  {loading ? "Generating..." : `Generate Links for ${selectedList.length} Supplier${selectedList.length === 1 ? "" : "s"}`}
                </button>
              </div>
            </>
          )}
        </div>
      )}

      {invitations.length === 0 ? (
        <div className="p-3 bg-white border-2 border-dashed border-[#2C2624] text-[11px] font-bold text-[#2C2624]">
          No supplier invitations yet. Click <strong>Select Vendors</strong> to search the directory, choose suppliers and generate their signed quotation links.
        </div>
      ) : (
        <div className="space-y-2 max-h-72 overflow-y-auto pr-1">
          {invitations.map((inv) => (
            <div
              key={inv.vendor_id}
              className="p-2.5 bg-white border-2 border-[#2C2624] flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
            >
              <div className="min-w-0">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="font-black uppercase text-[#2C2624]">{inv.vendor_name}</span>
                  <span
                    className={`text-[9px] font-black uppercase px-1.5 py-0.5 border border-[#2C2624] ${
                      inv.is_verified ? "bg-[#FFE1C3] text-[#2C2624]" : "bg-white text-[#2C2624]"
                    }`}
                  >
                    {inv.is_verified ? "Verified supplier" : "Not verified"}
                  </span>
                  <span className="text-[9px] font-black uppercase px-1.5 py-0.5 border border-[#2C2624] bg-[#FEF7EC] text-[#2C2624]">
                    {invitationStatusLabel(inv.status)}
                  </span>
                </div>
                <div className="text-[10px] font-bold text-[#2C2624] mt-0.5">
                  {inv.town || "Location not listed"}
                  {inv.phone ? ` • ${inv.phone}` : ""}
                </div>
                <div className="text-[10px] font-mono text-[#2C2624] mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
                  {formatShortTimestamp(inv.invited_at) && (
                    <span>Link generated: {formatShortTimestamp(inv.invited_at)}</span>
                  )}
                  {formatShortTimestamp(inv.first_opened_at) && (
                    <span className="text-[#7D301A] font-bold">
                      Opened: {formatShortTimestamp(inv.first_opened_at)}
                    </span>
                  )}
                  {formatShortTimestamp(inv.first_responded_at) && (
                    <span className="text-[#7D301A] font-bold">
                      Quoted: {formatShortTimestamp(inv.first_responded_at)}
                    </span>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                <button
                  type="button"
                  onClick={() => handleCopy(inv.vendor_id, inv.signed_path)}
                  className="px-2.5 py-1 bg-[#B94D24] text-white font-black uppercase text-[10px] border-2 border-[#2C2624]"
                >
                  {copiedVendorId === inv.vendor_id ? "✓ Copied!" : "Copy Link"}
                </button>
                <a
                  href={getWhatsAppHref(inv)}
                  target="_blank"
                  rel="noopener noreferrer"
                  title="Opens WhatsApp with a prefilled message. You must press send in WhatsApp."
                  className="px-2.5 py-1 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-[10px] border-2 border-[#2C2624]"
                >
                  WhatsApp
                </a>
                <Link
                  href={inv.signed_path}
                  target="_blank"
                  className="px-2.5 py-1 bg-[#2C2624] text-white font-black uppercase text-[10px] border-2 border-[#2C2624]"
                >
                  Open ↗
                </Link>
              </div>
            </div>
          ))}
        </div>
      )}
      <p className="text-[10px] font-bold text-[#2C2624]/75">
        Status shows only what is tracked: link generated, link opened and quotation submitted. WhatsApp opening a chat does not confirm the message was sent or delivered — Connect and Build does not claim automatic WhatsApp delivery.
      </p>
    </div>
  );
}
