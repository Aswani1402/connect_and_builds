/*
 * Isolated Workstream A tests for Item 6 (generation protection) and Item 7
 * (deduplication / revisions) at the PURE DOMAIN level of digest-window.ts.
 *
 * This file is additive and isolated: it does NOT modify digest-window.ts,
 * integrations.ts, migrations or any existing test. It uses the same in-repo
 * zero-dependency TypeScript transpile loader as digest-window.test.cjs.
 *
 * These tests prove domain selection / identity / cursor behaviour only.
 * They do NOT execute PostgreSQL, the outbox delivery state machine, the
 * PL/pgSQL extension function or the Next.js/Neon dispatcher; those SQL and
 * multi-worker guarantees are source-inspected and reported as PG-unverified.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

const WEB_ROOT = path.resolve(__dirname, "..");
const TS_FILE = path.join(WEB_ROOT, "src", "lib", "digest-window.ts");
const source = fs.readFileSync(TS_FILE, "utf8");
const transpiled = ts.transpileModule(source, {
  fileName: "digest-window.ts",
  compilerOptions: {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    esModuleInterop: true,
    skipLibCheck: true,
    strict: false,
  },
});
if (transpiled.diagnostics && transpiled.diagnostics.length) {
  throw new Error(ts.formatDiagnostics(transpiled.diagnostics, {
    getCurrentDirectory: () => WEB_ROOT,
    getCanonicalFileName: (f) => f,
    getNewLine: () => "\n",
  }));
}
const mod = new Module(TS_FILE, module);
mod.filename = TS_FILE;
mod.paths = Module._nodeModulePaths(path.dirname(TS_FILE));
mod._compile(transpiled.outputText, TS_FILE);
const { selectDigestWindow } = mod.exports;

const T0 = "2026-12-20T10:00:00.000Z";
const T1 = "2026-12-20T10:05:00.000Z";
const T2 = "2026-12-20T10:06:00.000Z";
const T3 = "2026-12-20T10:30:00.000Z";

function q(id, created_at, extra = {}) {
  return {
    id,
    created_at,
    vendor_id: `v-${id}`,
    status: "submitted",
    fingerprint: `fp-${id}`,
    ...extra,
  };
}

function win(over = {}) {
  return selectDigestWindow({
    rfqId: "rfq-1",
    generation: 2,
    stage: "15",
    quotes: [],
    previousCursor: null,
    previousCumulativeCount: 0,
    knownQuoteIds: [],
    ...over,
  });
}

describe("Items 6/7 isolated — digest-window domain", () => {
  it("6.1/7.1 stable event identity embeds rfq, generation and stage; key space is unique", () => {
    const stages = ["15", "30", "45", "final"];
    const gens = [1, 2, 3];
    const keys = new Set();
    for (const g of gens) {
      for (const s of stages) {
        const r = win({ rfqId: "rfqX", generation: g, stage: s, quotes: [] });
        const expected = `evt_digest_rfqX_g${g}_${s}`;
        assert.equal(r.dedupeKey, expected);
        keys.add(r.dedupeKey);
      }
    }
    assert.equal(keys.size, stages.length * gens.length); // 12 distinct checkpoint identities

    const otherRfq = win({ rfqId: "rfqY", generation: 1, stage: "15", quotes: [] });
    assert.notEqual(otherRfq.dedupeKey, "evt_digest_rfqX_g1_15");
    assert.equal(otherRfq.dedupeKey, "evt_digest_rfqY_g1_15");
  });

  it("6.2/6.7 stale older-generation window emits no event id and preserves cursor/count", () => {
    const prev = { ts: T0, quote_id: "q0" };
    const r = win({
      generation: 2,
      currentGeneration: 3,
      previousCursor: prev,
      previousCumulativeCount: 5,
      quotes: [q("q1", T2)],
    });
    assert.equal(r.ok, false);
    assert.equal(r.staleGeneration, true);
    assert.equal(r.rfqId, "rfq-1");
    assert.equal(r.generation, 2); // echoes the window's own (stale) generation
    assert.equal(r.dedupeKey, null); // no valid current-checkpoint event identity
    assert.deepEqual(r.newQuoteIds, []);
    assert.deepEqual(r.highWater, { ts: T0, quote_id: "q0" }); // cursor untouched
    assert.equal(r.cursorAdvanced, false);
    assert.equal(r.counts.newCount, 0);
    assert.equal(r.counts.cumulativeCount, 5); // prior cumulative preserved
  });

  it("6.2 equal generation is current; omitting currentGeneration opts out of the guard", () => {
    const current = win({ generation: 3, currentGeneration: 3, quotes: [q("a", T1)] });
    assert.equal(current.staleGeneration, false);
    assert.equal(current.ok, true);
    assert.deepEqual(current.newQuoteIds, ["a"]);

    // Adapter did not supply an RFQ current generation: pure domain stays backward compatible.
    const noCurrent = win({ generation: 1, quotes: [q("b", T1)] });
    assert.equal(noCurrent.staleGeneration, false);
    assert.equal(noCurrent.ok, true);
  });

  it("6.4 generations keep independent event keys, cursors and counts", () => {
    const g2 = win({
      generation: 2, stage: "15",
      previousCursor: { ts: T0, quote_id: "q0" },
      quotes: [q("a", T1)],
    });
    const g3 = win({
      generation: 3, stage: "15",
      previousCursor: null,
      quotes: [q("b", T2)],
    });
    assert.equal(g2.generation, 2);
    assert.equal(g3.generation, 3);
    assert.equal(g2.dedupeKey, "evt_digest_rfq-1_g2_15");
    assert.equal(g3.dedupeKey, "evt_digest_rfq-1_g3_15");
    assert.notEqual(g2.dedupeKey, g3.dedupeKey);
    assert.equal(g2.highWater.quote_id, "a");
    assert.equal(g3.highWater.quote_id, "b");
    assert.equal(g2.counts.cumulativeCount, 1);
    assert.equal(g3.counts.cumulativeCount, 1);
  });

  it("7.2 repeated dispatch / post-delivery re-drive keeps the same logical event id and no new quotes", () => {
    const input = {
      rfqId: "rfq-1", generation: 1, stage: "30",
      previousCursor: null, knownQuoteIds: [],
      quotes: [q("q1", T1), q("q2", T2)],
    };
    const first = selectDigestWindow(input);
    assert.deepEqual(first.newQuoteIds, ["q1", "q2"]);
    const eventId = first.dedupeKey;
    assert.equal(eventId, "evt_digest_rfq-1_g1_30");

    // Identical re-selection (duplicate scheduler/dispatcher tick) is the same logical event.
    const repeated = selectDigestWindow(input);
    assert.equal(repeated.dedupeKey, eventId);
    assert.equal(repeated.contentKey, first.contentKey);
    assert.deepEqual(repeated.newQuoteIds, ["q1", "q2"]);

    // After delivery the cursor advanced and ids are known; a re-drive emits no new quotes
    // yet the checkpoint's stable logical event id is unchanged.
    const redrive = selectDigestWindow({
      ...input,
      previousCursor: first.highWater,
      knownQuoteIds: ["q1", "q2"],
      previousCumulativeCount: 2,
    });
    assert.deepEqual(redrive.newQuoteIds, []);
    assert.equal(redrive.dedupeKey, eventId);
    assert.equal(redrive.counts.newCount, 0);
    assert.equal(redrive.counts.cumulativeCount, 2);
  });

  it("7.3 duplicate quote ids in a batch are de-duplicated deterministically regardless of order", () => {
    const rows = [q("q1", T1), q("q2", T2), q("q1", T1), q("q3", T3), q("q2", T2)];
    const r = win({ quotes: rows });
    assert.deepEqual(r.newQuoteIds, ["q1", "q2", "q3"]);
    assert.deepEqual([...r.duplicateQuoteIds].sort(), ["q1", "q2"]);
    assert.equal(r.counts.newCount, 3);

    const shuffled = [rows[3], rows[0], rows[4], rows[1], rows[2]];
    const r2 = win({ quotes: shuffled });
    assert.deepEqual(r2.newQuoteIds, r.newQuoteIds);
    assert.equal(r2.contentKey, r.contentKey); // sorted keyset identity is order-independent
  });

  it("7.4/7.5 known ids after the old cursor are never new; revised/unchanged/delivered buckets do not inflate count", () => {
    const r = win({
      previousCursor: { ts: T0, quote_id: "q0" }, // all rows are after this timestamp...
      previousCumulativeCount: 0,
      knownQuoteIds: ["qRev", "qSame", "qDel"],
      knownQuoteFingerprints: { qRev: "fp-old", qSame: "fp-same" },
      quotes: [
        q("qNew", T2, { fingerprint: "fp-new" }), // unknown id -> the only new quote
        q("qRev", T1, { fingerprint: "fp-changed" }),
        q("qSame", T1, { fingerprint: "fp-same" }),
        q("qDel", T1, { fingerprint: "fp-whatever" }),
      ],
    });
    assert.deepEqual(r.newQuoteIds, ["qNew"]); // identity precedence: known ids are not new even past cursor
    assert.deepEqual(r.revisedQuoteIds, ["qRev"]);
    assert.deepEqual(r.unchangedQuoteIds, ["qSame"]);
    assert.deepEqual(r.alreadyDeliveredQuoteIds, ["qDel"]);
    assert.equal(r.counts.newCount, 1);
    assert.equal(r.counts.cumulativeCount, 1); // known revisions/replays are not double counted
  });

  it("7.7 inactive statuses are excluded with case/whitespace normalization; unknown and missing status stay eligible", () => {
    const r = win({
      quotes: [
        q("qC", T2, { status: "cancelled" }),
        q("qW", T2, { status: "WITHDRAWN" }),
        q("qR", T2, { status: " Rejected " }),
        q("qUnknown", T2, { status: "weird-status" }),
        q("qMissing", T2, { status: "" }),
      ],
    });
    assert.deepEqual([...r.inactiveQuoteIds].sort(), ["qC", "qR", "qW"]);
    assert.deepEqual(r.newQuoteIds.sort(), ["qMissing", "qUnknown"]); // fail-open: never silently drop unknown/blank status
    assert.equal(r.counts.newCount, 2);
  });

  it("7.8 late quotes are tagged and retained; an empty/final re-window never advances the cursor", () => {
    const late = win({
      stage: "30",
      stageScheduledFor: T1, // 10:05 cutoff
      quotes: [q("qOnTime", T0), q("qLate", T3)],
    });
    assert.ok(late.newQuoteIds.includes("qLate"));
    assert.ok(late.newQuoteIds.includes("qOnTime"));
    assert.deepEqual(late.lateQuoteIds, ["qLate"]);

    // Final stage re-run with only below-cursor/old rows: no new window, no HWM move, no reopen signal.
    const hwm = { ts: T3, quote_id: "qLate" };
    const empty = win({
      stage: "final",
      stageScheduledFor: T1,
      previousCursor: hwm,
      previousCumulativeCount: 2,
      quotes: [q("old", T0)],
    });
    assert.equal(empty.ok, true);
    assert.equal(empty.stage, "final");
    assert.equal(empty.empty, true);
    assert.equal(empty.cursorAdvanced, false);
    assert.deepEqual(empty.highWater, hwm);
    assert.equal(empty.counts.cumulativeCount, 2);
    assert.deepEqual(empty.lateQuoteIds, []); // below-cursor rows are not re-tagged/re-emitted
  });
});
