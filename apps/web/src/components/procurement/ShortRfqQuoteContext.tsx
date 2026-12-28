"use client";

import { createContext } from "react";

// The compact capability is passed directly into the existing quote form;
// neither a redirect nor a long JWT needs to appear in the browser URL.
export const ShortRfqQuoteContext = createContext<{rfqId: string; code: string} | null>(null);
