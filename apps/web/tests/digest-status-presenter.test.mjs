/**
 * Focused tests for the builder RFQ digest status presenter (Item 8 / Workstream B).
 * Pure mapping/state-safety only: no database, network, React or route handler.
 * Runs on Node native TypeScript type-stripping (Node >= 22.6 / 24):
 *   node --test tests/digest-status-presenter.test.mjs
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  deriveDigestView,
  normalizePhase,
  sanitizeDigestError,
  formatTimestamp,
} from "../src/components/procurement/digest/digest-status-presenter.ts";

const scheduledCp = (over = {}) => ({
  stage: "15",
  generation: 1,
  sequence: 1,
  status: "scheduled",
  scheduled_for: "2026-12-20T10:15:00Z",
  delivered_at: null,
  event_id: "evt_job_whj_digest_rfq1_g1_15",
  job_id: "whj_digest_rfq1_g1_15",
  cumulative_count: 0,
  new_count: 0,
  last_quote_created_at: null,
  last_quote_id: null,
  last_error: null,
  ...over,
});

test("normalizePhase maps checkpoint and delivery statuses to builder states", () => {
  assert.equal(normalizePhase("scheduled"), "pending");
  assert.equal(normalizePhase("pending"), "pending");
  assert.equal(normalizePhase("retrying"), "pending");
  assert.equal(normalizePhase(""), "pending");

  assert.equal(normalizePhase("claimed"), "processing");
  assert.equal(normalizePhase("processing"), "processing");
  assert.equal(normalizePhase("dispatched"), "processing");

  assert.equal(normalizePhase("delivered"), "delivered");
  assert.equal(normalizePhase("failed"), "failed");
  assert.equal(normalizePhase("failed_permanent"), "failed");

  assert.equal(normalizePhase("superseded"), "superseded");
  assert.equal(normalizePhase("cancelled"), "cancelled");
  assert.equal(normalizePhase("canceled"), "cancelled");

  // A confirmed delivery timestamp is authoritative even if the status label lags.
  assert.equal(normalizePhase("scheduled", "2026-12-20T10:30:00Z"), "delivered");
  assert.equal(normalizePhase("delivered", null), "delivered");
});

test("deriveDigestView is null/undefined safe and reports a true empty state", () => {
  assert.doesNotThrow(() => deriveDigestView(null));
  assert.doesNotThrow(() => deriveDigestView(undefined));

  const empty = deriveDigestView({ checkpoints: [] });
  assert.equal(empty.isEmpty, true);
  assert.equal(empty.overall, "empty");
  assert.equal(empty.rows.length, 0);
  assert.equal(empty.lastSuccessfulDigest, null);
  assert.equal(empty.rfqNumber, null);

  const missing = deriveDigestView({});
  assert.equal(missing.isEmpty, true);
  assert.equal(missing.overall, "empty");
});

test("unpopulated scheduled checkpoint is pending, never delivered, and shows no fake counts", () => {
  const dto = {
    rfq_id: "rfq1",
    rfq_number: "RFQ-NGL-0001",
    generation: 1,
    checkpoints: [scheduledCp()],
  };
  const view = deriveDigestView(dto);

  assert.equal(view.isEmpty, false);
  assert.equal(view.overall, "pending");
  assert.equal(view.lastSuccessfulDigest, null);
  assert.equal(view.summary.pending, 1);

  const row = view.rows[0];
  assert.equal(row.phase, "pending");
  assert.equal(row.finalized, false);
  assert.equal(row.hasCursor, false);
  assert.equal(row.deliveredAt, null);
  // Placeholder 0/0 on a cursor-less scheduled row must NOT be presented as measured counts.
  assert.equal(row.newCount, null);
  assert.equal(row.cumulativeCount, null);
});

test("claimed/processing checkpoint without a cursor is still not finalized", () => {
  const view = deriveDigestView({
    checkpoints: [scheduledCp({ status: "claimed", job_id: "whj_x" })],
  });
  const row = view.rows[0];
  assert.equal(row.phase, "processing");
  assert.equal(row.finalized, false);
  assert.equal(row.newCount, null);
  assert.equal(row.cumulativeCount, null);
});

test("delivered checkpoint exposes real counts and the last successful delivery time", () => {
  const view = deriveDigestView({
    rfq_number: "RFQ-NGL-0002",
    generation: 1,
    last_successful_digest: null,
    checkpoints: [
      scheduledCp({
        stage: "30",
        status: "delivered",
        scheduled_for: "2026-12-20T10:30:00Z",
        delivered_at: "2026-12-20T10:31:12Z",
        cumulative_count: 12,
        new_count: 3,
        last_quote_created_at: "2026-12-20T10:29:50Z",
        last_quote_id: "q12",
        last_error: null,
      }),
    ],
  });

  assert.equal(view.overall, "delivered");
  assert.equal(view.summary.delivered, 1);
  assert.ok(view.lastSuccessfulDigest, "last successful digest time should be set");
  assert.ok(String(view.lastSuccessfulDigest).includes("2026"));

  const row = view.rows[0];
  assert.equal(row.phase, "delivered");
  assert.equal(row.finalized, true);
  assert.equal(row.hasCursor, true);
  assert.equal(row.newCount, 3);
  assert.equal(row.cumulativeCount, 12);
  assert.ok(row.deliveredAt && row.deliveredAt.includes("2026"));
  assert.equal(row.lastError, null);
});

test("terminal failed checkpoint surfaces a safe error and failed overall state", () => {
  const view = deriveDigestView({
    checkpoints: [
      scheduledCp({
        status: "failed_permanent",
        attempts: 5,
        last_error: "Webhook endpoint URL is not permitted.",
      }),
    ],
  });
  assert.equal(view.overall, "failed");
  assert.equal(view.summary.failed, 1);
  const row = view.rows[0];
  assert.equal(row.phase, "failed");
  assert.equal(row.finalized, false);
  assert.equal(row.newCount, null);
  assert.equal(row.lastError, "Webhook endpoint URL is not permitted.");
});

test("superseded and cancelled checkpoints map to their terminal states without counts", () => {
  const superseded = deriveDigestView({
    checkpoints: [scheduledCp({ status: "superseded", generation: 1 })],
  });
  assert.equal(superseded.rows[0].phase, "superseded");
  assert.equal(superseded.overall, "superseded");
  assert.equal(superseded.rows[0].newCount, null);

  const cancelled = deriveDigestView({
    checkpoints: [scheduledCp({ status: "cancelled" })],
  });
  assert.equal(cancelled.rows[0].phase, "cancelled");
  assert.equal(cancelled.overall, "cancelled");
});

test("mixed generations roll up summary counts without leaking other RFQ data", () => {
  const view = deriveDigestView({
    checkpoints: [
      scheduledCp({ stage: "15", generation: 1, status: "delivered", delivered_at: "2026-12-20T10:16:00Z", cumulative_count: 4, new_count: 4, last_quote_created_at: "2026-12-20T10:15:59Z" }),
      scheduledCp({ stage: "30", generation: 1, status: "pending" }),
      scheduledCp({ stage: "45", generation: 2, status: "failed", last_error: "HTTP 500" }),
      scheduledCp({ stage: "final", generation: 2, status: "superseded" }),
    ],
  });
  assert.deepEqual(view.summary, {
    total: 4,
    delivered: 1,
    pending: 1,
    processing: 0,
    failed: 1,
    superseded: 1,
    cancelled: 0,
  });
  // Every row belongs to the single DTO RFQ; the presenter never invents an RFQ id.
  assert.equal(view.rows.length, 4);
  assert.ok(view.rows.every((r) => typeof r.key === "string" && r.key.length > 0));
});

test("sanitizeDigestError returns null for empty input and passes safe messages through", () => {
  assert.equal(sanitizeDigestError(null), null);
  assert.equal(sanitizeDigestError(undefined), null);
  assert.equal(sanitizeDigestError(""), null);
  assert.equal(sanitizeDigestError("   "), null);

  const safe = "Webhook signing secret could not be decrypted.";
  assert.equal(sanitizeDigestError(safe), safe);
  assert.ok(sanitizeDigestError("HTTP 502: Bad Gateway").includes("HTTP 502"));
});

test("sanitizeDigestError genericizes stack traces and redacts credentials", () => {
  const stack =
    "Error: boom\n    at foo (C:\\repo\\apps\\web\\src\\lib\\integrations.ts:10:5)\n    at bar (node:internal/process/task_queues:1:1)";
  const cleaned = sanitizeDigestError(stack);
  assert.ok(cleaned.includes("Delivery failed"));
  assert.ok(!cleaned.includes("node:internal"));
  assert.ok(!cleaned.includes("C:\\"));
  assert.ok(!cleaned.includes("boom"));

  const leaky =
    "authorization: Bearer nb_live_abc123def456ghi789jkl and whsec_deadbeefdeadbeef and CRON_SECRET=topsecretvalue";
  const redacted = sanitizeDigestError(leaky);
  assert.ok(redacted.includes("[redacted]"));
  assert.ok(!redacted.includes("nb_live_abc123def456ghi789jkl"));
  assert.ok(!redacted.includes("whsec_deadbeefdeadbeef"));
  assert.ok(!redacted.includes("topsecretvalue"));
});

test("formatTimestamp handles empty, invalid and ISO values", () => {
  assert.equal(formatTimestamp(null), null);
  assert.equal(formatTimestamp(""), null);
  assert.equal(formatTimestamp(undefined), null);
  assert.equal(formatTimestamp("not-a-date"), "not-a-date");
  const formatted = formatTimestamp("2026-12-20T10:15:00Z");
  assert.equal(typeof formatted, "string");
  assert.ok(formatted.includes("2026"));
});

test("deriveDigestView maps scalar fields and drops non-allowlisted sensitive fields", () => {
  const dto = {
    status: "success",
    rfq_id: "rfq1",
    rfq_number: "RFQ-NGL-0042",
    generation: "2",
    collection_deadline: "2026-12-20T11:00:00Z",
    extension_count: "3",
    last_successful_digest: null,
    api_key: "nb_live_SHOULD_NOT_LEAK_123",
    signing_secret: "whsec_SHOULD_NOT_LEAK",
    cron_secret: "SHOULD_NOT_LEAK_CRON",
    checkpoints: [],
  };
  const view = deriveDigestView(dto);

  assert.equal(view.rfqId, "rfq1");
  assert.equal(view.rfqNumber, "RFQ-NGL-0042");
  assert.equal(view.generation, 2);
  assert.equal(view.extensionCount, 3);
  assert.ok(view.collectionDeadline.includes("2026"));
  assert.equal(view.isEmpty, true);

  const serialized = JSON.stringify(view);
  assert.ok(!serialized.includes("SHOULD_NOT_LEAK"));
  assert.ok(!serialized.includes("nb_live_"));
  assert.ok(!serialized.includes("whsec_"));
});
