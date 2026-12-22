"use client";

import { useEffect } from "react";
import { useRouter } from "next/navigation";

export default function GoogleCompletePage() {
  const router = useRouter();

  useEffect(() => {
    let cancelled = false;
    async function complete() {
      try {
        const params = new URLSearchParams(window.location.search);
        const code = params.get("code");
        const nextPath = params.get("next");
        if (!code) {
          router.replace("/auth?error=google_missing");
          return;
        }
        const res = await fetch("/api/v1/auth/handoff/consume", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code }),
          cache: "no-store",
          credentials: "same-origin",
        });
        if (!res.ok) {
          router.replace("/auth?error=google_handoff_invalid");
          return;
        }
        const data = await res.json();
        if (!data?.access_token || !data?.role) {
          router.replace("/auth?error=google_handoff_invalid");
          return;
        }
        if (cancelled) return;
        localStorage.setItem("nb_token", data.access_token);
        localStorage.setItem(
          "nb_user",
          JSON.stringify({
            user_id: data.user_id,
            email: data.email,
            full_name: data.full_name,
            role: data.role,
            org_id: data.org_id,
            org_name: data.org_name,
            org_type: data.org_type,
          })
        );
        const safeNext =
          nextPath &&
          nextPath.startsWith("/") &&
          !nextPath.startsWith("//") &&
          !nextPath.includes("\\")
            ? nextPath
            : "";
        if (safeNext && safeNext !== "/admin" && safeNext !== "/portal/admin") {
          router.replace(safeNext);
        } else if (data.role === "admin") {
          router.replace("/admin");
        } else if (data.org_type === "vendor") {
          router.replace("/portal/vendor");
        } else {
          router.replace("/portal/builder");
        }
      } catch {
        router.replace("/auth?error=google_handoff_invalid");
      }
    }
    complete();
    return () => {
      cancelled = true;
    };
  }, [router]);

  return (
    <div className="min-h-screen bg-[#FEF7EC] flex items-center justify-center p-6">
      <div className="border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_#2C2624] font-black uppercase tracking-wider text-[#2C2624]">
        Completing Google sign-in...
      </div>
    </div>
  );
}
