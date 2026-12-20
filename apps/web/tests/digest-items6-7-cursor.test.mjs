/**
 * Isolated Workstream A tests for Item 6 (generation protection) and Item 7
 * (deduplication / revisions / cumulative re-query) against the PURE
 * digest-cursor.ts domain core. Runs on Node native type stripping (same as
 * digest-cursor.test.mjs); no database, network, outbox or cron.
 *
 * Additive and isolated: does not modify digest-cursor.ts, integrations.ts,
 * migrations or existing tests. PostgreSQL locking, PL/pgSQL extension
 * idempotency and the delivery-gated checkpoint state machine are NOT proven
 * here; they are source-inspected and reported as PG/integration-unverified.
 *
 * Revision model note: a revised quotation is a NEW Quote row from the same
 * vendor (later created_at), linked by the computed revises_quote_id /
 * revision_sequence. No revision-history table or delta fields are invented;
 * only real DigestQuoteRow / view fields are used.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import {
  buildIncrementalDigest,
  isGenerationReset,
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
const q3 = quote({ id: "q3", vendor_id: "vA", created_at: "2027-01-01T10:10:00Z", quote_number: "Q3" });
const q4 = quote({ id: "q4", vendor_id: "vC", created_at: "2027-01-01T10:20:00Z", quote_number: "Q4" });
const qRejected = quote({ id: "qBad", vendor_id: "vX", created_at: "2027-01-01T10:07:00Z", status: "rejected" });

test("6.2/6.7 old-generation cursor is reset so an old HWM cannot suppress the new generation; same-gen and fail-safe edges", () => {
  const oldGenCursor = { created_at: "2027-01-01T10:05:00.000Z", quote_id: "q2", generation: 1 };

  // Extension moved the RFQ to generation 2: the gen-1 high-water mark is not inherited.
  const reset = buildIncrementalDigest([q1, q2, q3, q4], oldGenCursor, { rfqId: RFQ, generation: 2, stage: "15" });
  assert.equal(reset.cursor_generation_reset, true);
  assert.deepEqual(reset.new_quotes.map((x) => x.id), ["q1", "q2", "q3", "q4"]);
  assert.equal(reset.new_count, 4);
  assert.equal(reset.cumulative_count, 4);
  assert.deepEqual(reset.high_water_mark, { created_at: "2027-01-01T10:20:00.000Z", quote_id: "q4" });

  // Same generation: no reset, ordinary keyset window after q2.
  const sameGen = buildIncrementalDigest([q1, q2, q3, q4], { ...oldGenCursor }, { rfqId: RFQ, generation: 1, stage: "30" });
  assert.equal(sameGen.cursor_generation_reset, false);
  assert.deepEqual(sameGen.new_quotes.map((x) => x.id), ["q3", "q4"]);

  // Legacy cursor without generation metadata is treated as compatible (no reset):
  // the valid keyset still applies rather than re-including every row.
  const legacyCursor = { created_at: "2027-01-01T10:05:00.000Z", quote_id: "q2" };
  const legacy = buildIncrementalDigest([q1, q2, q3, q4], legacyCursor, { rfqId: RFQ, generation: 2, stage: "15" });
  assert.equal(legacy.cursor_generation_reset, false);
  assert.deepEqual(legacy.new_quotes.map((x) => x.id), ["q3", "q4"]);

  // Unreadable generation tag is dropped, not NaN-crashing; valid keyset still applies.
  const malformedCursor = { created_at: "2027-01-01T10:05:00.000Z", quote_id: "q2", generation: "not-a-number" };
  const malformed = buildIncrementalDigest([q1, q2, q3, q4], malformedCursor, { rfqId: RFQ, generation: 2, stage: "15" });
  assert.equal(malformed.cursor_generation_reset, false);
  assert.deepEqual(malformed.new_quotes.map((x) => x.id), ["q3", "q4"]);

  assert.equal(isGenerationReset(null, 2), false);
  assert.equal(isGenerationReset({ created_at: "2027-01-01T10:05:00.000Z", quote_id: "q2" }, 2), false);
});

test("7.5/7.6 a revised quote is flagged and its payload preserves the revised prices and line items", () => {
  const first = quote({
    id: "q1", vendor_id: "vA", created_at: "2027-01-01T10:00:00Z", quote_number: "Q1",
    subtotal_paise: 1950000, tax_paise: 546000, delivery_paise: 25000, total_paise: 2521000,
    items: [{ ...ITEM, unit_price_paise: 39000, brand: "Ramco", quantity: 50 }],
  });
  const revised = quote({
    id: "q3", vendor_id: "vA", created_at: "2027-01-01T10:10:00Z", quote_number: "Q3", rfq_revision: 2,
    subtotal_paise: 2050000, tax_paise: 574000, delivery_paise: 30000, total_paise: 2654000,
    items: [{ ...ITEM, unit_price_paise: 41000, brand: "Coromandel", quantity: 52 }],
  });

  const d = buildIncrementalDigest([first, revised], null, { rfqId: RFQ, generation: 1, stage: "45" });
  assert.deepEqual(d.new_quotes.map((x) => x.id), ["q1", "q3"]);
  assert.deepEqual(d.revision_quote_ids, ["q3"]);

  const v1 = d.new_quotes.find((x) => x.id === "q1");
  const v3 = d.new_quotes.find((x) => x.id === "q3");

  // First submission vs same-vendor revision are structurally distinguishable.
  assert.equal(v1.revision, false);
  assert.equal(v1.revision_sequence, 1);
  assert.equal(v1.revises_quote_id, null);
  assert.equal(v3.revision, true);
  assert.equal(v3.revision_sequence, 2);
  assert.equal(v3.revises_quote_id, "q1");
  assert.equal(v3.rfq_revision, 2);

  // Revised payload carries the NEW totals and line-item values, not the original quote's.
  assert.equal(v3.subtotal_paise, 2050000);
  assert.equal(v3.tax_paise, 574000);
  assert.equal(v3.delivery_paise, 30000);
  assert.equal(v3.total_paise, 2654000);
  assert.equal(v3.items[0].unit_price_paise, 41000);
  assert.equal(v3.items[0].brand, "Coromandel");
  assert.equal(v3.items[0].quantity, 52);
  assert.equal(v3.items[0].material_name, "OPC 53 Grade Cement");

  // The original quote view is unchanged (revision does not mutate the prior row).
  assert.equal(v1.total_paise, 2521000);
  assert.equal(v1.items[0].unit_price_paise, 39000);
  assert.equal(v1.items[0].brand, "Ramco");
  assert.equal(v1.items[0].quantity, 50);
});

test("7.9 cumulative count matches a full RFQ re-query with duplicates, an inactive row, revision and shuffled order", () => {
  const cursorAfterQ3 = { created_at: "2027-01-01T10:10:00.000Z", quote_id: "q3", generation: 1 };

  // Dispatcher re-queries ALL quotes; q2 row is duplicated by a join/fan-out, qBad is inactive.
  const withDup = [q1, q2, q2, q3, q4, qRejected];
  const d = buildIncrementalDigest(withDup, cursorAfterQ3, { rfqId: RFQ, generation: 1, stage: "45" });

  assert.deepEqual(d.new_quotes.map((x) => x.id), ["q4"]); // only rows strictly after the HWM
  assert.equal(d.new_count, 1);
  assert.equal(d.cumulative_count, 4); // q1,q2,q3,q4 unique eligible; qBad excluded; q2 counted once
  assert.deepEqual(d.cumulative_vendor_ids, ["vA", "vB", "vC"]);
  assert.deepEqual(d.revision_quote_ids, []); // q4 is a first-time vendor; q3 is below the cursor

  // Same full re-query with no cursor: cumulative is unchanged, every eligible row is new.
  const all = buildIncrementalDigest([q1, q2, q3, q4, qRejected], null, { rfqId: RFQ, generation: 1, stage: "final" });
  assert.equal(all.cumulative_count, 4);
  assert.equal(all.new_count, 4);
  assert.deepEqual(all.new_quotes.map((x) => x.id), ["q1", "q2", "q3", "q4"]);

  // Shuffled input + repeated q2 + same cursor: identical window, counts and HWM (deterministic).
  const shuffled = [qRejected, q4, q1, q3, q2, q2];
  const d2 = buildIncrementalDigest(shuffled, cursorAfterQ3, { rfqId: RFQ, generation: 1, stage: "45" });
  assert.equal(d2.cumulative_count, d.cumulative_count);
  assert.equal(d2.new_count, d.new_count);
  assert.deepEqual(d2.new_quotes.map((x) => x.id), d.new_quotes.map((x) => x.id));
  assert.deepEqual(d2.high_water_mark, d.high_water_mark);
});

test("7.8 a late quote is retained and flagged at the boundary; an empty final window does not advance the HWM", () => {
  const d = buildIncrementalDigest([q2, q3, q4], null, {
    rfqId: RFQ, generation: 1, stage: "30",
    checkpointScheduledFor: "2027-01-01T10:10:00Z",
  });
  assert.equal(d.new_quotes.find((x) => x.id === "q2").late, false);
  assert.equal(d.new_quotes.find((x) => x.id === "q3").late, false); // equal time is on time
  assert.equal(d.new_quotes.find((x) => x.id === "q4").late, true);
  assert.deepEqual(d.late_quote_ids, ["q4"]);
  assert.ok(d.new_quotes.some((x) => x.id === "q4")); // late quote is retained, not dropped

  // Final stage after everything delivered: no new rows, cursor/cumulative unchanged, no reopen.
  const hwmQ4 = { created_at: "2027-01-01T10:20:00.000Z", quote_id: "q4", generation: 1 };
  const empty = buildIncrementalDigest([q1, q2, q3, q4], hwmQ4, {
    rfqId: RFQ, generation: 1, stage: "final",
    checkpointScheduledFor: "2027-01-01T10:15:00Z",
  });
  assert.equal(empty.new_count, 0);
  assert.equal(empty.cursor_advanced, false);
  assert.deepEqual(empty.new_quotes, []);
  assert.equal(empty.cumulative_count, 4);
  assert.deepEqual(empty.high_water_mark, { created_at: "2027-01-01T10:20:00.000Z", quote_id: "q4" });
  assert.deepEqual(empty.late_quote_ids, []);
});
