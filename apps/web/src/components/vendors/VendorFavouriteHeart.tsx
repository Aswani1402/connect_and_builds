import React from "react";
import { Heart } from "lucide-react";

/** Public verification overrides the private favourite highlight. */
export function vendorCardTone(verified: boolean, favourite: boolean): string {
  if (verified) return "bg-[#F2FAF2] border-[#2E7D32]";
  if (favourite) return "bg-rose-50 border-rose-500";
  return "bg-white border-[#2C2624]";
}

export function VendorFavouriteHeart({ saved }: { saved: boolean }) {
  return <Heart aria-hidden="true" className={saved ? "h-5 w-5 text-rose-600" : "h-5 w-5 text-[#2C2624]"} fill={saved ? "currentColor" : "none"} strokeWidth={2.25} />;
}
