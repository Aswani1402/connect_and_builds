// PostgreSQL stores created_at as naive UTC and deadlines as timestamptz.
// Keep microseconds and explicit offsets, including PostgreSQL's short +00.
function timestamp(value: string | Date | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const iso = value.replace(" ", "T").replace(/([+-]\d{2})$/, "$1:00");
  return /(?:Z|[+-]\d{2}:\d{2})$/i.test(iso) ? iso : iso + "Z";
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
function dateOnly(value: unknown): string | null {
  if (value == null || value === "") return null;
  const date = value instanceof Date ? value.toISOString().slice(0, 10) : String(value).slice(0, 10);
  const ms = Date.parse(date + "T00:00:00Z");
  if (!DATE_ONLY.test(date) || !Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 10) !== date) {
    throw new Error("Enter a valid date in YYYY-MM-DD format.");
  }
  return date;
}

type RfqTiming = {
  created_at?: string | Date;
  collection_deadline?: string | Date | null;
  collection_original_deadline?: string | Date | null;
  submission_closes_at?: string | Date | null;
  submission_deadline?: string | Date | null;
};

// Old RFQs used inclusive UTC dates. Keep that meaning; do not interpret the
// comparison window (which can be just 60 minutes) as a submission deadline.
export function rfqSubmissionClosesAt(rfq: RfqTiming | null): string | null {
  if (!rfq) return null;
  const exact = timestamp(rfq.submission_closes_at);
  // Canonical UTC millisecond precision makes PG JSON create payloads and
  // pg Date reads/replays byte-identical. Database guards retain exact precision.
  if (exact) {
    const ms = Date.parse(exact);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  }
  if (rfq.submission_deadline) {
    try {
      const d = dateOnly(rfq.submission_deadline);
      if (d) return new Date(Date.parse(d + "T00:00:00Z") + DAY_MS).toISOString();
    } catch { return null; }
  }
  const created = timestamp(rfq.created_at);
  const ms = created ? Date.parse(created) : NaN;
  return Number.isFinite(ms) ? new Date(ms + DAY_MS).toISOString() : null;
}

// Return the authoritative timestamp from new inputs. Legacy DATE requests keep
// inclusive UTC behavior and are not reinterpreted as a time-of-day preference.
export function resolveRfqSubmissionClosesAt(
  input: { submission_hours?: unknown; submission_closes_at?: unknown; submission_deadline?: unknown },
  deliveryDate?: unknown,
  now = Date.now()
): string {
  const fields = [input.submission_hours, input.submission_closes_at, input.submission_deadline]
    .filter(v => v !== undefined && v !== null && v !== "");
  if (fields.length > 1) throw new Error("Choose only one quotation closing time (24/48 hours, custom timestamp or legacy date).");
  const legacy = dateOnly(input.submission_deadline);
  let end: number;
  if (legacy) {
    end = Date.parse(legacy + "T00:00:00Z") + DAY_MS;
  } else {
    const delivery = dateOnly(deliveryDate);
    // The required delivery date is inclusive in India, not server local time.
    const cap = delivery ? Date.parse(delivery + "T00:00:00+05:30") + DAY_MS : Infinity;
    if (input.submission_closes_at != null && input.submission_closes_at !== "") {
      const raw = input.submission_closes_at;
      if (typeof raw !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/i.test(raw))
        throw new Error("Custom closing time must include its timezone.");
      dateOnly(raw);
      end = Date.parse(raw);
      if (end > cap) throw new Error("Quotation closing time must be on or before the required delivery date.");
    } else {
      const hours = input.submission_hours ?? 24;
      if (hours !== 24 && hours !== 48) throw new Error("Choose 24 or 48 hours, or enter a custom closing time.");
      end = now + Number(hours) * 3600000;
      if (hours === 48 && end > cap) throw new Error("48 hours exceeds the required delivery date. Choose 24 hours or a custom closing time.");
      end = Math.min(end, cap);
    }
  }
  if (!Number.isFinite(end) || end <= now) throw new Error("Quotation closing time must be in the future. Check the required delivery date.");
  return new Date(end).toISOString();
}

export function collectionFields(rfq: RfqTiming | null) {
  return {
    collection_started_at: rfq?.collection_deadline ? timestamp(rfq.created_at) : null,
    collection_deadline: timestamp(rfq?.collection_deadline),
    collection_original_deadline: timestamp(rfq?.collection_original_deadline),
    submission_closes_at: rfqSubmissionClosesAt(rfq),
  };
}
