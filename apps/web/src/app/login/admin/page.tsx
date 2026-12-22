"use client";

import React, { useState } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import ConnectAndBuildsLogo from "@/components/brand/ConnectAndBuildsLogo";
import { fetchApi } from "@/lib/api";

export default function AdminLoginPage() {
  const router = useRouter();
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [loginError, setLoginError] = useState<string | null>(null);
  const [isSubmitting, setIsSubmitting] = useState(false);

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    setLoginError(null);

    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!email.trim()) {
      setLoginError("Enter the platform administrator email address.");
      return;
    }
    if (!emailRe.test(email.trim())) {
      setLoginError("Sign in with the admin email address (e.g. admin@company.com). A bare username is not recognised.");
      return;
    }
    if (!password) {
      setLoginError("Enter the admin password.");
      return;
    }

    setIsSubmitting(true);
    try {
      const formData = new URLSearchParams();
      formData.append("username", email.trim());
      formData.append("password", password);

      const res = await fetchApi<any>("/auth/login", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: formData.toString(),
      });

      if (res.role !== "admin") {
        localStorage.removeItem("nb_token");
        localStorage.removeItem("nb_user");
        throw new Error("Access denied: this sign-in is strictly reserved for authorized platform administrators.");
      }

      localStorage.setItem("nb_token", res.access_token);
      localStorage.setItem("nb_user", JSON.stringify(res));
      router.replace("/admin");
    } catch (err: any) {
      localStorage.removeItem("nb_token");
      localStorage.removeItem("nb_user");
      setLoginError(err?.message || "Admin authentication failed");
    } finally {
      setIsSubmitting(false);
    }
  };

  return (
    <div className="mx-auto flex min-h-[70vh] w-full max-w-md items-center px-4 py-16">
      <div className="w-full border-4 border-[#2C2624] bg-white p-6 shadow-[4px_4px_0px_#2C2624] sm:p-8">
        <div className="mb-6 flex flex-col items-center text-center">
          <ConnectAndBuildsLogo size="md" variant="onLight" showTagline={false} />
          <span className="mt-5 inline-block border border-[#2C2624] bg-[#2C2624] px-2.5 py-1 text-xs font-black uppercase tracking-wider text-white">
            Restricted Access
          </span>
          <h1 className="mt-3 text-2xl font-black uppercase tracking-tight text-[#2C2624]">
            Admin Sign In
          </h1>
          <p className="mt-1 text-xs font-bold text-[#2C2624]/70">
            Authorized platform administrators only.
          </p>
        </div>

        {loginError && (
          <div role="alert" className="mb-4 border-2 border-[#2C2624] bg-[#FFE1C3] p-3 text-xs font-black text-[#7D301A]">
            ⚠️ {loginError}
          </div>
        )}

        <form onSubmit={handleSubmit} noValidate className="space-y-4">
          <div>
            <label htmlFor="admin-email" className="mb-1 block text-xs font-black uppercase tracking-wider text-[#2C2624]">
              Admin Email Address
            </label>
            <input
              id="admin-email"
              type="email"
              required
              autoComplete="username"
              value={email}
              onChange={(event) => setEmail(event.target.value)}
              placeholder="Admin email address"
              className="w-full border-2 border-[#2C2624] bg-white p-2.5 text-xs font-bold text-[#2C2624] shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
            />
          </div>

          <div>
            <label htmlFor="admin-password" className="mb-1 block text-xs font-black uppercase tracking-wider text-[#2C2624]">
              Password
            </label>
            <input
              id="admin-password"
              type="password"
              required
              autoComplete="current-password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              placeholder="Enter your password"
              className="w-full border-2 border-[#2C2624] bg-white p-2.5 text-xs font-bold text-[#2C2624] shadow-[2px_2px_0px_#2C2624] focus:outline-none focus:ring-2 focus:ring-[#B94D24]"
            />
          </div>

          <button
            type="submit"
            disabled={isSubmitting}
            className="w-full border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2.5 text-xs font-black uppercase tracking-wider text-white shadow-[3px_3px_0px_#2C2624] transition hover:bg-[#7D301A] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none disabled:cursor-not-allowed disabled:opacity-60"
          >
            {isSubmitting ? "Authenticating…" : "Sign In to Admin Console →"}
          </button>
        </form>

        <p className="mt-5 text-center text-[11px] font-bold text-[#2C2624]/60">
          Builder or Vendor?{" "}
          <Link href="/auth?mode=login" className="font-black uppercase text-[#B94D24] underline underline-offset-4 hover:text-[#7D301A]">
            Use portal sign-in
          </Link>
        </p>
      </div>
    </div>
  );
}
