// Submission status is independent of the 15/30/45/60-minute comparison schedule.
// Legacy date-only deadlines were inclusive UTC calendar dates.
type RfqHistoryRecord = {
  status?: unknown;
  submission_closes_at?: string | Date | null;
  submission_deadline?: string | Date | null;
  rfq_number?: string | null;
  title?: string | null;
  requirement_code?: string | null;
  project_name?: string | null;
};

export const RFQ_OPEN_STATUSES = new Set(["open", "issued", "active", "submitted"]);
export type RfqHistoryFilter = "all" | "active" | "history";

export function isRfqOpenStatus(status: unknown): boolean {
  return RFQ_OPEN_STATUSES.has(String(status ?? "").trim().toLowerCase());
}

export function rfqSubmissionTimestamp(rfq: RfqHistoryRecord): number | null {
  if (rfq.submission_closes_at) {
    const precise = rfq.submission_closes_at instanceof Date ? rfq.submission_closes_at.getTime() : Date.parse(rfq.submission_closes_at);
    if (Number.isFinite(precise)) return precise;
  }
  if (!rfq.submission_deadline) return null;
  const legacy = rfq.submission_deadline instanceof Date
    ? rfq.submission_deadline.toISOString()
    : rfq.submission_deadline;
  // submission_deadline is the legacy SQL DATE column, not a timestamp.
  const day = /^\d{4}-\d{2}-\d{2}/.exec(legacy)?.[0];
  const midnight = day ? Date.parse(day + "T00:00:00Z") : NaN;
  return Number.isFinite(midnight) ? midnight + 86400000 : null;
}

export function isRfqSubmissionOpen(rfq: RfqHistoryRecord | null | undefined, now = Date.now()): boolean {
  if (!rfq || !isRfqOpenStatus(rfq.status)) return false;
  const end = rfqSubmissionTimestamp(rfq);
  return end === null || now < end;
}

export function rfqDisplayStatus(rfq: RfqHistoryRecord, now = Date.now()): string {
  if (!isRfqOpenStatus(rfq.status)) return String(rfq.status || "inactive").replace(/_/g, " ");
  return isRfqSubmissionOpen(rfq, now) ? String(rfq.status) : "Submission ended";
}

export function filterRfqHistory<T extends RfqHistoryRecord>(
  records: T[], filter: RfqHistoryFilter, query: string, now = Date.now(),
): T[] {
  const q = query.trim().toLowerCase();
  return records.filter((rfq) => {
    const open = isRfqSubmissionOpen(rfq, now);
    return (filter === "all" || (filter === "active" ? open : !open)) &&
      (!q || [rfq.rfq_number, rfq.title, rfq.requirement_code, rfq.project_name]
        .some(value => String(value || "").toLowerCase().includes(q)));
  });
}

export function formatRfqTime(value?: string | number | Date | null): string {
  if (value == null) return "Not recorded";
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) return "Not recorded";
  return date.toLocaleString("en-IN", {
    day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
    timeZone: "Asia/Kolkata", timeZoneName: "short",
  });
}
