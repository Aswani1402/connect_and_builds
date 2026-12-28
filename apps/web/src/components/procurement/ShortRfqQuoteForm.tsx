"use client";

import PublicVendorQuoteFormPage from "@/app/quote/[id]/page";
import { ShortRfqQuoteContext } from "./ShortRfqQuoteContext";

export default function ShortRfqQuoteForm({rfqId, code}: {rfqId: string; code: string}) {
  return <ShortRfqQuoteContext.Provider value={{rfqId, code}}>
    <PublicVendorQuoteFormPage />
  </ShortRfqQuoteContext.Provider>;
}
