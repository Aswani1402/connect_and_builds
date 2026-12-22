/**
 * Read-only view model for the builder RFQ digest status panel (Item 8).
 *
 * Pure mapping only: no fetch, React, SQL, secrets or internal ids. The read DTO
 * mirrors the existing API-key handler `handleDigestStatus`
 * (src/lib/integrations.ts) and its FastAPI parity `get_rfq_digest_status`.
 *
 * Truthfulness invariant: a scheduled/claimed checkpoint is not a delivered digest.
 * Rows are inserted with status 'scheduled', a NULL high-water cursor and placeholder
 * 0/0 counts, so counts are shown only after delivery (or a persisted cursor) and an
 * empty/unpopulated schedule is never reported as a successful digest.
 */

export interface DigestCheckpointDTO {
  stage?: string | null;
  generation?: number | string | null;
  sequence?: number | string | null;
  status?: string | null;
  scheduled_for?: string | null;
  delivered_at?: string | null;
  event_id?: string | null;
  job_id?: string | null;
  cumulative_count?: number | string | null;
  revised_count?: number | string | null;
  new_count?: number | string | null;
  last_quote_created_at?: string | null;
  last_quote_id?: string | null;
  last_error?: string | null;
}

export interface DigestStatusResponse {
  status?: string;
  detail?: string;
  rfq_id?: string | null;
  rfq_number?: string | null;
  generation?: number | string | null;
  collection_deadline?: string | null;
  collection_original_deadline?: string | null;
  extension_count?: number | string | null;
  last_successful_digest?: string | null;
  current_generation_checkpoints?: number | string | null;
  checkpoints?: DigestCheckpointDTO[] | null;
  scheduled_jobs?: unknown[] | null;
  [key: string]: unknown;
}

export type DigestRowPhase =
  | "pending"
  | "processing"
  | "delivered"
  | "failed"
  | "superseded"
  | "cancelled"
  | "unknown";

export type DigestOverall =
  | "empty"
  | "pending"
  | "processing"
  | "delivered"
  | "failed"
  | "superseded"
  | "cancelled"
  | "mixed"
  | "unknown";

export interface DigestRowView {
  key: string;
  stage: string;
  stageLabel: string;
  generation: number | null;
  sequence: number;
  phase: DigestRowPhase;
  statusLabel: string;
  scheduledAt: string | null;
  deliveredAt: string | null;
  revisedCount: number | null;
  newCount: number | null;
  cumulativeCount: number | null;
  finalized: boolean;
  hasCursor: boolean;
  lastError: string | null;
}

export interface DigestSummary {
  total: number;
  delivered: number;
  pending: number;
  processing: number;
  failed: number;
  superseded: number;
  cancelled: number;
}

export interface DigestView {
  rfqId: string | null;
  rfqNumber: string | null;
  generation: number | null;
  collectionDeadline: string | null;
  extensionCount: number;
  lastSuccessfulDigest: string | null;
  nextScheduledDigest: string | null;
  previousUpdates: DigestRowView[];
  extensionHistory: { generation: number | null; previousDeadline: string | null; newDeadline: string | null; extendedAt: string | null }[];
  finalCollectionStatus: string;
  isEmpty: boolean;
  overall: DigestOverall;
  summary: DigestSummary;
  rows: DigestRowView[];
}

const PROCESSING_STATUSES = new Set([
  "processing",
  "claimed",
  "dispatched",
  "sending",
  "in_progress",
  "running",
]);

const FAILED_STATUSES = new Set(["failed", "failed_permanent", "failure", "error"]);

const PENDING_STATUSES = new Set([
  "scheduled",
  "pending",
  "queued",
  "waiting",
  "retrying",
  "retry",
  "awaiting_delivery",
  "new",
]);

const STAGE_LABELS: Record<string, string> = {
  "15": "15-minute digest",
  "30": "30-minute digest",
  "45": "45-minute digest",
  final: "Final comparison digest",
};

const PHASE_LABELS: Record<DigestRowPhase, string> = {
  pending: "Pending / Scheduled",
  processing: "Processing",
  delivered: "Delivered",
  failed: "Failed",
  superseded: "Superseded",
  cancelled: "Cancelled",
  unknown: "Status unavailable",
};

const SECRET_PATTERNS: RegExp[] = [
  /nb_live_[A-Za-z0-9_\-]+/g,
  /nb_test_[A-Za-z0-9_\-]+/g,
  /whsec_[A-Za-z0-9]+/g,
  /enc_v1:[A-Za-z0-9_\-]+/g,
  /akgcm_v1:[A-Za-z0-9_\-]+/g,
  /Bearer\s+[A-Za-z0-9._\-]+/gi,
  /CRON_SECRET\s*[=:]\s*\S+/gi,
  /(?:api[_-]?key|secret|signing[_-]?secret|token|password|authorization)\s*[=:]\s*\S+/gi,
];

const STACK_FRAME = /^\s*at\s+[^\n(]+\([^)]*\)\s*$/m;
const STACK_FILE_LINE = /(?:[A-Za-z]:\\|\/)[^\s:)]+\.(?:ts|tsx|js|mjs|cjs|py|go|java|rb|php)(?::\d+)?/;
const STACK_RUNTIME = /node:internal|node_modules|Traceback \(most recent|^\s*File ".*", line \d+/m;

export function toCount(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

export function toInt(value: unknown, fallback = 0): number {
  const n = toCount(value);
  return n === null ? fallback : Math.trunc(n);
}

export function formatTimestamp(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  const d = new Date(String(value));
  if (Number.isNaN(d.getTime())) return String(value);
  return d.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}

export function stageLabel(stage: unknown): string {
  const s = String(stage ?? "").trim().toLowerCase();
  if (!s) return "Digest stage";
  return STAGE_LABELS[s] ?? `Digest stage ${String(stage)}`;
}

export function normalizePhase(rawStatus: unknown, deliveredAt?: unknown): DigestRowPhase {
  const s = String(rawStatus ?? "").trim().toLowerCase();
  // A confirmed delivery timestamp is authoritative: delivered_at is only written
  // after an outbox event reaches 'delivered'.
  if (s === "delivered" || (deliveredAt !== null && deliveredAt !== undefined && deliveredAt !== "")) {
    return "delivered";
  }
  if (s === "superseded") return "superseded";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  if (PROCESSING_STATUSES.has(s)) return "processing";
  if (FAILED_STATUSES.has(s)) return "failed";
  if (PENDING_STATUSES.has(s) || s === "") return "pending";
  return "unknown";
}

function looksLikeStackTrace(message: string): boolean {
  return (
    STACK_FRAME.test(message) ||
    STACK_RUNTIME.test(message) ||
    (STACK_FILE_LINE.test(message) && /\n/.test(message))
  );
}

export function sanitizeDigestError(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null;
  let message = String(raw);
  if (!message.trim()) return null;

  if (looksLikeStackTrace(message)) {
    return "Delivery failed. Detailed error information was recorded on the server; retry or check the webhook endpoint.";
  }

  for (const pattern of SECRET_PATTERNS) {
    message = message.replace(pattern, () => "[redacted]");
  }

  message = message.replace(/\s+/g, " ").trim().slice(0, 400);
  if (!message) return "Delivery failed.";
  return message;
}

function hasCursor(cp: DigestCheckpointDTO): boolean {
  return Boolean(cp.last_quote_created_at || cp.last_quote_id);
}

function buildRow(cp: DigestCheckpointDTO, index: number): DigestRowView {
  const phase = normalizePhase(cp.status, cp.delivered_at);
  const cursor = hasCursor(cp);
  const finalized = phase === "delivered" || cursor;
  const generation = toCount(cp.generation);
  const sequence = toInt(cp.sequence, 0);
  const stage = String(cp.stage ?? "");

  return {
    key: `${stage || "stage"}-${generation ?? 0}-${sequence}-${index}`,
    stage,
    stageLabel: stageLabel(stage),
    generation,
    sequence,
    phase,
    statusLabel: PHASE_LABELS[phase],
    scheduledAt: formatTimestamp(cp.scheduled_for),
    deliveredAt: formatTimestamp(cp.delivered_at),
    // Placeholder 0/0 on an undelivered, cursor-less scheduled row is not a measured count.
    revisedCount: finalized ? toCount(cp.revised_count) : null,
    newCount: finalized ? toCount(cp.new_count) : null,
    cumulativeCount: finalized ? toCount(cp.cumulative_count) : null,
    finalized,
    hasCursor: cursor,
    lastError: sanitizeDigestError(cp.last_error),
  };
}

function computeOverall(rows: DigestRowView[], summary: DigestSummary): DigestOverall {
  if (rows.length === 0) return "empty";
  const { delivered, processing, pending, failed, superseded, cancelled } = summary;
  if (delivered === rows.length) return "delivered";
  if (processing > 0) return "processing";
  if (pending > 0) return "pending";
  if (failed > 0) return "failed";
  if (superseded === rows.length) return "superseded";
  if (cancelled === rows.length) return "cancelled";
  if (delivered > 0) return "mixed";
  return "unknown";
}

export function deriveDigestView(input: DigestStatusResponse | null | undefined): DigestView {
  const dto = input && typeof input === "object" ? input : {};
  const checkpoints = Array.isArray(dto.checkpoints) ? dto.checkpoints : [];
  const rows = checkpoints.map((cp, i) => buildRow((cp || {}) as DigestCheckpointDTO, i));

  const summary: DigestSummary = {
    total: rows.length,
    delivered: 0,
    pending: 0,
    processing: 0,
    failed: 0,
    superseded: 0,
    cancelled: 0,
  };
  for (const row of rows) {
    if (row.phase === "delivered") summary.delivered += 1;
    else if (row.phase === "pending") summary.pending += 1;
    else if (row.phase === "processing") summary.processing += 1;
    else if (row.phase === "failed") summary.failed += 1;
    else if (row.phase === "superseded") summary.superseded += 1;
    else if (row.phase === "cancelled") summary.cancelled += 1;
  }

  const deliveredTimes = rows
    .filter((r) => r.phase === "delivered")
    .map((r) => r.deliveredAt)
    .filter((v): v is string => Boolean(v));
  const lastSuccessfulDigest = deliveredTimes.length
    ? deliveredTimes[deliveredTimes.length - 1]
    : null;
  const nextRow = rows.find((r) => r.phase === "pending" || r.phase === "processing");
  const previousUpdates = rows.filter((r) => r.phase === "delivered");
  const finalRow = [...rows].reverse().find((r) => r.stage === "final") || rows[rows.length - 1] || null;
  const extensionHistory = Array.isArray((dto as any).extensions)
    ? ((dto as any).extensions as any[]).map((e) => ({
        generation: toCount((e || {}).generation),
        previousDeadline: formatTimestamp((e || {}).previous_deadline),
        newDeadline: formatTimestamp((e || {}).new_deadline),
        extendedAt: formatTimestamp((e || {}).created_at),
      }))
    : [];

  return {
    rfqId: dto.rfq_id ? String(dto.rfq_id) : null,
    rfqNumber: dto.rfq_number ? String(dto.rfq_number) : null,
    generation: toCount(dto.generation),
    collectionDeadline: formatTimestamp(dto.collection_deadline),
    extensionCount: toInt(dto.extension_count, 0),
    lastSuccessfulDigest,
    nextScheduledDigest: nextRow ? (nextRow.scheduledAt || nextRow.statusLabel) : null,
    previousUpdates,
    extensionHistory,
    finalCollectionStatus: finalRow ? finalRow.statusLabel : "No digest scheduled",
    isEmpty: rows.length === 0,
    overall: computeOverall(rows, summary),
    summary,
    rows,
  };
}
