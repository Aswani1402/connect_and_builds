"use client";

import { resolveRfqSubmissionClosesAt } from "@/lib/rfq-collection";

export type RfqSubmissionTiming = "24" | "48" | "custom";

export function submissionTimingPayload(mode: RfqSubmissionTiming, customIst: string) {
  if (mode === "custom") {
    if (!customIst) throw new Error("Select a quotation closing date and time.");
    return { submission_closes_at: customIst + "+05:30" };
  }
  return { submission_hours: Number(mode) };
}

export function submissionTimingLabel(mode: RfqSubmissionTiming, customIst: string) {
  return mode === "custom" ? (customIst.replace("T", " ") + " IST") : mode + " hours from RFQ creation";
}

export function validateSubmissionTiming(mode: RfqSubmissionTiming, customIst: string, deliveryDate?: string | null) {
  return resolveRfqSubmissionClosesAt(submissionTimingPayload(mode, customIst), deliveryDate);
}

export default function RfqSubmissionTimingControl({
  mode, onMode, customIst, onCustomIst, deliveryDate, error, id,
}: {
  mode: RfqSubmissionTiming;
  onMode: (mode: RfqSubmissionTiming) => void;
  customIst: string;
  onCustomIst: (value: string) => void;
  deliveryDate?: string | null;
  error?: string;
  id: string;
}) {
  const css = "w-full bg-white border-3 border-[#2C2624] p-2 font-bold text-xs text-[#2C2624] focus:outline-none focus:border-[#B94D24]";
  const nowIst = new Date(Date.now() + 5.5 * 60 * 60 * 1000).toISOString().slice(0,16);
  const day = deliveryDate?.slice(0,10);
  return <div className="space-y-2">
    <label htmlFor={id} className="block text-xs font-black uppercase tracking-wider text-[#2C2624]">
      Quotation submission window
    </label>
    <select id={id} value={mode} onChange={e => onMode(e.target.value as RfqSubmissionTiming)} className={css}>
      <option value="24">24 hours (default)</option>
      <option value="48">48 hours (2 days)</option>
      <option value="custom">Custom closing date and time</option>
    </select>
    {mode === "custom" && <div>
      <label htmlFor={id + "-time"} className="block text-xs font-bold mb-1">Closing date &amp; time (IST)</label>
      <input type="datetime-local" id={id + "-time"} min={nowIst} max={day ? day + "T23:59" : undefined}
        required value={customIst} onChange={e => onCustomIst(e.target.value)} className={css} />
    </div>}
    <p className="text-[11px] leading-relaxed text-[#2C2624]/80">
      Vendors can submit until this deadline, or until the RFQ is awarded, cancelled or closed.
      The default window is capped by the required delivery date. Comparison updates do not close the RFQ.
    </p>
    {error && <p role="alert" className="text-[11px] font-bold text-[#7D301A]">{error}</p>}
  </div>;
}
