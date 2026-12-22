"use client";

import React, { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

interface SignInSelectionModalProps {
  isOpen: boolean;
  onClose: () => void;
  promptMessage?: string;
  nextPath?: string;
}

export default function SignInSelectionModal({
  isOpen,
  onClose,
  promptMessage,
  nextPath,
}: SignInSelectionModalProps) {
  const router = useRouter();

  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!isOpen) return;
    const previousFocus = document.activeElement as HTMLElement | null;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    closeRef.current?.focus();
    function handleKey(event: KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        onCloseRef.current();
      } else if (event.key === "Tab") {
        const items = dialogRef.current?.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex="0"]');
        if (!items?.length) return;
        const first = items[0], last = items[items.length - 1];
        const outside = !dialogRef.current?.contains(document.activeElement);
        if (event.shiftKey && (document.activeElement === first || outside)) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && (document.activeElement === last || outside)) {
          event.preventDefault();
          first.focus();
        }
      }
    }
    document.addEventListener("keydown", handleKey);
    return () => {
      document.removeEventListener("keydown", handleKey);
      document.body.style.overflow = previousOverflow;
      previousFocus?.focus();
    };
  }, [isOpen]);

  if (!isOpen) return null;

  const navigateToAuth = (role: "builder" | "vendor", mode: "login" | "register") => {
    onClose();
    const nextQuery = role === "builder" && nextPath ? `&next=${encodeURIComponent(nextPath)}` : "";
    router.push(`/auth?role=${role}&mode=${mode}${nextQuery}`);
  };

  return (
    <div className="fixed inset-0 z-[100] flex items-center justify-center p-3 sm:p-4 bg-[#2C2624]/60 animate-in fade-in duration-150" onClick={onClose}>
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-labelledby="sign-in-selection-title"
        className="relative w-full max-w-2xl max-h-[calc(100dvh-1.5rem)] overflow-y-auto overscroll-contain bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-4 pt-12 sm:p-8"
        onClick={(e) => e.stopPropagation()}
      >
        {/* Close Button */}
        <button
          ref={closeRef}
          type="button"
          onClick={onClose}
          aria-label="Close sign-in modal"
          className="absolute top-4 right-4 w-9 h-9 flex items-center justify-center bg-white border-2 border-[#2C2624] font-black text-[#2C2624] hover:bg-[#2C2624] hover:text-white transition shadow-[2px_2px_0px_#2C2624]"
        >
          ✕
        </button>

        {/* Modal Header */}
        <div className="text-center mb-6">
          <div className="inline-block bg-[#B94D24] text-white px-3 py-1 text-xs font-black uppercase tracking-wider border-2 border-[#2C2624] mb-2 shadow-[2px_2px_0px_#2C2624]">
            ACCOUNT SELECTION
          </div>
          <h2 id="sign-in-selection-title" className="text-2xl sm:text-3xl font-black uppercase tracking-tight text-[#2C2624]">
            How would you like to sign in?
          </h2>
          {promptMessage ? (
            <div className="mt-2 p-2 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-black text-[#7D301A] inline-block">
              🔒 {promptMessage}
            </div>
          ) : (
            <p className="mt-2 text-xs sm:text-sm font-bold text-[#2C2624]">
              Select your role to access your dedicated procurement or supplier workspace
            </p>
          )}
        </div>

        {/* Dual Cards */}
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-6 my-6">
          {/* BUILDER CARD */}
          <div className="bg-white border-4 border-[#2C2624] p-5 shadow-[4px_4px_0px_#2C2624] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[2px_2px_0px_#2C2624] transition flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-3">
                <span className="bg-[#B94D24] text-white text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] shadow-[1px_1px_0px_#2C2624]">
                  BUYER / BUILDER
                </span>
                <span className="text-2xl">🏗️</span>
              </div>
              <h3 className="text-lg font-black uppercase text-[#2C2624] mb-1">
                Builder & Developer
              </h3>
              <p className="text-xs font-bold text-[#2C2624] leading-relaxed mb-4">
                For contractors, civil engineers, architects, and project managers procuring construction materials and services.
              </p>
              <ul className="text-[11px] font-bold text-[#2C2624] space-y-1 mb-5">
                <li>✓ Post purchase requirements</li>
                <li>✓ Dispatch RFQs to local suppliers</li>
                <li>✓ Compare side-by-side quotes in integer paise</li>
                <li>✓ Issue binding digital Purchase Orders</li>
              </ul>
            </div>

            <div className="space-y-2 pt-2 border-t-2 border-[#2C2624]">
              <button
                onClick={() => navigateToAuth("builder", "login")}
                className="w-full py-2.5 px-4 bg-[#B94D24] hover:bg-[#7D301A] text-white font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition"
              >
                Sign In as Builder →
              </button>
              <button
                onClick={() => navigateToAuth("builder", "register")}
                className="w-full py-2 px-4 bg-white hover:bg-[#FEF7EC] text-[#2C2624] font-black text-[11px] uppercase tracking-wider border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition"
              >
                New Builder? Register
              </button>
            </div>
          </div>

          {/* VENDOR CARD */}
          <div className="bg-white border-4 border-[#2C2624] p-5 shadow-[4px_4px_0px_#2C2624] hover:translate-x-[2px] hover:translate-y-[2px] hover:shadow-[2px_2px_0px_#2C2624] transition flex flex-col justify-between">
            <div>
              <div className="flex items-center justify-between mb-3">
                <span className="bg-[#FFE1C3] text-[#2C2624] text-[10px] font-black uppercase px-2 py-0.5 border border-[#2C2624] shadow-[1px_1px_0px_#2C2624]">
                  SUPPLIER / VENDOR
                </span>
                <span className="text-2xl">🚛</span>
              </div>
              <h3 className="text-lg font-black uppercase text-[#2C2624] mb-1">
                Material & Service Supplier
              </h3>
              <p className="text-xs font-bold text-[#2C2624] leading-relaxed mb-4">
                For brickyards, steel merchants, quarries, cement dealers, hardware stores, and heavy machinery/rental contractors.
              </p>
              <ul className="text-[11px] font-bold text-[#2C2624] space-y-1 mb-5">
                <li>✓ Receive incoming buyer quotation requests</li>
                <li>✓ Submit official GST quotes</li>
                <li>✓ Claim and verify business profile</li>
                <li>✓ Confirm digital purchase orders</li>
              </ul>
            </div>

            <div className="space-y-2 pt-2 border-t-2 border-[#2C2624]">
              <button
                onClick={() => navigateToAuth("vendor", "login")}
                className="w-full py-2.5 px-4 bg-[#FFE1C3] hover:bg-[#FFE1C3] text-[#2C2624] font-black text-xs uppercase tracking-wider border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] active:translate-x-[1px] active:translate-y-[1px] active:shadow-none transition"
              >
                Sign In as Vendor →
              </button>
              <button
                onClick={() => navigateToAuth("vendor", "register")}
                className="w-full py-2 px-4 bg-white hover:bg-[#FEF7EC] text-[#2C2624] font-black text-[11px] uppercase tracking-wider border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition"
              >
                New Vendor? Register
              </button>
            </div>
          </div>
        </div>

        {/* Footer info */}
        <div className="text-center pt-2 text-[11px] font-bold text-[#2C2624]">
          Official Google OAuth and secure password authentication supported.
        </div>
      </div>
    </div>
  );
}
