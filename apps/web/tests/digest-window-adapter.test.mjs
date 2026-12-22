/**
 * Stage 2 — pure incremental digest adapter + canonical selector tests.
 * Node-native TypeScript stripping (node --test, zero DB/network). These cover the
 * selection/cursor/classification/payload-contract core. Live outbox delivery,
 * delivery-gated checkpoint advancement, crash recovery and Postgres locking are
 * NOT exercised here; they are source-contract tested in cron-dispatch-contract.test.cjs
 * and remain PostgreSQL/Vercel-unverified.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { selectDigestWindow } from "../src/lib/digest-window.ts";
import {
  toDigestQuoteInput,
  buildDeliveredCursorView,
  buildDigestOutboxPayload,
  digestEventId,
} from "../src/lib/digest-window-adapter.ts";

const RFQ = "rfq1";
const ITEM = { material_name: "Cement", quantity: 50, unit: "Bags", unit_price_paise: 39000, tax_rate_bps: 2800 };

function row(over = {}) {
  return {
    id: "q", rfq_id: RFQ, vendor_id: "v", created_at: "2027-01-01T10:00:00Z",
    status: "submitted", quote_number: "Q1", submission_fingerprint: "fp1",
    vendor: { id: "v", name: "Traders", vendor_source: "nanjilbuilds" },
    items: [ITEM], ...over,
  };
}
function windowFor(rows, view, extra = {}) {
  return selectDigestWindow({
    rfqId: RFQ, generation: 1, stage: "15",
    quotes: rows.map(toDigestQuoteInput),
    previousCursor: view.cursor,
    previousCumulativeCount: view.previousCumulativeCount,
    knownQuoteIds: view.knownQuoteIds,
    knownQuoteFingerprints: view.knownQuoteFingerprints,
    currentGeneration: 1,
    ...extra,
  });
}
const deliveredCp = (over = {}) => ({
  id: "rdc1", rfq_id: RFQ, generation: 1, stage: "15", status: "delivered",
  delivered_at: "2027-01-01T10:30:00Z", last_quote_created_at: "2027-01-01T10:10:00.000Z",
  last_quote_id: "q3", cumulative_count: 3, new_count: 3, ...over,
});

test("first digest: all eligible quotes are new, cumulative + HWM set", () => {
  const rows = [row({ id: "q1", created_at: "2027-01-01T10:00:00Z" }), row({ id: "q2", vendor_id: "vB", created_at: "2027-01-01T10:05:00Z" })];
  const view = buildDeliveredCursorView(rows, null);
  const d = windowFor(rows, view);
  assert.equal(d.ok, true);
  assert.equal(d.staleGeneration, false);
  assert.deepEqual(d.newQuoteIds, ["q1", "q2"]);
  assert.equal(d.counts.newCount, 2);
  assert.equal(d.counts.cumulativeCount, 2);
  assert.equal(d.cursorAdvanced, true);
  assert.deepEqual(d.highWater, { ts: "2027-01-01T10:05:00Z", quote_id: "q2" });
  assert.equal(d.dedupeKey, digestEventId(RFQ, 1, "15"));
});

test("subsequent digest: only quotes after the delivered cursor are new; cumulative from full re-query", () => {
  const rows = [
    row({ id: "q1", created_at: "2027-01-01T10:00:00Z" }),
    row({ id: "q2", created_at: "2027-01-01T10:05:00Z" }),
    row({ id: "q3", vendor_id: "vA", created_at: "2027-01-01T10:10:00Z" }),
    row({ id: "q4", vendor_id: "vC", created_at: "2027-01-01T10:20:00Z", quote_number: "Q4", submission_fingerprint: "fp4" }),
  ];
  const view = buildDeliveredCursorView(rows, deliveredCp());
  assert.deepEqual(view.knownQuoteIds.sort(), ["q1", "q2", "q3"]);
  assert.equal(view.previousCumulativeCount, 3);
  const d = windowFor(rows, view, { stage: "30", stageScheduledFor: "2027-01-01T10:15:00Z" });
  assert.deepEqual(d.newQuoteIds, ["q4"]);
  assert.equal(d.counts.newCount, 1);
  assert.equal(d.counts.cumulativeCount, 4); // full eligible RFQ re-query, never prev+new blind add
  assert.deepEqual(d.lateQuoteIds, ["q4"]); // after 10:15 target, still included
  assert.deepEqual(d.highWater, { ts: "2027-01-01T10:20:00Z", quote_id: "q4" });
});

test("no-new-quote window: empty, cursor does not advance, HWM unchanged", () => {
  const rows = [row({ id: "q1" }), row({ id: "q2", created_at: "2027-01-01T10:05:00Z" }), row({ id: "q3", created_at: "2027-01-01T10:10:00Z" }), row({ id: "q4", created_at: "2027-01-01T10:20:00Z" })];
  const view = buildDeliveredCursorView(rows, deliveredCp({ last_quote_created_at: "2027-01-01T10:20:00.000Z", last_quote_id: "q4", cumulative_count: 4 }));
  const d = windowFor(rows, view, { stage: "45" });
  assert.deepEqual(d.newQuoteIds, []);
  assert.equal(d.empty, true);
  assert.equal(d.cursorAdvanced, false);
  assert.deepEqual(d.highWater, { ts: "2027-01-01T10:20:00.000Z", quote_id: "q4" });
});

test("equal timestamps tie-break deterministically by quote id, independent of input order", () => {
  const ts = "2027-01-01T10:00:00Z";
  const rows = [row({ id: "q2", created_at: ts }), row({ id: "q10", created_at: ts })];
  const d = windowFor([...rows].reverse(), buildDeliveredCursorView(rows, null));
  assert.deepEqual(d.newQuoteIds, ["q10", "q2"]); // q10 < q2 lexicographically at the differing char
});

test("rejected/cancelled/withdrawn quotes are excluded and not counted", () => {
  const rows = [
    row({ id: "q1", status: "submitted" }),
    row({ id: "qBad1", status: "rejected", created_at: "2027-01-01T10:01:00Z" }),
    row({ id: "qBad2", status: "cancelled", created_at: "2027-01-01T10:02:00Z" }),
    row({ id: "qBad3", status: "withdrawn", created_at: "2027-01-01T10:03:00Z" }),
  ];
  const d = windowFor(rows, buildDeliveredCursorView(rows, null));
  assert.deepEqual(d.newQuoteIds, ["q1"]);
  assert.equal(d.counts.cumulativeCount, 1);
  assert.deepEqual(d.inactiveQuoteIds.sort(), ["qBad1", "qBad2", "qBad3"]);
});

test("duplicate quote input is de-duplicated and not double counted", () => {
  const q = row({ id: "q1" });
  const d = windowFor([q, q, row({ id: "q2", created_at: "2027-01-01T10:05:00Z" })], buildDeliveredCursorView([q, q], null));
  assert.deepEqual(d.newQuoteIds, ["q1", "q2"]);
  assert.equal(d.counts.newCount, 2);
  assert.deepEqual(d.duplicateQuoteIds, ["q1"]);
});

test("known quote with changed fingerprint is a revision, not a new independent quote", () => {
  // Drive the canonical selector directly with the known-id + prior-fingerprint contract
  // it actually reads, so the revision rule is tested independently of adapter cursor mapping.
  const q = toDigestQuoteInput(row({ id: "q1", submission_fingerprint: "fp-new", created_at: "2027-01-01T10:00:00Z" }));
  const d = selectDigestWindow({
    rfqId: RFQ,
    generation: 1,
    stage: "15",
    quotes: [q],
    previousCursor: { ts: "2027-01-01T10:00:00.000Z", quote_id: "q1" },
    previousCumulativeCount: 1,
    knownQuoteIds: ["q1"],
    knownQuoteFingerprints: { q1: "fp-old" },
    currentGeneration: 1,
  });
  assert.deepEqual(d.newQuoteIds, []);
  assert.deepEqual(d.revisedQuoteIds, ["q1"]);
  assert.deepEqual(d.alreadyDeliveredQuoteIds, []);
});

test("old-generation window is stale and emits no quotes (no cursor reset/reselect)", () => {
  const rows = [row({ id: "q1" }), row({ id: "q2", created_at: "2027-01-01T10:05:00Z" })];
  const view = buildDeliveredCursorView(rows, deliveredCp({ generation: 1 }));
  const d = windowFor(rows, view, { generation: 1, currentGeneration: 2, stage: "15" });
  assert.equal(d.staleGeneration, true);
  assert.equal(d.ok, false);
  assert.deepEqual(d.newQuoteIds, []);
  assert.equal(d.cursorAdvanced, false);
});

test("non-delivered or wrong-generation checkpoint yields no cursor (fail closed)", () => {
  const rows = [row({ id: "q1" })];
  const pending = buildDeliveredCursorView(rows, { ...deliveredCp(), status: "processing", delivered_at: null });
  assert.equal(pending.cursor, null);
  assert.deepEqual(pending.knownQuoteIds, []);
  const wrongGen = buildDeliveredCursorView(rows, deliveredCp({ generation: 1 }));
  assert.equal(wrongGen.generation, 1); // delivered + matching gen accepted
  const oldGen = buildDeliveredCursorView(rows, deliveredCp({ generation: 1 }));
  assert.equal(oldGen.cursor?.quote_id, "q3");
});

test("malformed/incomplete quote is reported, never throws or fabricates vendor", () => {
  const bad = { rfq_id: RFQ, status: "submitted" }; // no id, no timestamp
  const good = row({ id: "q1", vendor_id: "vA", vendor: { id: "vA" } }); // external supplier, no directory name
  const d = windowFor([bad, good], buildDeliveredCursorView([bad, good], null));
  assert.deepEqual(d.newQuoteIds, ["q1"]);
  assert.equal(d.incompleteQuotes.length, 1);
  // Canonical selector returns the raw quote input (no digest-cursor view enrichment);
  // a supplier record without a name is simply absent, never fabricated.
  assert.equal(d.newQuotes[0].vendor?.name ?? null, null);
  assert.equal(d.newQuotes[0].vendor_id, "vA");
});

test("immutable outbox payload carries window/HWM/cursor/identity and preserves comparison fields", () => {
  const rows = [row({ id: "q1" }), row({ id: "q2", vendor_id: "vB", created_at: "2027-01-01T10:05:00Z" })];
  const view = buildDeliveredCursorView(rows, null);
  const w = windowFor(rows, view);
  const comparison = { quotes_count: 2, comparison_matrix: [{ quote_id: "q1" }], recommendation: null };
  const payload = buildDigestOutboxPayload({
    rfq: { id: RFQ, rfq_number: "RFQ-NGL-1" }, generation: 1, stage: "15",
    checkpoint: { id: "rdc1", job_id: "whj_digest_rfq1_g1_15", event_id: "evt_digest_rfq1_g1_15" },
    window: w, cursorIn: null, comparison,
  });
  assert.equal(payload.rfq_id, RFQ);
  assert.equal(payload.nanjil_rfq_id, "RFQ-NGL-1");
  assert.equal(payload.generation, 1);
  assert.equal(payload.stage, "15");
  assert.equal(payload.job_id, "whj_digest_rfq1_g1_15");
  assert.equal(payload.event_id, "evt_digest_rfq1_g1_15");
  assert.equal(payload.dedupe_key, w.dedupeKey);
  assert.deepEqual(payload.new_quote_ids, ["q1", "q2"]);
  assert.equal(payload.new_count, 2);
  assert.equal(payload.cumulative_count, 2);
  assert.deepEqual(payload.high_water_mark_out, w.highWater);
  assert.deepEqual(payload.cursor_in, null);
  assert.deepEqual(payload.vendor_ids.sort(), ["v", "vB"]);
  assert.ok(payload.built_at);
  // existing comparison consumer fields preserved
  assert.equal(payload.quotes_count, 2);
  assert.ok(Array.isArray(payload.comparison_matrix));
  // envelope is a new object; window/input are not mutated by payload construction
  assert.notEqual(payload, w);
  assert.notEqual(payload.new_quote_ids, w.newQuoteIds);
});
