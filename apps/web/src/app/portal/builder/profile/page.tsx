"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { API_BASE_URL, getStoredToken } from "@/lib/api";

/**
 * Builder self-service business profile (Step 3.5).
 * Data: GET/POST/PATCH /api/v1/builders/me (FastAPI, org-scoped; the same
 * authenticated proxy used by the rest of the builder portal). This page only
 * manages business/contact/address/tax/WhatsApp-preference fields — it never
 * collects passwords, OTPs or authentication tokens.
 */

const GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const PIN_RE = /^\d{6}$/;

const STRING_FIELDS = [
  "legal_name",
  "contact_person",
  "business_phone",
  "business_email",
  "whatsapp_number",
  "address",
  "town",
  "district",
  "state",
  "pincode",
  "gstin",
] as const;

type ProfileForm = Record<(typeof STRING_FIELDS)[number], string> & {
  whatsapp_opt_in: boolean;
};

const EMPTY_FORM: ProfileForm = {
  legal_name: "",
  contact_person: "",
  business_phone: "",
  business_email: "",
  whatsapp_number: "",
  whatsapp_opt_in: false,
  address: "",
  town: "",
  district: "",
  state: "",
  pincode: "",
  gstin: "",
};

function fromProfile(p: any): ProfileForm {
  const f: ProfileForm = { ...EMPTY_FORM };
  for (const k of STRING_FIELDS) f[k] = p?.[k] == null ? "" : String(p[k]);
  f.whatsapp_opt_in = Boolean(p?.whatsapp_opt_in);
  return f;
}

const inputCls =
  "w-full bg-white text-[#2C2624] border-2 border-[#2C2624] p-2.5 font-bold text-xs shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]";
const labelCls = "block text-[11px] font-black uppercase tracking-wider mb-1 text-[#2C2624]";

function Field({
  label,
  error,
  children,
}: {
  label: string;
  error?: string;
  children: React.ReactNode;
}) {
  return (
    <div>
      <label className={labelCls}>{label}</label>
      {children}
      {error ? <p className="mt-1 text-xs font-black text-[#7D301A]">⚠ {error}</p> : null}
    </div>
  );
}

type LoadState =
  | "loading"
  | "ready"
  | "no-token"
  | "vendor-blocked"
  | "session-expired"
  | "forbidden"
  | "not-found"
  | "load-error";

export default function BuilderProfilePage() {
  const [token, setToken] = useState("");
  const [state, setState] = useState<LoadState>("loading");
  const [loadMessage, setLoadMessage] = useState("");
  const [form, setForm] = useState<ProfileForm>(EMPTY_FORM);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const set = useCallback((key: keyof ProfileForm, value: string | boolean) => {
    setForm((f) => ({ ...f, [key]: value }));
    setSaved(false);
  }, []);

  const request = useCallback(
    async (path: string, authToken: string, opts: { method?: string; body?: ProfileForm } = {}) => {
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (authToken) headers.Authorization = `Bearer ${authToken}`;
      const res = await fetch(`${API_BASE_URL}${path}`, {
        method: opts.method || "GET",
        headers,
        body: opts.body ? JSON.stringify(opts.body) : undefined,
      });
      let data: any = null;
      try {
        data = await res.json();
      } catch {
        data = null;
      }
      return {
        ok: res.ok,
        status: res.status,
        data,
        detail: (data && (data.detail || data.message)) || `Request failed (${res.status})`,
      };
    },
    []
  );

  const load = useCallback(
    async (authToken: string) => {
      setState("loading");
      setLoadMessage("");
      let r;
      try {
        r = await request("/builders/me", authToken, { method: "GET" });
      } catch {
        setLoadMessage("Network error while loading. Please retry.");
        setState("load-error");
        return;
      }
      if (r.status === 401) {
        setState("session-expired");
        return;
      }
      if (r.status === 403) {
        setState("forbidden");
        return;
      }
      if (r.status === 404) {
        setState("not-found");
        return;
      }
      if (!r.ok) {
        setLoadMessage(r.detail);
        setState("load-error");
        return;
      }
      setForm(fromProfile(r.data));
      setState("ready");
    },
    [request]
  );

  useEffect(() => {
    const t = getStoredToken();
    setToken(t);
    if (!t) {
      setState("no-token");
      return;
    }
    // Vendor accounts use the supplier portal, not the builder profile.
    try {
      const raw = localStorage.getItem("nb_user");
      const u = raw ? JSON.parse(raw) : null;
      if (u && (u.org_type === "vendor" || u.role === "vendor_admin")) {
        setState("vendor-blocked");
        return;
      }
    } catch {
      /* ignore malformed stored user; API remains the authority */
    }
    load(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const validate = (): boolean => {
    const e: Record<string, string> = {};
    if (form.business_email.trim() && !EMAIL_RE.test(form.business_email.trim())) {
      e.business_email = "Enter a valid business email address";
    }
    if (form.pincode.trim() && !PIN_RE.test(form.pincode.trim())) {
      e.pincode = "PIN code must be 6 digits";
    }
    const gstin = form.gstin.trim().toUpperCase().replace(/\s+/g, "");
    if (gstin && !GSTIN_RE.test(gstin)) {
      e.gstin = "Enter a valid 15-character GSTIN, or leave blank";
    }
    setFieldErrors(e);
    return Object.keys(e).length === 0;
  };

  const handleSave = async (ev: React.FormEvent) => {
    ev.preventDefault();
    setSaveError(null);
    setSaved(false);
    if (!validate()) return;
    if (saving) return; // prevent duplicate submissions
    setSaving(true);
    try {
      const creating = state === "not-found";
      const r = await request("/builders/me", token, { method: creating ? "POST" : "PATCH", body: form });
      if (r.status === 401) {
        setState("session-expired");
        return;
      }
      if (r.status === 403) {
        setState("forbidden");
        return;
      }
      if (r.status === 404) {
        setState("not-found");
        return;
      }
      if (!r.ok) {
        // Preserve unsaved form values: form state is intentionally not reset.
        setSaveError(typeof r.detail === "string" ? r.detail : "Could not save profile. Please try again.");
        return;
      }
      setForm(fromProfile(r.data)); // refresh from persisted response
      setState("ready");
      setSaved(true);
    } catch {
      setSaveError("Network error while saving. Your entries are preserved — please retry.");
    } finally {
      setSaving(false);
    }
  };

  const signInLink = (
    <Link
      href="/auth?role=builder&mode=login&next=%2Fportal%2Fbuilder%2Fprofile"
      className="inline-block w-full py-3 bg-[#B94D24] hover:bg-[#7D301A] text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
    >
      Sign In as Builder →
    </Link>
  );

  return (
    <div className="portal-shell min-h-screen font-sans selection:bg-[#FEF7EC] selection:text-[#2C2624] pb-16">
      <div className="bg-white border-b-4 border-[#2C2624] px-4 sm:px-8 py-3">
        <div className="max-w-3xl mx-auto flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <span className="bg-[#B94D24] text-white font-black px-3 py-1 border-2 border-[#2C2624] uppercase text-xs tracking-wider shadow-[2px_2px_0px_#2C2624]">
              BUILDER PORTAL
            </span>
            <span className="text-xs font-black uppercase tracking-tight text-[#2C2624]">Business Profile</span>
          </div>
          <Link
            href="/portal/builder"
            className="px-3 py-1.5 text-xs font-black uppercase border-2 border-[#2C2624] bg-white text-[#2C2624] hover:bg-[#B94D24] hover:text-white transition"
          >
            ← Dashboard
          </Link>
        </div>
      </div>

      <main className="max-w-3xl mx-auto px-4 sm:px-8 pt-8">
        {state === "loading" && (
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-10 text-center">
            <p className="text-sm font-black uppercase text-[#2C2624]">Loading business profile…</p>
          </div>
        )}

        {state === "no-token" && (
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-8 space-y-4 text-center">
            <h2 className="text-2xl font-black uppercase text-[#2C2624]">Sign In Required</h2>
            <p className="text-xs font-bold text-[#2C2624]/80">Sign in to view and update your builder business profile.</p>
            <div className="space-y-3 max-w-sm mx-auto">{signInLink}</div>
          </div>
        )}

        {state === "session-expired" && (
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-8 space-y-4 text-center">
            <h2 className="text-2xl font-black uppercase text-[#7D301A]">Session Expired</h2>
            <p className="text-xs font-bold text-[#2C2624]/80">Your session is no longer valid. Please sign in again to manage your profile.</p>
            <div className="space-y-3 max-w-sm mx-auto">{signInLink}</div>
          </div>
        )}

        {state === "forbidden" && (
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-8 space-y-3 text-center">
            <h2 className="text-2xl font-black uppercase text-[#7D301A]">Builder Account Required</h2>
            <p className="text-xs font-bold text-[#2C2624]/80">
              This business profile belongs to builder organizations. Vendor/supplier accounts use the Vendor Portal.
            </p>
            <Link href="/portal/vendor" className="inline-block px-4 py-2 bg-[#2C2624] text-white font-black text-xs uppercase border-2 border-[#2C2624]">
              Go to Vendor Portal
            </Link>
          </div>
        )}

        {state === "vendor-blocked" && (
          <div className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-8 space-y-3 text-center">
            <h2 className="text-2xl font-black uppercase text-[#7D301A]">Vendor Account Detected</h2>
            <p className="text-xs font-bold text-[#2C2624]/80">Supplier profiles are managed in the Vendor Portal, not the builder profile.</p>
            <Link href="/portal/vendor" className="inline-block px-4 py-2 bg-[#2C2624] text-white font-black text-xs uppercase border-2 border-[#2C2624]">
              Go to Vendor Portal
            </Link>
          </div>
        )}

        {state === "load-error" && (
          <div className="bg-white border-4 border-[#7D301A] shadow-[4px_4px_0px_#2C2624] p-8 space-y-4 text-center">
            <h2 className="text-xl font-black uppercase text-[#7D301A]">Could Not Load Profile</h2>
            <p className="text-xs font-bold text-[#2C2624]/80">{loadMessage || "Please try again."}</p>
            <button onClick={() => token && load(token)} className="px-4 py-2 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624]">
              Retry
            </button>
          </div>
        )}

        {(state === "ready" || state === "not-found") && (
          <form onSubmit={handleSave} className="space-y-6">
            {state === "not-found" && (
              <div role="status" className="bg-[#FFE1C3] border-2 border-[#2C2624] p-4 text-sm font-bold">
                <h2 className="font-black uppercase">Set up your business profile</h2>
                <p className="mt-1">Your account is already signed in. Enter the details you want to use for procurement, then save. All fields are optional and you can edit them later.</p>
              </div>
            )}
            {saved && (
              <div role="status" className="bg-[#FFE1C3] border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] px-4 py-2.5 text-xs font-black uppercase text-[#2C2624]">
                ✓ Business profile saved
              </div>
            )}
            {saveError && (
              <div role="alert" className="bg-[#FEF7EC] border-2 border-[#7D301A] px-4 py-2.5 text-xs font-black text-[#7D301A]">
                ⚠ {saveError} Your entries have been preserved.
              </div>
            )}

            <section className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-5">
              <h2 className="text-sm font-black uppercase tracking-wider border-b-2 border-[#2C2624] pb-2">Business Information</h2>
              <Field label="Legal / Business Name">
                <input className={inputCls} value={form.legal_name} onChange={(e) => set("legal_name", e.target.value)} placeholder="Registered business name" />
              </Field>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="Contact Person">
                  <input className={inputCls} value={form.contact_person} onChange={(e) => set("contact_person", e.target.value)} />
                </Field>
                <Field label="Business Phone">
                  <input className={inputCls} type="tel" value={form.business_phone} onChange={(e) => set("business_phone", e.target.value)} placeholder="Public business line" />
                </Field>
              </div>
              <Field label="Business Email" error={fieldErrors.business_email}>
                <input className={inputCls} type="email" value={form.business_email} onChange={(e) => set("business_email", e.target.value)} placeholder="business@company.com" />
              </Field>
            </section>

            <section className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-5">
              <h2 className="text-sm font-black uppercase tracking-wider border-b-2 border-[#2C2624] pb-2">Business Address</h2>
              <Field label="Address">
                <input className={inputCls} value={form.address} onChange={(e) => set("address", e.target.value)} placeholder="Plot, street, area" />
              </Field>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="Town / City"><input className={inputCls} value={form.town} onChange={(e) => set("town", e.target.value)} /></Field>
                <Field label="District"><input className={inputCls} value={form.district} onChange={(e) => set("district", e.target.value)} /></Field>
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="State"><input className={inputCls} value={form.state} onChange={(e) => set("state", e.target.value)} /></Field>
                <Field label="PIN Code" error={fieldErrors.pincode}>
                  <input className={inputCls} inputMode="numeric" value={form.pincode} onChange={(e) => set("pincode", e.target.value)} placeholder="6-digit PIN" />
                </Field>
              </div>
            </section>

            <section className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-5">
              <h2 className="text-sm font-black uppercase tracking-wider border-b-2 border-[#2C2624] pb-2">Tax Information</h2>
              <Field label="GSTIN" error={fieldErrors.gstin}>
                <input className={`${inputCls} uppercase`} value={form.gstin} onChange={(e) => set("gstin", e.target.value.toUpperCase())} placeholder="15-character GSTIN (optional)" />
              </Field>
            </section>

            <section className="bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-6 sm:p-8 space-y-5">
              <h2 className="text-sm font-black uppercase tracking-wider border-b-2 border-[#2C2624] pb-2">WhatsApp Preferences</h2>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                <Field label="WhatsApp Number">
                  <input className={inputCls} type="tel" value={form.whatsapp_number} onChange={(e) => set("whatsapp_number", e.target.value)} placeholder="WhatsApp business number" />
                </Field>
              </div>
              <label className="flex items-start gap-2 text-xs font-bold text-[#2C2624] cursor-pointer">
                <input
                  type="checkbox"
                  checked={form.whatsapp_opt_in}
                  onChange={(e) => set("whatsapp_opt_in", e.target.checked)}
                  className="mt-0.5 w-4 h-4 accent-[#B94D24]"
                />
                <span>
                  Enable WhatsApp business notifications. Checking this box is my explicit consent to receive WhatsApp communication from Connect and Builds on the number provided. Consent is optional and is not required to use the portal.
                </span>
              </label>
            </section>

            <div className="flex flex-wrap items-center gap-3">
              <button
                type="submit"
                disabled={saving}
                className="px-6 py-3 bg-[#B94D24] hover:bg-[#7D301A] disabled:opacity-60 text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition"
              >
                {saving ? "Saving…" : state === "not-found" ? "Create Business Profile" : "Save Business Profile"}
              </button>
              <Link href="/portal/builder" className="px-4 py-3 bg-white text-[#2C2624] font-black text-xs uppercase border-2 border-[#2C2624] hover:bg-[#FEF7EC]">
                Cancel
              </Link>
            </div>
          </form>
        )}
      </main>
    </div>
  );
}
