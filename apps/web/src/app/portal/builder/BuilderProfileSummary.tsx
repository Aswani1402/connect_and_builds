"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { API_BASE_URL, getStoredToken } from "@/lib/api";

/**
 * Read-only builder business-profile summary for the dashboard (Step 3.6).
 * Data comes exclusively from GET /api/v1/builders/me, which is org-scoped
 * server-side to the authenticated builder. This component never accepts an
 * org id, never writes, and never renders credentials. It links to the full
 * profile page for editing. Missing profile is an explicit non-creating state.
 */

type Summary = {
  legal_name: string | null;
  contact_person: string | null;
  business_phone: string | null;
  business_email: string | null;
  town: string | null;
  pincode: string | null;
  gstin: string | null;
  whatsapp_number: string | null;
  whatsapp_opt_in: boolean | null;
  address?: string | null;
  district?: string | null;
  state?: string | null;
};

type ViewState = "loading" | "ready" | "missing" | "expired" | "forbidden" | "error";

const cardCls =
  "bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-5 sm:p-6 space-y-4";
const headingCls =
  "text-sm font-black uppercase tracking-wider border-b-2 border-[#2C2624] pb-2 flex items-center justify-between gap-3 flex-wrap";
const labelCls = "block text-[10px] font-black uppercase tracking-wider text-[#2C2624]/60";
const valueCls = "text-xs font-bold text-[#2C2624] break-words";

function Value({ label, value }: { label: string; value: React.ReactNode }) {
  return (
    <div className="min-w-0">
      <span className={labelCls}>{label}</span>
      <span className={valueCls}>{value}</span>
    </div>
  );
}

function NotProvided() {
  return <span className="text-[#2C2624]/45 font-bold">Not provided</span>;
}

export default function BuilderProfileSummary() {
  const [state, setState] = useState<ViewState>("loading");
  const [summary, setSummary] = useState<Summary | null>(null);
  const [message, setMessage] = useState("");
  const tokenRef = useRef<string>("");

  const load = useCallback(async () => {
    const token = tokenRef.current || getStoredToken();
    if (!token) {
      setState("expired");
      return;
    }
    setState((s) => (s === "ready" ? s : "loading"));
    try {
      const res = await fetch(`${API_BASE_URL}/builders/me`, {
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
        cache: "no-store",
      });
      if (res.status === 401) {
        setState("expired");
        return;
      }
      if (res.status === 403) {
        setState("forbidden");
        return;
      }
      if (res.status === 404) {
        // Registration normally creates the row. Do NOT auto-create here.
        setState("missing");
        return;
      }
      if (!res.ok) {
        let detail = `Request failed (${res.status})`;
        try {
          const j = await res.json();
          detail = j?.detail || detail;
        } catch {
          /* keep status message */
        }
        setMessage(typeof detail === "string" ? detail : "Could not load profile.");
        setState("error");
        return;
      }
      const data = await res.json();
      setSummary(data);
      setState("ready");
    } catch {
      setMessage("Network error while loading profile summary.");
      setState("error");
    }
  }, []);

  useEffect(() => {
    tokenRef.current = getStoredToken();
    load();
    const onVisible = () => {
      if (document.visibilityState === "visible") load();
    };
    const onFocus = () => load();
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [load]);

  const profileLink = (
    <Link
      href="/portal/builder/profile"
      className="px-3 py-1.5 bg-[#B94D24] hover:bg-[#7D301A] text-white font-black text-[10px] uppercase tracking-wider border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition"
    >
      Manage Profile →
    </Link>
  );

  if (state === "loading") {
    return (
      <section className={cardCls} aria-label="Business profile summary">
        <h2 className={headingCls}>Business Profile</h2>
        <p className="text-xs font-black uppercase text-[#2C2624]/60">Loading profile summary…</p>
      </section>
    );
  }

  if (state === "expired") {
    return (
      <section className={cardCls} aria-label="Business profile summary">
        <h2 className={headingCls}>Business Profile</h2>
        <p className="text-xs font-bold text-[#7D301A]">Session expired. Please sign in again to view your business profile.</p>
        <Link href="/auth?role=builder&mode=login" className="inline-block px-4 py-2 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624]">
          Sign In
        </Link>
      </section>
    );
  }

  if (state === "forbidden") {
    return (
      <section className={cardCls} aria-label="Business profile summary">
        <h2 className={headingCls}>Business Profile</h2>
        <p className="text-xs font-bold text-[#2C2624]/80">This profile is available to builder accounts only.</p>
      </section>
    );
  }

  if (state === "missing") {
    return (
      <section className={cardCls} aria-label="Business profile summary">
        <h2 className={headingCls}>Business Profile {profileLink}</h2>
        <div className="space-y-2">
          <p className="text-xs font-black uppercase text-[#2C2624]">Business profile not set up yet</p>
          <p className="text-xs font-bold text-[#2C2624]/75 leading-relaxed">
            No business profile row exists for this organization. Profiles are created during builder registration;
            this dashboard will not create one automatically. You can review and complete available details on the profile page.
          </p>
          <p className="text-[11px] font-bold text-[#2C2624]/60">
            Business details, GSTIN and WhatsApp preferences are optional. WhatsApp consent is never required to use the portal.
          </p>
        </div>
      </section>
    );
  }

  if (state === "error" || !summary) {
    return (
      <section className={cardCls} aria-label="Business profile summary">
        <h2 className={headingCls}>Business Profile</h2>
        <p className="text-xs font-bold text-[#7D301A]">{message || "Could not load profile summary."}</p>
        <button onClick={() => load()} className="px-4 py-2 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624]">
          Retry
        </button>
      </section>
    );
  }

  const s = summary;
  const hasAddress = Boolean(s.address || s.town || s.district || s.state || s.pincode);
  const hasContact = Boolean(s.legal_name || s.contact_person || s.business_phone || s.business_email);
  const gstinProvided = Boolean(s.gstin);
  const waEnabled = Boolean(s.whatsapp_opt_in);

  return (
    <section className={cardCls} aria-label="Business profile summary">
      <h2 className={headingCls}>
        <span>Business Profile</span>
        {profileLink}
      </h2>

      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-x-6 gap-y-3">
        <Value label="Legal / Business Name" value={s.legal_name || <NotProvided />} />
        <Value label="Contact Person" value={s.contact_person || <NotProvided />} />
        <Value label="Business Phone" value={s.business_phone || <NotProvided />} />
        <Value label="Business Email" value={s.business_email || <NotProvided />} />
        <Value label="Town / City" value={s.town || <NotProvided />} />
        <Value label="PIN Code" value={s.pincode || <NotProvided />} />
      </div>

      <div className="flex flex-wrap items-center gap-2 pt-1">
        <span className="text-[10px] font-black uppercase tracking-wider text-[#2C2624]/60 mr-1">Status:</span>
        <span className={`border-2 border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${gstinProvided ? "bg-[#FFE1C3] text-[#2C2624]" : "bg-white text-[#2C2624]/55"}`}>
          GSTIN: {gstinProvided ? "Provided" : "Not provided · optional"}
        </span>
        <span className={`border-2 border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${waEnabled ? "bg-[#FFE1C3] text-[#2C2624]" : "bg-white text-[#2C2624]/55"}`}>
          WhatsApp: {waEnabled ? "Enabled" : "Not enabled · optional"}
        </span>
      </div>

      {(!hasContact || !hasAddress || !gstinProvided || !s.whatsapp_number) && (
        <div className="border-t-2 border-[#2C2624]/15 pt-3 space-y-1.5">
          <p className="text-[11px] font-black uppercase tracking-wider text-[#2C2624]/70">Optional details you can complete</p>
          <ul className="text-[11px] font-bold text-[#2C2624]/75 list-disc pl-4 space-y-0.5">
            {!hasContact && <li>Business contact details (name, phone, email) are not set.</li>}
            {!hasAddress && <li>Business address (town, district, state, PIN) is not complete.</li>}
            {!gstinProvided && <li>GSTIN has not been supplied — tax details are optional.</li>}
            {!s.whatsapp_number && <li>A WhatsApp business number has not been added.</li>}
          </ul>
          <p className="text-[10px] font-bold text-[#2C2624]/55">
            These fields are optional. WhatsApp notifications stay off unless you explicitly enable them; consent is never required to use the portal.
          </p>
        </div>
      )}
    </section>
  );
}
