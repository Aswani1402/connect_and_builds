/*
 * Pure incremental RFQ digest window domain logic (Item 5, Stage 1/5).
 *
 * This module is intentionally free of database access, SQL, HTTP, auth,
 * scheduling and webhook delivery. It decides WHICH quotations belong to an
 * incremental digest window, the stable high-water cursor, counts, and
 * deterministic identity/dedupe keys. The production adapters (SQL keyset
 * selection, outbox delivery, checkpoint persistence) live outside this module
 * and are integrated separately.
 *
 * Cursor model: the delivered high-water mark is the keyset pair
 *   (last_quote_created_at, last_quote_id)
 * compared as row values, so quotations sharing an identical timestamp are
 * deterministically tie-broken by quote id and concurrent inserts cannot be
 * skipped by OFFSET-style paging.
 */

export const DIGEST_STAGES = ["15", "30", "45", "final"] as const;
export type DigestStage = (typeof DIGEST_STAGES)[number];

/**
 * Quote statuses that never represent an active, countable quotation.
 * Mirrors the existing PostgreSQL partial unique index on
 * (rfq_id, vendor_id, submission_fingerprint), which excludes exactly
 * rejected / cancelled / withdrawn rows. Draft vs submitted SQL filtering is
 * the persistence adapter's responsibility; the domain filter only encodes
 * the product's known inactive set and never silently drops unknown statuses.
 */
export const INACTIVE_QUOTE_STATUSES = ["rejected", "cancelled", "withdrawn"] as const;

export interface DigestCursor {
  /** ISO timestamp high-water, or null when no valid cursor exists (reseed from start). */
  ts: string | null;
  /** Quote id tie-breaker for rows sharing the cursor timestamp. */
  quote_id: string | null;
}

export interface DigestQuoteInput {
  id?: string;
  quote_id?: string;
  created_at?: string | null;
  submitted_at?: string | null;
  createdAt?: string | null;
  vendor_id?: string | null;
  vendorId?: string | null;
  status?: string | null;
  fingerprint?: string | null;
  submission_fingerprint?: string | null;
  submissionFingerprint?: string | null;
  quote_number?: string | null;
  updated_at?: string | null;
  [key: string]: unknown;
}

export interface IncompleteQuote {
  id: string | null;
  reason: "missing_id" | "missing_or_invalid_timestamp";
}

export interface DigestWindowInput {
  rfqId: string;
  generation: number;
  stage: DigestStage;
  /** Candidate quotation rows (adapter-supplied; vendor/item fields pass through untouched). */
  quotes: DigestQuoteInput[];
  /** Previously successfully delivered cursor for THIS (rfq, generation). Each generation has an independent cursor. */
  previousCursor?: DigestCursor | null;
  previousCumulativeCount?: number | null;
  /** Quote ids already delivered/counted in earlier digests (revision + idempotency identity). */
  knownQuoteIds?: Iterable<string> | null;
  /** Optional id -> last known submission fingerprint for change detection on revisions. */
  knownQuoteFingerprints?: Record<string, string | null> | null;
  /** Current RFQ collection generation; when provided, older window generations are rejected. */
  currentGeneration?: number | null;
  /** Stage scheduled time (ISO); quotes after it are tagged late but NOT dropped. */
  stageScheduledFor?: string | null;
}

export interface DigestWindowResult {
  ok: boolean;
  staleGeneration: boolean;
  rfqId: string;
  generation: number;
  stage: DigestStage;
  /** Newly selected eligible quotations, deterministically ordered by (created_at, id). */
  newQuotes: DigestQuoteInput[];
  newQuoteIds: string[];
  /** Identity-based classification buckets (none of these increment new_count). */
  revisedQuoteIds: string[];
  unchangedQuoteIds: string[];
  alreadyDeliveredQuoteIds: string[];
  duplicateQuoteIds: string[];
  inactiveQuoteIds: string[];
  belowCursorQuoteIds: string[];
  incompleteQuotes: IncompleteQuote[];
  /** Eligible new quotes whose created_at is after the stage scheduled time. Still included. */
  lateQuoteIds: string[];
  counts: { newCount: number; cumulativeCount: number; previousCumulativeCount: number };
  /** Cursor after this window. Unchanged on empty windows (never advances over unseen rows). */
  highWater: DigestCursor;
  cursorAdvanced: boolean;
  empty: boolean;
  /** Stable per-checkpoint event identity: evt_digest_<rfq>_g<gen>_<stage>. */
  dedupeKey: string | null;
  /** Deterministic content identity over the ordered window + cursor + counts. */
  contentKey: string;
  rules: {
    inactiveStatuses: readonly string[];
    lateQuotes: "tagged_and_included_next_open_window";
    revisionIdentity: "same_quote_id_is_never_a_new_independent_quote";
    emptyWindowCursor: "unchanged";
  };
}

const EMPTY_CURSOR: DigestCursor = { ts: null, quote_id: null };

function toTimeMs(value: string | null | undefined): number {
  if (!value) return Number.NaN;
  const t = Date.parse(value);
  return Number.isFinite(t) ? t : Number.NaN;
}

function quoteId(q: DigestQuoteInput): string | null {
  const id = q.id ?? q.quote_id;
  return id === undefined || id === null || String(id).trim() === "" ? null : String(id);
}

function quoteTimestampRaw(q: DigestQuoteInput): string | null {
  const raw = q.created_at ?? q.submitted_at ?? q.createdAt ?? q.submittedAt ?? null;
  return raw === undefined || raw === null || String(raw).trim() === "" ? null : String(raw);
}

function quoteFingerprint(q: DigestQuoteInput): string | null {
  const fp = q.fingerprint ?? q.submission_fingerprint ?? q.submissionFingerprint ?? null;
  return fp === undefined || fp === null || String(fp).trim() === "" ? null : String(fp);
}

/** Normalize an untrusted cursor. An unparseable timestamp reseeds from the beginning and drops a dangling id. */
export function normalizeCursor(raw: unknown): DigestCursor {
  if (!raw || typeof raw !== "object") return { ...EMPTY_CURSOR };
  const c = raw as Partial<DigestCursor>;
  const ts = typeof c.ts === "string" && Number.isFinite(Date.parse(c.ts)) ? c.ts : null;
  if (ts === null) return { ...EMPTY_CURSOR };
  const id = typeof c.quote_id === "string" && c.quote_id.trim() !== "" ? c.quote_id : null;
  return { ts, quote_id: id };
}

function isInactive(q: DigestQuoteInput): boolean {
  const status = String(q.status ?? "").trim().toLowerCase();
  return status !== "" && (INACTIVE_QUOTE_STATUSES as readonly string[]).includes(status);
}

/**
 * Keyset row-value predicate: is (ts,id) strictly after the stored cursor?
 * Null cursor means no lower bound (full reseed). A ts-only legacy cursor uses
 * strict timestamp comparison; equal-instant tie rows are then surfaced as
 * below-cursor/known rather than double counted.
 */
function isAfterCursor(tsRaw: string, id: string, cursor: DigestCursor): boolean {
  if (cursor.ts === null) return true;
  const rowMs = toTimeMs(tsRaw);
  const curMs = toTimeMs(cursor.ts);
  if (Number.isNaN(rowMs) || Number.isNaN(curMs)) return false;
  if (rowMs !== curMs) return rowMs > curMs;
  if (!cursor.quote_id) return false;
  return id > cursor.quote_id;
}

/** Deterministic FNV-1a 32-bit content hash (no crypto/IO), hex. */
function fnv1aHex(input: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < input.length; i += 1) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

function stableEventId(rfqId: string, generation: number, stage: DigestStage): string {
  return `evt_digest_${rfqId}_g${generation}_${stage}`;
}

function staleResult(input: DigestWindowInput, currentGeneration: number): DigestWindowResult {
  const prev = normalizeCursor(input.previousCursor);
  const prevCum = Number(input.previousCumulativeCount ?? 0) || 0;
  return {
    ok: false,
    staleGeneration: true,
    rfqId: input.rfqId,
    generation: input.generation,
    stage: input.stage,
    newQuotes: [],
    newQuoteIds: [],
    revisedQuoteIds: [],
    unchangedQuoteIds: [],
    alreadyDeliveredQuoteIds: [],
    duplicateQuoteIds: [],
    inactiveQuoteIds: [],
    belowCursorQuoteIds: [],
    incompleteQuotes: [],
    lateQuoteIds: [],
    counts: { newCount: 0, cumulativeCount: prevCum, previousCumulativeCount: prevCum },
    highWater: prev,
    cursorAdvanced: false,
    empty: true,
    dedupeKey: null,
    contentKey: "",
    rules: {
      inactiveStatuses: INACTIVE_QUOTE_STATUSES,
      lateQuotes: "tagged_and_included_next_open_window",
      revisionIdentity: "same_quote_id_is_never_a_new_independent_quote",
      emptyWindowCursor: "unchanged",
    },
  };
}

/**
 * Build one incremental digest window for a checkpoint (rfq, generation, stage).
 * Pure: does not mutate inputs, does not touch the database or outbox.
 */
export function selectDigestWindow(input: DigestWindowInput): DigestWindowResult {
  const generation = Number(input.generation || 1);
  const currentGeneration =
    input.currentGeneration === null || input.currentGeneration === undefined
      ? null
      : Number(input.currentGeneration);

  if (currentGeneration !== null && Number.isFinite(currentGeneration) && generation < currentGeneration) {
    return staleResult(input, currentGeneration);
  }

  const stage = input.stage;
  const prevCursor = normalizeCursor(input.previousCursor);
  const prevCum = Number(input.previousCumulativeCount ?? 0) || 0;
  const knownIds = new Set<string>(input.knownQuoteIds ?? []);
  const knownFp = input.knownQuoteFingerprints ?? {};
  const stageMs = input.stageScheduledFor ? toTimeMs(input.stageScheduledFor) : Number.NaN;

  const seenInBatch = new Set<string>();
  const newQuotes: DigestQuoteInput[] = [];
  const revisedQuoteIds: string[] = [];
  const unchangedQuoteIds: string[] = [];
  const alreadyDeliveredQuoteIds: string[] = [];
  const duplicateQuoteIds: string[] = [];
  const inactiveQuoteIds: string[] = [];
  const belowCursorQuoteIds: string[] = [];
  const incompleteQuotes: IncompleteQuote[] = [];
  const lateQuoteIds: string[] = [];

  for (const q of input.quotes ?? []) {
    const id = quoteId(q);
    const tsRaw = quoteTimestampRaw(q);

    if (!id) {
      incompleteQuotes.push({ id: null, reason: "missing_id" });
      continue;
    }
    if (!tsRaw || Number.isNaN(toTimeMs(tsRaw))) {
      incompleteQuotes.push({ id, reason: "missing_or_invalid_timestamp" });
      continue;
    }

    // Duplicate row within the same input batch (idempotent replay / join fan-out).
    if (seenInBatch.has(id)) {
      if (!duplicateQuoteIds.includes(id)) duplicateQuoteIds.push(id);
      continue;
    }
    seenInBatch.add(id);

    if (isInactive(q)) {
      inactiveQuoteIds.push(id);
      continue;
    }

    const isKnown = knownIds.has(id);
    if (isKnown) {
      // Identity-based revision / re-delivery: a previously counted quote is NEVER a new
      // independent quotation. Fingerprint change distinguishes a revision when a baseline
      // is available; otherwise it is reported as already-delivered (not double counted).
      const fpNow = quoteFingerprint(q);
      const fpOld = knownFp[id] ?? null;
      if (fpNow && fpOld && fpNow !== fpOld) {
        if (!revisedQuoteIds.includes(id)) revisedQuoteIds.push(id);
      } else if (fpNow && fpOld && fpNow === fpOld) {
        if (!unchangedQuoteIds.includes(id)) unchangedQuoteIds.push(id);
      } else if (!alreadyDeliveredQuoteIds.includes(id)) {
        alreadyDeliveredQuoteIds.push(id);
      }
      continue;
    }

    if (!isAfterCursor(tsRaw, id, prevCursor)) {
      // At/below the delivered high-water (tie boundary or backdated late row). Visible,
      // not silently dropped, but not counted as a new window quote and not HWM-advanced.
      if (!belowCursorQuoteIds.includes(id)) belowCursorQuoteIds.push(id);
      continue;
    }

    newQuotes.push(q);

    if (Number.isFinite(stageMs) && toTimeMs(tsRaw) > stageMs) {
      lateQuoteIds.push(id); // tagged only; late eligible quotes stay in the open window.
    }
  }

  // Deterministic keyset order: (created_at, quote_id), identical timestamps tie-broken by id.
  newQuotes.sort((a, b) => {
    const ta = toTimeMs(quoteTimestampRaw(a) as string);
    const tb = toTimeMs(quoteTimestampRaw(b) as string);
    if (ta !== tb) return ta - tb;
    return (quoteId(a) as string).localeCompare(quoteId(b) as string);
  });

  const newIds = newQuotes.map((q) => quoteId(q) as string);
  const newCount = newIds.length;

  let highWater: DigestCursor = prevCursor;
  let cursorAdvanced = false;
  if (newCount > 0) {
    const last = newQuotes[newQuotes.length - 1];
    highWater = { ts: quoteTimestampRaw(last), quote_id: quoteId(last) };
    cursorAdvanced = true;
  }

  const cumulativeCount = prevCum + newCount;
  const dedupeKey = stableEventId(input.rfqId, generation, stage);
  const canonical = [
    input.rfqId,
    generation,
    stage,
    highWater.ts ?? "",
    highWater.quote_id ?? "",
    newIds.join(","),
    String(newCount),
    String(cumulativeCount),
  ].join("|");
  const contentKey = fnv1aHex(canonical);

  return {
    ok: true,
    staleGeneration: false,
    rfqId: input.rfqId,
    generation,
    stage,
    newQuotes,
    newQuoteIds: newIds,
    revisedQuoteIds,
    unchangedQuoteIds,
    alreadyDeliveredQuoteIds,
    duplicateQuoteIds,
    inactiveQuoteIds,
    belowCursorQuoteIds,
    incompleteQuotes,
    lateQuoteIds,
    counts: { newCount, cumulativeCount, previousCumulativeCount: prevCum },
    highWater,
    cursorAdvanced,
    empty: newCount === 0,
    dedupeKey,
    contentKey,
    rules: {
      inactiveStatuses: INACTIVE_QUOTE_STATUSES,
      lateQuotes: "tagged_and_included_next_open_window",
      revisionIdentity: "same_quote_id_is_never_a_new_independent_quote",
      emptyWindowCursor: "unchanged",
    },
  };
}
