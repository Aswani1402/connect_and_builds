"use client";

import { useEffect, useState, type FormEvent } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";

const inputClass = "w-full border-2 border-[#2C2624] p-2 text-sm";
const buttonClass = "border-2 border-[#2C2624] px-4 py-2 text-xs font-black uppercase";

export default function AdminSecurityPage() {
  const router = useRouter();
  const [token, setToken] = useState("");
  const [ready, setReady] = useState(false);
  const [mode, setMode] = useState<"change_password" | "revoke_sessions">("change_password");
  const [current, setCurrent] = useState("");
  const [next, setNext] = useState("");
  const [confirm, setConfirm] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    const stored = localStorage.getItem("nb_token") || "";
    if (!stored) { router.replace("/login/admin"); return; }
    let cancelled = false;
    fetch("/api/v1/auth/me", { cache: "no-store", headers: { Authorization: `Bearer ${stored}` } })
      .then(async (res) => {
        const profile = await res.json();
        if (!res.ok || profile.role !== "admin" || profile.org_type !== "admin") {
          if (!cancelled) router.replace("/login/admin");
          return;
        }
        if (!cancelled) { setToken(stored); setReady(true); }
      })
      .catch(() => { if (!cancelled) setError("Unable to verify your session. Refresh and try again."); });
    return () => { cancelled = true; };
  }, [router]);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    setError("");
    if (mode === "change_password" && (next.length < 12 || next.length > 128 || next !== confirm)) {
      setError("Choose a 12–128 character password and confirm it correctly.");
      return;
    }
    if (!current) { setError("Enter your current password."); return; }
    setBusy(true);
    try {
      const res = await fetch("/api/v1/admin/security", {
        method: "POST",
        cache: "no-store",
        headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
        body: JSON.stringify({
          action: mode,
          current_password: current,
          ...(mode === "change_password" ? { new_password: next } : {}),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.detail || "Security action failed.");
      localStorage.removeItem("nb_token");
      localStorage.removeItem("nb_user");
      router.replace("/login/admin");
    } catch (err: any) {
      setError(err.message || "Security action failed.");
    } finally {
      setCurrent(""); setNext(""); setConfirm(""); setBusy(false);
    }
  }

  if (!ready) return <main className="mx-auto max-w-xl p-6 text-sm font-bold">{error || "Checking administrator session…"}</main>;
  return (
    <main className="mx-auto max-w-xl p-6 space-y-4">
      <Link href="/admin" className="text-xs font-black uppercase underline">← Back to admin console</Link>
      <section className="bg-white border-4 border-[#2C2624] p-5 space-y-4 shadow-[4px_4px_0px_#2C2624]">
        <h1 className="text-xl font-black uppercase">Admin account security</h1>
        <p className="text-sm">Manage your own password and revoke existing sign-ins. Both actions require your current password and sign you out on every device.</p>
        <div className="flex flex-wrap gap-2">
          <button type="button" className={buttonClass + (mode === "change_password" ? " bg-[#2C2624] text-white" : "")} disabled={busy} onClick={() => { setMode("change_password"); setError(""); setCurrent(""); setNext(""); setConfirm(""); }}>Change password</button>
          <button type="button" className={buttonClass + (mode === "revoke_sessions" ? " bg-[#2C2624] text-white" : "")} disabled={busy} onClick={() => { setMode("revoke_sessions"); setError(""); setCurrent(""); setNext(""); setConfirm(""); }}>Sign out all devices</button>
        </div>
        {error && <p role="alert" className="font-bold text-[#7D301A]">{error}</p>}
        <form onSubmit={submit} className="space-y-3">
          <label className="block text-sm font-bold">Current password
            <input type="password" required maxLength={1024} autoComplete="current-password" value={current} onChange={(e) => setCurrent(e.target.value)} className={inputClass} disabled={busy} />
          </label>
          {mode === "change_password" && <>
            <label className="block text-sm font-bold">New password (12–128 characters)
              <input type="password" required minLength={12} maxLength={128} autoComplete="new-password" value={next} onChange={(e) => setNext(e.target.value)} className={inputClass} disabled={busy} />
            </label>
            <label className="block text-sm font-bold">Confirm new password
              <input type="password" required maxLength={128} autoComplete="new-password" value={confirm} onChange={(e) => setConfirm(e.target.value)} className={inputClass} disabled={busy} />
            </label>
          </>}
          <button type="submit" disabled={busy} className={buttonClass + " bg-[#B94D24] text-white"}>{busy ? "Working…" : mode === "change_password" ? "Change password & sign out all devices" : "Confirm sign out all devices"}</button>
        </form>
        <p className="text-xs text-[#2C2624]/70">Forgot your password? Ask the authorized platform operator to recover your account securely. Recovery links and two-factor authentication are not yet configured.</p>
      </section>
    </main>
  );
}
