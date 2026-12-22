/**
 * Pure incremental digest cursor / classification tests (Stage 5 Part C core).
 * Runs on Node's native TypeScript type-stripping (Node >= 22.6 / 24) with no
 * database, network or test-runner dependency beyond node:test.
 *
 * These prove keyset ordering, timestamp ties, first/second digest windows,
 * cumulative counts, late-quote and revision classification, HWM advancement and
 * exclusion. They do NOT claim to verify Postgres locking, the outbox
 * delivery-gated checkpoint state machine, crash recovery or Vercel runtime.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildIncrementalDigest,
  compareKeyset,
  sortEligibleQuotes,
  isAfterCursor,
  normalizeCursor,
  isGenerationReset,
  toTime,
} from "../src/lib/digest-cursor.ts";

const RFQ = "rfq1";
const ITEM = {
  requirement_line_item_id: "rli1",
  material_name: "OPC 53 Grade Cement",
  brand: "Ramco",
  quantity: 50,
  unit: "Bags",
  unit_price_paise: 39000,
  tax_rate_bps: 2800,
};

function quote(over) {
  return {
    id: "q",
    rfq_id: RFQ,
    vendor_id: "v",
    created_at: "2027-01-01T10:00:00Z",
    status: "submitted",
    quote_number: "QTE-1",
    subtotal_paise: 1950000,
    tax_paise: 546000,
    delivery_paise: 25000,
    total_paise: 2521000,
    delivery_timeline: "2 days",
    payment_terms: "20 days net",
    vendor: { id: "v", name: "Traders", vendor_source: "nanjilbuilds" },
    items: [ITEM],
    ...over,
  };
}

const q1 = quote({ id: "q1", vendor_id: "vA", created_at: "2027-01-01T10:00:00Z", quote_number: "Q1" });
const q2 = quote({ id: "q2", vendor_id: "vB", created_at: "2027-01-01T10:05:00Z", quote_number: "Q2" });
const q3 = quote({ id: "q3", vendor_id: "vA", created_at: "2027-01-01T10:10:00Z", quote_number: "Q3", brand: "Coromandel" });
const q4 = quote({ id: "q4", vendor_id: "vC", created_at: "2027-01-01T10:20:00Z", quote_number: "Q4" });
const qRejected = quote({ id: "qBad", vendor_id: "vX", created_at: "2027-01-01T10:07:00Z", status: "rejected" });

test("keyset comparator orders by timestamp then quote id (deterministic ties)", () => {
  const t = toTime("2027-01-01T10:00:00Z");
  assert.equal(compareKeyset(t, "q10", t, "q2") < 0, true); // same ts: id lexicographic
  assert.equal(compareKeyset(t, "q2", t, "q10") > 0, true);
  const rows = [
    quote({ id: "q2", created_at: "2027-01-01T10:00:00Z" }),
    quote({ id: "q10", created_at: "2027-01-01T10:00:00Z" }),
    quote({ id: "q9", created_at: "2027-01-01T09:00:00Z" }),
  ];
  const ids = sortEligibleQuotes(rows, RFQ).map((x) => x.q.id);
  assert.deepEqual(ids, ["q9", "q10", "q2"]); // time asc, then id asc (q10 before q2)
});

test("first digest (no cursor) includes all eligible quotes, excludes rejected, marks revision", () => {
  const d = buildIncrementalDigest([q1, q2, q3, qRejected], null, { rfqId: RFQ, generation: 1, stage: "15" });
  assert.equal(d.new_count, 3);
  assert.equal(d.cumulative_count, 3);
  assert.deepEqual(d.new_quotes.map((q) => q.id), ["q1", "q2", "q3"]);
  assert.ok(!d.new_quotes.some((q) => q.id === "qBad"));
  assert.deepEqual(d.cumulative_vendor_ids, ["vA", "vB"]);
  // vA quoted q1 then revised with q3.
  assert.deepEqual(d.revision_quote_ids, ["q3"]);
  const rev = d.new_quotes.find((q) => q.id === "q3");
  assert.equal(rev.revision, true);
  assert.equal(rev.revision_sequence, 2);
  assert.equal(rev.revises_quote_id, "q1");
  assert.equal(d.late_quote_ids.length, 0);
  assert.equal(d.cursor_advanced, true);
  assert.deepEqual(d.high_water_mark, { created_at: "2027-01-01T10:10:00.000Z", quote_id: "q3" });
});

test("second digest window returns only new quotes, keeps cumulative count, old quote not re-listed", () => {
  const cursor = { created_at: "2027-01-01T10:10:00.000Z", quote_id: "q3" };
  // Dispatcher re-queries ALL quotes; q1/q2/q3 are old, q4 is the only new row.
  const d = buildIncrementalDigest([q1, q2, q3, q4], cursor, {
    rfqId: RFQ, generation: 1, stage: "30", checkpointScheduledFor: "2027-01-01T10:15:00Z",
  });
  assert.deepEqual(d.new_quotes.map((q) => q.id), ["q4"]);
  assert.equal(d.new_count, 1);
  assert.equal(d.cumulative_count, 4);
  assert.equal(d.cursor_advanced, true);
  assert.deepEqual(d.late_quote_ids, ["q4"]); // 10:20 > 10:15 checkpoint target
  assert.deepEqual(d.revision_quote_ids, []); // vC first submission
  assert.deepEqual(d.high_water_mark, { created_at: "2027-01-01T10:20:00.000Z", quote_id: "q4" });
  // old quotes are not emitted as new entries
  assert.ok(!d.new_quotes.some((q) => ["q1", "q2", "q3"].includes(q.id)));
});

test("no new quotes: cursor does not advance and window is empty", () => {
  const cursor = { created_at: "2027-01-01T10:20:00.000Z", quote_id: "q4" };
  const d = buildIncrementalDigest([q1, q2, q3, q4], cursor, { rfqId: RFQ, generation: 1, stage: "45" });
  assert.equal(d.new_count, 0);
  assert.equal(d.cursor_advanced, false);
  assert.deepEqual(d.new_quotes, []);
  assert.equal(d.cumulative_count, 4);
  assert.deepEqual(d.high_water_mark, cursor);
  assert.equal(isAfterCursor(toTime(q1.created_at), q1.id, cursor), false);
});

test("exact-duplicate/withdrawn/cancelled statuses are never eligible", () => {
  const dup = quote({ id: "qDup", status: "withdrawn", created_at: "2027-01-01T10:30:00Z" });
  const canc = quote({ id: "qCanc", status: "cancelled", created_at: "2027-01-01T10:31:00Z" });
  const d = buildIncrementalDigest([q1, dup, canc], null, { rfqId: RFQ });
  assert.deepEqual(d.new_quotes.map((q) => q.id), ["q1"]);
  assert.equal(d.cumulative_count, 1);
});

test("incomplete quotation is flagged with nulls, never fabricated", () => {
  const incomplete = quote({
    id: "qInc", vendor_id: "vZ", created_at: "2027-01-01T10:40:00Z",
    total_paise: null, subtotal_paise: null, tax_paise: null, delivery_paise: null,
    vendor: { id: "vZ" }, // no name
    items: [],
  });
  const d = buildIncrementalDigest([incomplete], null, { rfqId: RFQ });
  assert.deepEqual(d.new_quotes.map((q) => q.id), ["qInc"]);
  assert.deepEqual(d.incomplete_quote_ids, ["qInc"]);
  const view = d.new_quotes[0];
  assert.equal(view.vendor_name, null);
  assert.equal(view.total_paise, null);
  assert.deepEqual(view.items, []);
});

test("late classification is off when no checkpoint reference time is supplied", () => {
  const d = buildIncrementalDigest([q4], null, { rfqId: RFQ, stage: "final" });
  assert.deepEqual(d.late_quote_ids, []);
  assert.equal(d.new_quotes[0].late, false);
});

test("revision chain: only the new-window revision is listed, sequence/revises preserved, old revisions not re-sent", () => {
  const q5 = quote({ id: "q5", vendor_id: "vA", created_at: "2027-01-01T10:30:00Z", quote_number: "Q5" });
  // vA history across the full query: q1 (seq1), q3 (seq2), q5 (seq3). Cursor after q3.
  const cursor = { created_at: "2027-01-01T10:10:00.000Z", quote_id: "q3" };
  const d = buildIncrementalDigest([q1, q3, q5], cursor, { rfqId: RFQ, generation: 1, stage: "45" });
  assert.deepEqual(d.new_quotes.map((q) => q.id), ["q5"]);
  assert.deepEqual(d.revision_quote_ids, ["q5"]);
  const rev = d.new_quotes[0];
  assert.equal(rev.revision, true);
  assert.equal(rev.revision_sequence, 3);
  assert.equal(rev.revises_quote_id, "q3");
  assert.equal(d.cumulative_count, 3); // q1/q3 still counted cumulatively, just not re-listed as new
});

test("duplicate quote input is de-duplicated and digest build is deterministic", () => {
  const input = [q1, q1, q2, q2]; // repeated rows / join duplication
  const d1 = buildIncrementalDigest(input, null, { rfqId: RFQ, generation: 1 });
  assert.deepEqual(d1.new_quotes.map((q) => q.id), ["q1", "q2"]);
  assert.equal(d1.new_count, 2);
  assert.equal(d1.cumulative_count, 2);
  assert.deepEqual(d1.cumulative_vendor_ids, ["vA", "vB"]);
  // Same input + cursor -> identical result (stable ordering, HWM, counts).
  const cursor = d1.high_water_mark;
  const again1 = buildIncrementalDigest([q1, q1, q2, q2, q3], cursor, { rfqId: RFQ, generation: 1 });
  const again2 = buildIncrementalDigest([q2, q3, q1, q3, q1], cursor, { rfqId: RFQ, generation: 1 });
  assert.deepEqual(again1.new_quotes.map((q) => q.id), again2.new_quotes.map((q) => q.id));
  assert.deepEqual(again1.high_water_mark, again2.high_water_mark);
  assert.equal(again1.new_count, again2.new_count);
});

test("older-generation cursor is not inherited; same-generation cursor still applies", () => {
  const oldGenCursor = { created_at: "2027-01-01T10:05:00.000Z", quote_id: "q2", generation: 1 };
  // Extension moved the RFQ to generation 2: old cursor must be ignored (no inheritance).
  const reset = buildIncrementalDigest([q1, q2, q3, q4], oldGenCursor, { rfqId: RFQ, generation: 2, stage: "15" });
  assert.equal(reset.cursor_generation_reset, true);
  assert.deepEqual(reset.new_quotes.map((q) => q.id), ["q1", "q2", "q3", "q4"]); // old HWM did not suppress q1/q2
  assert.deepEqual(reset.high_water_mark, { created_at: "2027-01-01T10:20:00.000Z", quote_id: "q4" });

  // Same generation: no reset, normal keyset window after q2.
  const sameGenCursor = { created_at: "2027-01-01T10:05:00.000Z", quote_id: "q2", generation: 1 };
  const cont = buildIncrementalDigest([q1, q2, q3, q4], sameGenCursor, { rfqId: RFQ, generation: 1, stage: "30" });
  assert.equal(cont.cursor_generation_reset, false);
  assert.deepEqual(cont.new_quotes.map((q) => q.id), ["q3", "q4"]);
});

test("invalid and missing cursor values fail safe to inclusion without NaN HWM", () => {
  assert.equal(normalizeCursor(null), null);
  assert.equal(normalizeCursor(undefined), null);
  assert.equal(normalizeCursor({}), null);
  assert.equal(normalizeCursor({ created_at: "not-a-date", quote_id: "q1" }), null);
  assert.equal(normalizeCursor({ created_at: "2027-01-01T10:00:00Z" }), null); // missing quote_id
  assert.equal(normalizeCursor({ quote_id: "q1" }), null); // missing created_at
  assert.equal(isGenerationReset(null, 2), false);

  for (const bad of [null, undefined, {}, { created_at: "garbage", quote_id: "q1" }]) {
    const d = buildIncrementalDigest([q1, q2], bad, { rfqId: RFQ, generation: 1 });
    assert.equal(d.new_count, 2, `bad cursor ${JSON.stringify(bad)} must not drop quotes`);
    assert.deepEqual(d.new_quotes.map((q) => q.id), ["q1", "q2"]);
    // HWM always derives from valid quote timestamps, never echoes garbage.
    assert.equal(Number.isNaN(toTime(d.high_water_mark?.created_at)), false);
    assert.ok(!String(d.high_water_mark?.created_at).includes("garbage"));
  }
});

test("late quote is flagged at/after boundary but never silently lost", () => {
  // Checkpoint target exactly q3 time: equal is on-time, only strictly-later q4 is late.
  const d = buildIncrementalDigest([q2, q3, q4], null, {
    rfqId: RFQ,
    generation: 1,
    stage: "30",
    checkpointScheduledFor: "2027-01-01T10:10:00Z",
  });
  assert.equal(d.new_quotes.find((q) => q.id === "q2").late, false);
  assert.equal(d.new_quotes.find((q) => q.id === "q3").late, false); // equal time is not late
  assert.equal(d.new_quotes.find((q) => q.id === "q4").late, true);
  assert.deepEqual(d.late_quote_ids, ["q4"]);
  // Late quote remains in the window and cumulative count (not dropped).
  assert.ok(d.new_quotes.some((q) => q.id === "q4"));
  assert.equal(d.cumulative_count, 3);
});
