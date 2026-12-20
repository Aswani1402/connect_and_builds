/**
 * Item 5 — Stage 2 adapter boundary for the incremental RFQ digest lifecycle.
 *
 * Pure mapping + contract helpers ONLY. This module deliberately contains no
 * database access, HTTP, cron, outbox writes, retries or scheduling: the
 * canonical selection state machine is `./digest-window` (`selectDigestWindow`),
 * and the existing production dispatcher (`dispatchDueComparisonJobs` /
 * `emitIntegrationEvent` / `attemptDelivery` in `./integrations.ts`) remains the
 * single place that persists the outbox payload and advances checkpoint state.
 *
 * Keeping this adapter framework-agnostic lets the window/cursor/late/revision
 * semantics be unit-tested under Node without a Postgres or Vercel runtime, and
 * gives the future live wiring one explicit, non-duplicative mapping surface.
 */

// Type-only import: erased at runtime, so this module has no relative runtime
// resolution (the Node test runner type-strips .ts; the Next bundler resolves types).
import type {
  DigestCursor,
  DigestQuoteInput,
  DigestStage,
} from "./digest-window";

/** Mirrors digest-window stableEventId / integrations.ts digestStageEventId. */
export function digestEventId(rfqId: string, generation: number, stage: string): string {
  return `evt_digest_${rfqId}_g${generation}_${stage}`;
}

/** Mirrors integrations.ts scheduled digest job id. */
export function digestJobId(rfqId: string, generation: number, stage: string): string {
  return `whj_digest_${rfqId}_g${generation}_${stage}`;
}

function toTime(v: unknown): number {
  if (v === null || v === undefined || v === "") return Number.NaN;
  const t = v instanceof Date ? v.getTime() : Date.parse(String(v));
  return Number.isFinite(t) ? t : Number.NaN;
}

/**
 * Map a production Quote + QuoteLineItem + Vendor/ExternalVendorReference row
 * (snake_case, as returned by the Postgres repository) to the canonical selector
 * input. Spread preserves all item/vendor/comparison fields; canonical aliases
 * are null-safe and never invent prices, names or delivery data.
 */
export function toDigestQuoteInput(row: any): DigestQuoteInput {
  const r = (row && typeof row === "object" ? row : {}) as Record<string, any>;
  return {
    ...r,
    id: r.id ?? r.quote_id ?? null,
    quote_id: r.quote_number ?? r.quote_id ?? null,
    created_at: r.created_at ?? r.submitted_at ?? r.createdAt ?? r.submittedAt ?? null,
    vendor_id: r.vendor_id ?? r.vendorId ?? null,
    status: r.status ?? null,
    fingerprint: r.submission_fingerprint ?? r.fingerprint ?? r.submissionFingerprint ?? null,
    quote_number: r.quote_number ?? null,
    updated_at: r.updated_at ?? null,
  } as DigestQuoteInput;
}

export function toDigestQuoteInputs(rows: any[] | null | undefined): DigestQuoteInput[] {
  return Array.isArray(rows) ? rows.map(toDigestQuoteInput) : [];
}

function rowAtOrBeforeCursor(row: any, cursor: DigestCursor | null | undefined): boolean {
  if (!cursor || !cursor.ts || !cursor.quote_id) return true; // no delivered cursor -> all prior history
  const rt = toTime(row?.created_at ?? row?.submitted_at);
  const ct = toTime(cursor.ts);
  if (Number.isNaN(rt) || Number.isNaN(ct)) return false;
  if (rt !== ct) return rt < ct;
  return String(row?.id ?? "") <= String(cursor.quote_id);
}

export interface DeliveredCursorView {
  generation: number | null;
  stage: DigestStage | null;
  cursor: DigestCursor | null;
  previousCumulativeCount: number;
  knownQuoteIds: string[];
  knownQuoteFingerprints: Record<string, string | null>;
}

/**
 * Build the selector's "already delivered" read-model from the LAST SUCCESSFULLY
 * DELIVERED checkpoint plus the full eligible Quote re-query.
 *
 * The live repository/SQL selects the latest delivered checkpoint for the exact
 * (rfq, generation, stage); this pure function enforces the delivered-only,
 * generation-scoped, fail-closed rule and derives the cursor + known quote ids /
 * fingerprints + previous cumulative count. A non-delivered, wrong-generation or
 * missing checkpoint yields a null cursor (first digest), never a fabricated HWM.
 */
export function buildDeliveredCursorView(
  quoteRows: any[] | null | undefined,
  checkpoint: any | null | undefined
): DeliveredCursorView {
  const rows = Array.isArray(quoteRows) ? quoteRows : [];
  const cp = checkpoint && typeof checkpoint === "object" ? checkpoint : null;

  const isDelivered =
    cp &&
    String(cp.status ?? "").toLowerCase() === "delivered" &&
    cp.delivered_at != null;
  const generation = cp && Number.isFinite(Number(cp.generation)) ? Number(cp.generation) : null;
  const stage = (cp?.stage as DigestStage) ?? null;

  if (!isDelivered) {
    return {
      generation: null,
      stage: null,
      cursor: null,
      previousCumulativeCount: 0,
      knownQuoteIds: [],
      knownQuoteFingerprints: {},
    };
  }

  const cursor: DigestCursor = {
    ts: cp.last_quote_created_at ? String(cp.last_quote_created_at) : null,
    quote_id: cp.last_quote_id ? String(cp.last_quote_id) : null,
  };
  const validCursor = cursor.ts && cursor.quote_id ? cursor : null;

  const prior = validCursor ? rows.filter((r) => rowAtOrBeforeCursor(r, validCursor)) : [];
  const knownQuoteIds: string[] = [];
  const knownQuoteFingerprints: Record<string, string | null> = {};
  for (const r of prior) {
    const id = r?.id ?? r?.quote_id;
    if (!id) continue;
    const sid = String(id);
    if (!knownQuoteIds.includes(sid)) knownQuoteIds.push(sid);
    knownQuoteFingerprints[sid] = r?.submission_fingerprint ?? r?.fingerprint ?? null;
  }

  return {
    generation,
    stage,
    cursor: validCursor,
    previousCumulativeCount: Number.isFinite(Number(cp.cumulative_count))
      ? Math.trunc(Number(cp.cumulative_count))
      : 0,
    knownQuoteIds,
    knownQuoteFingerprints,
  };
}

export interface DigestOutboxPayloadArgs {
  rfq: { id: string; rfq_number?: string | null; [k: string]: unknown };
  generation: number;
  stage: DigestStage;
  checkpoint?: { id?: string | null; job_id?: string | null; event_id?: string | null } | null;
  window: {
    newQuotes: Array<{ id?: string | null; [k: string]: unknown }>;
    newQuoteIds: string[];
    lateQuoteIds?: string[];
    revisedQuoteIds?: string[];
    counts: { newCount: number; cumulativeCount: number; previousCumulativeCount?: number };
    highWater: DigestCursor;
    dedupeKey?: string | null;
    contentKey?: string | null;
  };
  cursorIn?: DigestCursor | null;
  /** Existing comparison_ready body fields (quotes_count, matrix, recommendation, ...). */
  comparison?: Record<string, unknown> | null;
  builtAt?: string;
}

/**
 * Construct the immutable outbox snapshot stored in `webhook_deliveries.payload_json`
 * for a digest event. Built ONCE at emit time; retry/recovery must reuse the persisted
 * row and never rebuild from live Quote rows. The envelope is a new object and the
 * outbox JSON serialization freezes the stored body; `comparison` is passed through,
 * never silently dropping existing consumer fields.
 */
export function buildDigestOutboxPayload(args: DigestOutboxPayloadArgs): Record<string, unknown> {
  const { rfq, generation, stage, checkpoint, window: w, cursorIn, comparison } = args;
  const rfqId = rfq.id;
  const builtAt = args.builtAt ?? new Date().toISOString();
  const eventId =
    checkpoint?.event_id || digestEventId(rfqId, generation, stage);
  const jobId = checkpoint?.job_id || digestJobId(rfqId, generation, stage);

  return {
    ...(comparison && typeof comparison === "object" ? comparison : {}),
    event: "rfq.comparison_ready",
    rfq_id: rfqId,
    nanjil_rfq_id: rfq.rfq_number ?? rfqId,
    generation,
    stage,
    checkpoint_id: checkpoint?.id ?? null,
    job_id: jobId,
    event_id: eventId,
    dedupe_key: w.dedupeKey ?? eventId,
    content_key: w.contentKey ?? null,
    cursor_in: cursorIn ? { ...cursorIn } : null,
    high_water_mark_out: w.highWater ? { ...w.highWater } : null,
    new_quote_ids: [...(w.newQuoteIds || [])],
    new_count: w.counts.newCount,
    cumulative_count: w.counts.cumulativeCount,
    previous_cumulative_count: w.counts.previousCumulativeCount ?? 0,
    vendor_ids: Array.from(
      new Set(
        (w.newQuotes || [])
          .map((q) => (q as any)?.vendor_id ?? (q as any)?.vendor?.id ?? null)
          .filter(Boolean)
      )
    ),
    late_quote_ids: [...(w.lateQuoteIds || [])],
    revised_quote_ids: [...(w.revisedQuoteIds || [])],
    built_at: builtAt,
  };
}

// NOTE: the live TS dispatcher (`./integrations.ts`) composes the canonical selector
// itself: `import { selectDigestWindow } from "./digest-window"` plus the mappers/payload
// builder from this adapter. We intentionally do NOT runtime re-export here, so this
// adapter stays free of relative runtime specifiers (Node type-stripping safe); the
// `import type` above is fully erased. No competing selection/state-machine lives here.
