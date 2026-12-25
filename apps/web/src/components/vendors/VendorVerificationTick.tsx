import React from "react";

export function isVendorDisplayVerified(v: any): boolean {
  return Boolean(v?.display_verified ?? (v?.business_verified || v?.is_verified || v?.vendor_is_verified || v?.phone_confirmed_by_builder || v?.phone_confirmed_by_vendor || v?.verification_status === "verified"));
}

export function VendorVerificationTick({ verified }: { verified: boolean }) {
  if (!verified) return null;
  return <span role="img" aria-label="Verified vendor" title="Verified vendor contact or approved business" className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-green-700 text-[11px] font-bold leading-none text-white">{String.fromCharCode(10003)}</span>;
}
