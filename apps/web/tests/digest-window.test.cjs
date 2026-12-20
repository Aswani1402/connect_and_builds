const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const Module = require("node:module");
const ts = require("typescript");

// Supported in-repo loader pattern: transpile the zero-dependency TypeScript
// domain module with the already-installed `typescript` API and compile it in
// an isolated CommonJS module context (no ts-node / no new dependency).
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
const { selectDigestWindow, normalizeCursor } = mod.exports;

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

function baseInput(over = {}) {
  return {
    rfqId: "rfq-1",
    generation: 2,
    stage: "15",
    quotes: [],
    previousCursor: null,
    previousCumulativeCount: 0,
    knownQuoteIds: [],
    ...over,
  };
}

describe("digest-window pure domain", () => {
  it("orders identical timestamps deterministically by quote id (tie-break)", () => {
    const rows = [q("q3", T1), q("q1", T1), q("q2", T1)];
    const r = selectDigestWindow(baseInput({ quotes: rows }));
    assert.deepEqual(r.newQuoteIds, ["q1", "q2", "q3"]);
    assert.equal(r.highWater.ts, T1);
    assert.equal(r.highWater.quote_id, "q3");
    assert.equal(r.cursorAdvanced, true);
  });

  it("selects only quotations strictly after the delivered (ts,id) cursor", () => {
    const cursor = { ts: T1, quote_id: "q2" };
    const rows = [
      q("old0", T0),                 // before cursor ts -> below
      q("q1", T1),                   // same ts, id < q2 -> below tie
      q("q3", T1),                   // same ts, id > q2 -> after
      q("qL", T2),                   // later ts -> after
      q("qR", T3, { status: "rejected" }), // after but inactive -> excluded
    ];
    const r = selectDigestWindow(baseInput({ quotes: rows, previousCursor: cursor }));
    assert.deepEqual(r.newQuoteIds, ["q3", "qL"]);
    assert.ok(r.belowCursorQuoteIds.includes("old0"));
    assert.ok(r.belowCursorQuoteIds.includes("q1"));
    assert.ok(r.inactiveQuoteIds.includes("qR"));
    assert.equal(r.counts.newCount, 2);
  });

  it("computes stable high-water mark and cumulative counts", () => {
    const r = selectDigestWindow(baseInput({
      quotes: [q("q3", T1), q("qL", T2)],
      previousCursor: { ts: T0, quote_id: "q0" },
      previousCumulativeCount: 10,
    }));
    assert.equal(r.highWater.ts, T2);
    assert.equal(r.highWater.quote_id, "qL");
    assert.equal(r.counts.newCount, 2);
    assert.equal(r.counts.cumulativeCount, 12);
    assert.equal(r.counts.previousCumulativeCount, 10);
  });

  it("does not advance the cursor or counts on an empty window", () => {
    const prev = { ts: T1, quote_id: "q2" };
    const r = selectDigestWindow(baseInput({
      quotes: [q("old0", T0)],
      previousCursor: prev,
      previousCumulativeCount: 7,
    }));
    assert.equal(r.empty, true);
    assert.equal(r.cursorAdvanced, false);
    assert.equal(r.counts.newCount, 0);
    assert.equal(r.counts.cumulativeCount, 7);
    assert.deepEqual(r.highWater, prev);
  });

  it("tags late quotations but does not drop them from the open window", () => {
    const r = selectDigestWindow(baseInput({
      stageScheduledFor: T1, // 10:05 cutoff
      quotes: [q("qOnTime", T0), q("qLate", T3)],
    }));
    assert.ok(r.newQuoteIds.includes("qLate"));
    assert.ok(r.newQuoteIds.includes("qOnTime"));
    assert.deepEqual(r.lateQuoteIds, ["qLate"]);
  });

  it("treats known quote ids as revisions/unchanged, never as new independent quotes", () => {
    const rows = [
      q("q100", T0, { fingerprint: "fp-new" }),  // known, changed fingerprint -> revision
      q("q200", T0, { fingerprint: "fp-same" }), // known, unchanged
      q("q300", T0, { fingerprint: "fp-x" }),    // known, no baseline fp -> already delivered
    ];
    const r = selectDigestWindow(baseInput({
      quotes: rows,
      knownQuoteIds: ["q100", "q200", "q300"],
      knownQuoteFingerprints: { q100: "fp-old", q200: "fp-same" },
    }));
    assert.deepEqual(r.newQuoteIds, []);
    assert.deepEqual(r.revisedQuoteIds, ["q100"]);
    assert.deepEqual(r.unchangedQuoteIds, ["q200"]);
    assert.deepEqual(r.alreadyDeliveredQuoteIds, ["q300"]);
    assert.equal(r.counts.newCount, 0);
    assert.equal(r.counts.cumulativeCount, 0);
  });

  it("deduplicates repeated identical quote input within a batch", () => {
    const once = q("q400", T2);
    const r = selectDigestWindow(baseInput({ quotes: [once, { ...once }, { ...once }] }));
    assert.deepEqual(r.newQuoteIds, ["q400"]);
    assert.deepEqual(r.duplicateQuoteIds, ["q400"]);
    assert.equal(r.counts.newCount, 1);
    assert.equal(r.counts.cumulativeCount, 1);
  });

  it("produces deterministic dedupe and content keys; content changes with the window", () => {
    const input = baseInput({ rfqId: "rfq-9", generation: 3, stage: "30", quotes: [q("q1", T1), q("q2", T2)] });
    const a = selectDigestWindow(input);
    const b = selectDigestWindow({ ...input, quotes: [q("q2", T2), q("q1", T1)] }); // shuffled
    assert.equal(a.dedupeKey, "evt_digest_rfq-9_g3_30");
    assert.equal(a.dedupeKey, b.dedupeKey);
    assert.equal(a.contentKey, b.contentKey);

    const changed = selectDigestWindow(baseInput({
      rfqId: "rfq-9", generation: 3, stage: "30", quotes: [q("q1", T1), q("q9", T3)],
    }));
    assert.notEqual(a.contentKey, changed.contentKey);
  });

  it("rejects stale older-generation windows without advancing the cursor", () => {
    const prev = { ts: T0, quote_id: "q0" };
    const r = selectDigestWindow(baseInput({
      generation: 2,
      currentGeneration: 3,
      previousCursor: prev,
      quotes: [q("q1", T2)],
    }));
    assert.equal(r.staleGeneration, true);
    assert.equal(r.ok, false);
    assert.equal(r.counts.newCount, 0);
    assert.equal(r.cursorAdvanced, false);
    assert.deepEqual(r.highWater, prev);
    assert.deepEqual(r.newQuoteIds, []);
  });

  it("normalizes invalid and missing cursors safely", () => {
    assert.deepEqual(normalizeCursor(null), { ts: null, quote_id: null });
    assert.deepEqual(normalizeCursor(undefined), { ts: null, quote_id: null });
    // unparseable timestamp drops the dangling id and reseeds from the beginning
    assert.deepEqual(normalizeCursor({ ts: "not-a-date", quote_id: "x" }), { ts: null, quote_id: null });
    // valid ts with blank id -> ts-only cursor
    assert.deepEqual(normalizeCursor({ ts: T1, quote_id: "  " }), { ts: T1, quote_id: null });

    const r = selectDigestWindow(baseInput({
      previousCursor: { ts: "garbage", quote_id: "qX" },
      quotes: [q("q1", T1), q("q2", T2)],
    }));
    assert.equal(r.highWater.ts, T2);
    assert.equal(r.highWater.quote_id, "q2");
    assert.deepEqual(r.newQuoteIds, ["q1", "q2"]);
  });

  it("reports incomplete rows and inactive statuses without counting them or moving HWM", () => {
    const r = selectDigestWindow(baseInput({
      quotes: [
        { created_at: T1, vendor_id: "v", status: "submitted" }, // missing id
        q("qBadTs", null),                                       // bad timestamp
        q("qC", T2, { status: "cancelled" }),
        q("qW", T2, { status: "withdrawn" }),
        q("qR", T2, { status: "rejected" }),
        q("qOk", T2, { status: "weird-unknown" }),               // unknown status not dropped
      ],
    }));
    const reasons = r.incompleteQuotes.map((x) => x.reason).sort();
    assert.deepEqual(reasons, ["missing_id", "missing_or_invalid_timestamp"]);
    assert.deepEqual(r.inactiveQuoteIds.sort(), ["qC", "qR", "qW"]);
    assert.ok(r.newQuoteIds.includes("qOk"));
    assert.ok(!r.newQuoteIds.some((id) => ["qC", "qR", "qW", "qBadTs"].includes(id)));
    // HWM comes only from the eligible selected quote qOk.
    assert.equal(r.highWater.quote_id, "qOk");
  });

  it("keeps independent cursors per generation and does not share state", () => {
    const g2 = selectDigestWindow(baseInput({
      generation: 2, stage: "15",
      previousCursor: { ts: T0, quote_id: "q0" },
      quotes: [q("a", T1)],
    }));
    const g3 = selectDigestWindow(baseInput({
      generation: 3, stage: "15",
      previousCursor: null,
      quotes: [q("b", T2)],
    }));
    assert.equal(g2.generation, 2);
    assert.equal(g3.generation, 3);
    assert.equal(g2.highWater.quote_id, "a");
    assert.equal(g3.highWater.quote_id, "b");
    assert.notEqual(g2.dedupeKey, g3.dedupeKey);
  });
});
