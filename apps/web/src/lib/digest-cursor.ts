/**
 * Incremental RFQ digest selection + stable keyset cursor (Stage 5, Part C/D core).
 *
 * Pure domain logic only: no database, HTTP, cron, outbox writes or retry. The
 * existing production TS digest path (`dispatchDueComparisonJobs` /
 * `handleCronDispatch` in `apps/web/src/lib/integrations.ts`) is intended to call
 * `buildIncrementalDigest` when assembling an `rfq.comparison_ready` digest and to
 * persist the returned high-water mark onto `rfq_digest_checkpoints` ONLY after the
 * corresponding `WebhookDelivery` reaches `delivered`. This module deliberately
 * does not advance any checkpoint or send anything; that delivery-gated wiring is
 * the integration step shared with the Python parity dispatcher.
 *
 * Cursor is the stable keyset `(Quote.created_at, Quote.id)`: timestamp primary,
 * quote id tiebreaker. Rows are append-only quotation submissions; exact duplicate
 * retries are blocked at submission (409) and rejected/cancelled/withdrawn quotes
 * are excluded, so an unchanged earlier quote is never re-listed as new.
 */

export const DEFAULT_EXCLUDED_QUOTE_STATUSES: string[] = [
  "rejected",
  "cancelled",
  "withdrawn",
];

export interface DigestQuoteItem {
  requirement_line_item_id?: string | null;
  material_name?: string | null;
  brand?: string | null;
  quantity?: number | string | null;
  unit?: string | null;
  unit_price_paise?: number | string | null;
  tax_rate_bps?: number | string | null;
}

export interface DigestQuoteVendor {
  id: string;
  name?: string | null;
  vendor_source?: string | null;
  vendor_ref?: string | null;
}

export interface DigestQuoteRow {
  id: string;
  rfq_id: string;
  vendor_id: string;
  created_at: string | Date;
  status?: string | null;
  quote_number?: string | null;
  rfq_revision?: number | null;
  subtotal_paise?: number | string | null;
  tax_paise?: number | string | null;
  delivery_paise?: number | string | null;
  total_paise?: number | string | null;
  delivery_timeline?: string | null;
  payment_terms?: string | null;
  valid_until?: string | null;
  notes?: string | null;
  vendor?: DigestQuoteVendor | null;
  external_vendor_ref?: string | null;
  items?: DigestQuoteItem[] | null;
}

export interface DigestCursor {
  created_at: string;
  quote_id: string;
  /** RFQ collection generation this high-water mark belongs to. */
  generation?: number | null;
}

export interface DigestOptions {
  rfqId: string;
  generation?: number | null;
  stage?: string | null;
  /** Checkpoint target time; quotations arriving after it are marked late. */
  checkpointScheduledFor?: string | Date | null;
  excludedStatuses?: string[];
}

export interface DigestQuoteView {
  id: string;
  quote_number: string | null;
  vendor_id: string;
  vendor_name: string | null;
  vendor_source: string;
  vendor_ref: string | null;
  status: string | null;
  rfq_revision: number | null;
  created_at: string | null;
  subtotal_paise: number | null;
  tax_paise: number | null;
  delivery_paise: number | null;
  total_paise: number | null;
  delivery_timeline: string | null;
  payment_terms: string | null;
  valid_until: string | null;
  brand: string | null;
  items: DigestQuoteItem[];
  late: boolean;
  revision: boolean;
  revision_sequence: number;
  revises_quote_id: string | null;
  incomplete: boolean;
}

export interface IncrementalDigest {
  rfq_id: string;
  generation: number | null;
  stage: string | null;
  new_quotes: DigestQuoteView[];
  new_count: number;
  /** All eligible quotations received for this RFQ up to the high-water mark. */
  cumulative_count: number;
  cumulative_vendor_ids: string[];
  high_water_mark: DigestCursor | null;
  cursor_advanced: boolean;
  /** True when an old-generation cursor was ignored and the window restarted. */
  cursor_generation_reset: boolean;
  late_quote_ids: string[];
  revision_quote_ids: string[];
  incomplete_quote_ids: string[];
}

export function toTime(value: string | Date | null | undefined): number {
  if (value === null || value === undefined || value === "") return Number.NaN;
  const t = value instanceof Date ? value.getTime() : Date.parse(String(value));
  return Number.isNaN(t) ? Number.NaN : t;
}

export function toIso(value: string | Date): string | null {
  const t = toTime(value);
  return Number.isNaN(t) ? null : new Date(t).toISOString();
}

function statusExcluded(status: string | null | undefined, excluded: Set<string>): boolean {
  if (!status) return false; // missing status is treated as a normal submitted quote
  return excluded.has(String(status).trim().toLowerCase());
}

function hasRequiredIdentity(q: DigestQuoteRow): boolean {
  return Boolean(q && q.id && q.rfq_id && q.vendor_id && q.created_at);
}

/** Deterministic keyset comparator: (created_at ASC, quote id ASC). */
export function compareKeyset(
  t1: number,
  id1: string,
  t2: number,
  id2: string
): number {
  if (t1 !== t2) return t1 < t2 ? -1 : 1;
  if (id1 === id2) return 0;
  return id1 < id2 ? -1 : 1;
}

export function sortEligibleQuotes(
  rows: DigestQuoteRow[],
  rfqId: string,
  excludedStatuses?: string[]
): Array<{ q: DigestQuoteRow; t: number }> {
  const excluded = new Set(
    (excludedStatuses && excludedStatuses.length ? excludedStatuses : DEFAULT_EXCLUDED_QUOTE_STATUSES)
      .map((s) => String(s).toLowerCase())
  );
  const out: Array<{ q: DigestQuoteRow; t: number }> = [];
  for (const q of rows || []) {
    if (!hasRequiredIdentity(q)) continue;
    if (q.rfq_id !== rfqId) continue;
    if (statusExcluded(q.status, excluded)) continue;
    const t = toTime(q.created_at);
    out.push({ q, t: Number.isNaN(t) ? 0 : t });
  }
  out.sort((a, b) => compareKeyset(a.t, a.q.id, b.t, b.q.id));
  // Deterministic de-duplication: a repeated query / duplicate input row for the same
  // quote id must never double-count or double-list a quotation. Sorted-first wins.
  const seen = new Set<string>();
  const deduped: Array<{ q: DigestQuoteRow; t: number }> = [];
  for (const entry of out) {
    if (seen.has(entry.q.id)) continue;
    seen.add(entry.q.id);
    deduped.push(entry);
  }
  return deduped;
}

export function isValidCursor(cursor: DigestCursor | null | undefined): boolean {
  if (!cursor || typeof cursor !== "object") return false;
  if (!cursor.created_at || !cursor.quote_id) return false;
  return !Number.isNaN(toTime(cursor.created_at));
}

/** Drop malformed persisted cursors rather than comparing against NaN. */
export function normalizeCursor(cursor: DigestCursor | null | undefined): DigestCursor | null {
  if (!isValidCursor(cursor)) return null;
  const c = cursor as DigestCursor;
  const gen = c.generation === null || c.generation === undefined ? null : Number(c.generation);
  return {
    created_at: String(c.created_at),
    quote_id: String(c.quote_id),
    ...(gen !== null && Number.isFinite(gen) ? { generation: gen } : {}),
  };
}

/**
 * A new collection generation must not inherit the previous generation's
 * high-water mark. Returns true only when both cursors carry a numeric generation
 * and they differ; cursors without generation metadata are treated as compatible.
 */
export function isGenerationReset(
  cursor: DigestCursor | null | undefined,
  currentGeneration: number | null | undefined
): boolean {
  const cg = cursor?.generation;
  const og = currentGeneration;
  if (cg === null || cg === undefined || og === null || og === undefined) return false;
  const cgn = Number(cg);
  const ogn = Number(og);
  if (!Number.isFinite(cgn) || !Number.isFinite(ogn)) return false;
  return cgn !== ogn;
}

export function isAfterCursor(
  t: number,
  id: string,
  cursor: DigestCursor | null | undefined
): boolean {
  const valid = normalizeCursor(cursor);
  if (!valid) return true; // fail toward inclusion, never silently drop a quote
  const ct = toTime(valid.created_at);
  if (Number.isNaN(ct)) return true;
  return compareKeyset(t, id, ct, valid.quote_id) > 0;
}

function numOrNull(v: number | string | null | undefined): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = typeof v === "number" ? v : Number(v);
  return Number.isFinite(n) ? n : null;
}

function buildView(
  q: DigestQuoteRow,
  flags: { late: boolean; revision: boolean; sequence: number; revises: string | null }
): DigestQuoteView {
  const items = Array.isArray(q.items) ? q.items : [];
  const incomplete =
    items.length === 0 ||
    numOrNull(q.total_paise) === null ||
    items.some(
      (it) =>
        it &&
        (it.material_name === null || it.material_name === undefined || it.material_name === "" ||
          numOrNull(it.quantity) === null ||
          !it.unit ||
          numOrNull(it.unit_price_paise) === null)
    );
  const vendorName = q.vendor && q.vendor.name ? q.vendor.name : null;
  const externalRef =
    (q.vendor && q.vendor.vendor_ref) || q.external_vendor_ref || null;
  const source =
    (q.vendor && q.vendor.vendor_source) || (externalRef ? "external" : "nanjilbuilds");

  return {
    id: q.id,
    quote_number: q.quote_number ?? null,
    vendor_id: q.vendor_id,
    vendor_name: vendorName, // never invented: null when the supplier record has no name
    vendor_source: source,
    vendor_ref: externalRef,
    status: q.status ?? null,
    rfq_revision: numOrNull(q.rfq_revision),
    created_at: toIso(q.created_at),
    subtotal_paise: numOrNull(q.subtotal_paise),
    tax_paise: numOrNull(q.tax_paise),
    delivery_paise: numOrNull(q.delivery_paise),
    total_paise: numOrNull(q.total_paise),
    delivery_timeline: q.delivery_timeline ?? null,
    payment_terms: q.payment_terms ?? null,
    valid_until: q.valid_until ?? null,
    brand: items.length === 1 ? items[0].brand ?? null : null,
    items: items.map((it) => ({
      requirement_line_item_id: it?.requirement_line_item_id ?? null,
      material_name: it?.material_name ?? null,
      brand: it?.brand ?? null,
      quantity: numOrNull(it?.quantity),
      unit: it?.unit ?? null,
      unit_price_paise: numOrNull(it?.unit_price_paise),
      tax_rate_bps: numOrNull(it?.tax_rate_bps),
    })),
    late: flags.late,
    revision: flags.revision,
    revision_sequence: flags.sequence,
    revises_quote_id: flags.revises,
    incomplete,
  };
}

/**
 * Build an incremental digest window for one RFQ generation/stage.
 *
 * `quotes` should be ALL eligible quotations for the RFQ (the dispatcher re-queries
 * the RFQ's quotes), so cumulative counts are correct; only rows strictly after the
 * last delivered cursor are returned as `new_quotes`. The high-water mark advances
 * only over the new window. With no cursor (first digest) every eligible quote is new.
 */
export function buildIncrementalDigest(
  quotes: DigestQuoteRow[],
  cursor: DigestCursor | null,
  opts: DigestOptions
): IncrementalDigest {
  const rfqId = opts.rfqId;
  const sorted = sortEligibleQuotes(quotes, rfqId, opts.excludedStatuses);

  // Validate the persisted cursor and never inherit a prior generation's high-water
  // mark: an old-generation checkpoint cannot suppress current-generation selection.
  const requestedCursor = normalizeCursor(cursor);
  const generationReset = isGenerationReset(requestedCursor, opts.generation);
  const effectiveCursor = generationReset ? null : requestedCursor;

  // Per-vendor submission sequence across the full eligible history, so a new Quote
  // row from a supplier that already quoted is classified as a revision. Exact
  // unchanged resubmissions never reach here (409 at submission) and excluded statuses
  // are filtered, so an old quote is never re-listed as new.
  const vendorOrder = new Map<string, string[]>();
  for (const { q } of sorted) {
    const arr = vendorOrder.get(q.vendor_id) || [];
    arr.push(q.id);
    vendorOrder.set(q.vendor_id, arr);
  }
  const metaById = new Map<string, { sequence: number; revises: string | null }>();
  for (const [vendorId, ids] of vendorOrder) {
    ids.forEach((id, idx) => {
      metaById.set(id, {
        sequence: idx + 1,
        revises: idx > 0 ? ids[idx - 1] : null,
      });
    });
  }

  const scheduledMs = opts.checkpointScheduledFor
    ? toTime(opts.checkpointScheduledFor)
    : Number.NaN;

  const windowRows = effectiveCursor
    ? sorted.filter(({ q, t }) => isAfterCursor(t, q.id, effectiveCursor))
    : sorted.slice();

  const newViews: DigestQuoteView[] = [];
  const lateIds: string[] = [];
  const revisionIds: string[] = [];
  const incompleteIds: string[] = [];

  for (const { q, t } of windowRows) {
    const isLate = !Number.isNaN(scheduledMs) && t > scheduledMs;
    const meta = metaById.get(q.id) || { sequence: 1, revises: null };
    const isRevision = meta.sequence > 1;
    const view = buildView(q, {
      late: isLate,
      revision: isRevision,
      sequence: meta.sequence,
      revises: meta.revises,
    });
    newViews.push(view);
    if (isLate) lateIds.push(q.id);
    if (isRevision) revisionIds.push(q.id);
    if (view.incomplete) incompleteIds.push(q.id);
  }

  const cumulativeVendorIds: string[] = [];
  for (const { q } of sorted) {
    if (!cumulativeVendorIds.includes(q.vendor_id)) cumulativeVendorIds.push(q.vendor_id);
  }

  const lastWindow = windowRows.length ? windowRows[windowRows.length - 1] : null;
  const highWaterMark: DigestCursor | null = lastWindow
    ? { created_at: toIso(lastWindow.q.created_at) as string, quote_id: lastWindow.q.id }
    : effectiveCursor
      ? { created_at: effectiveCursor.created_at, quote_id: effectiveCursor.quote_id }
      : null;

  return {
    rfq_id: rfqId,
    generation: opts.generation ?? null,
    stage: opts.stage ?? null,
    new_quotes: newViews,
    new_count: newViews.length,
    cumulative_count: sorted.length,
    cumulative_vendor_ids: cumulativeVendorIds,
    high_water_mark: highWaterMark,
    cursor_advanced: windowRows.length > 0,
    cursor_generation_reset: generationReset,
    late_quote_ids: lateIds,
    revision_quote_ids: revisionIds,
    incomplete_quote_ids: incompleteIds,
  };
}
