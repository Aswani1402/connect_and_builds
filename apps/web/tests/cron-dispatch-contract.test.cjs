/**
 * Stage 5 / Item 5 — Vercel cron -> BFF dispatch path source contract.
 *
 * These are dependency-free source-contract tests (node:test + fs only). They prove,
 * from the checked-in source, the exact production request path and auth boundary:
 *
 *   vercel.json cron (GET /api/v1/integrations/webhooks/dispatch-due)
 *     -> Next.js catch-all route.ts GET branch -> runScheduledCron(req)
 *     -> handleCronDispatch(req)  (CRON_SECRET Bearer / x-cron-secret, timing-safe)
 *     -> native TS dispatchDueComparisonJobs + retryDueWebhookDeliveries (direct Postgres)
 *
 * The POST dispatch-due branch is the builder-session manual path
 * (requireUser + requireBuilder). The FastAPI POST /integrations/webhooks/dispatch-due
 * is the separate JWT portal/parity surface and does NOT trust CRON_SECRET.
 *
 * They are NOT live Vercel/Postgres runtime tests; production deployment and PG
 * locking/backoff remain unverified outside the disposable SQLite/Python suites.
 */
const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..", "..");

const read = (p) => fs.readFileSync(p, "utf8").replace(/\r\n/g, "\n");

const vercel = JSON.parse(read(path.join(REPO_ROOT, "vercel.json")));
const routeTs = read(path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts"));
const integrationsTs = read(path.join(WEB_ROOT, "src", "lib", "integrations.ts"));
const pyIntegrations = read(path.join(REPO_ROOT, "apps", "api", "src", "modules", "integrations.py"));
const pyWebhooks = read(path.join(REPO_ROOT, "apps", "api", "src", "core", "webhooks.py"));
const pyClaims = read(path.join(REPO_ROOT, "apps", "api", "src", "core", "webhook_claims.py"));

function sliceBetween(text, startMarker, endMarker = "\n}\n") {
  const start = text.indexOf(startMarker);
  assert.ok(start !== -1, `start marker not found: ${startMarker}`);
  const end = text.indexOf(endMarker, start);
  assert.ok(end !== -1, `end marker not found after: ${startMarker}`);
  return text.slice(start, end);
}

describe("Vercel cron target", () => {
  it("schedules the daily GET dispatch-due cron against the BFF path", () => {
    const crons = Array.isArray(vercel.crons) ? vercel.crons : [];
    const cron = crons.find(
      (c) => typeof c.path === "string" && c.path.includes("/api/v1/integrations/webhooks/dispatch-due")
    );
    assert.ok(cron, "vercel.json must register the dispatch-due cron path");
    assert.equal(cron.schedule, "0 0 * * *");
  });
});

describe("route.ts dispatch-due wiring (single cron runner + manual POST)", () => {
  it("maps GET to the cron runner and POST to the builder-session manual path", () => {
    assert.match(routeTs, /p1 === "webhooks"/);
    assert.match(routeTs, /p2 === "dispatch-due"/);
    assert.match(routeTs, /method === "GET"/);
    assert.match(routeTs, /method === "POST"/);

    // GET (Vercel cron) delegates to the single scheduled-cron wrapper.
    assert.ok(routeTs.includes("return runScheduledCron(req);"));
    const wrapper = sliceBetween(routeTs, "async function runScheduledCron");
    assert.ok(wrapper.includes("handleCronDispatch(req)"));

    // POST is an authenticated builder manual dispatch, not the cron secret path.
    assert.ok(routeTs.includes("requireUser(req)"));
    assert.ok(routeTs.includes("requireBuilder(user)"));
    assert.ok(routeTs.includes("dispatchDueComparisonJobs(user"));
    assert.ok(routeTs.includes("dispatched_count: jobs.length"));
  });

  it("references the cron handler exactly once as the BFF cron entry implementation", () => {
    assert.equal((integrationsTs.match(/export async function handleCronDispatch/g) || []).length, 1);
    assert.ok(routeTs.includes("handleCronDispatch"));
  });
});

describe("handleCronDispatch CRON_SECRET auth and native (non-proxied) dispatch", () => {
  const cron = sliceBetween(integrationsTs, "export async function handleCronDispatch");

  it("fails closed with 503 when CRON_SECRET is unset", () => {
    assert.ok(cron.includes("CRON_SECRET"));
    assert.ok(cron.includes("503"));
    assert.ok(cron.includes("is not configured"));
  });

  it("accepts Bearer or x-cron-secret and rejects bad credentials with 401", () => {
    assert.ok(cron.includes("authorization"));
    assert.ok(cron.toLowerCase().includes("bearer "));
    assert.ok(cron.includes("x-cron-secret"));
    assert.ok(cron.includes("timingSafeEqual"));
    assert.ok(cron.includes("401"));
    assert.ok(cron.includes("Invalid cron credentials"));
  });

  it("runs native TS dispatch + outbox retry and returns counts on success", () => {
    assert.ok(cron.includes("dispatchDueComparisonJobs("));
    assert.ok(cron.includes("retryDueWebhookDeliveries("));
    assert.ok(cron.includes("dispatched_count"));
    assert.ok(cron.includes("retried_deliveries"));
    assert.ok(cron.includes("errResp(503"));
    assert.ok(cron.includes("errResp(401"));
  });

  it("terminates cron auth at the BFF and does not proxy/forward the secret to Python", () => {
    // No upstream HTTP call / Python base URL inside the cron handler: it uses the
    // local TS + direct-Postgres implementations, so CRON_SECRET is never forwarded.
    assert.ok(!/fetch\s*\(/.test(cron), "cron handler must not perform an upstream fetch");
    assert.ok(!cron.includes("localhost:8000"));
    assert.ok(!cron.includes("127.0.0.1:8000"));
    assert.ok(!/PYTHON_API|FASTAPI|BACKEND_URL/.test(cron));
  });
});

describe("Python parity surface stays portal/JWT-only (no cron-secret trust)", () => {
  it("gates POST dispatch-due behind builder roles and has no CRON_SECRET path", () => {
    assert.ok(pyIntegrations.includes('@router.post("/webhooks/dispatch-due")'));
    assert.ok(pyIntegrations.includes("require_roles("));
    assert.ok(pyIntegrations.includes("dispatch_due_comparison_jobs("));
    assert.ok(!/CRON_SECRET/i.test(pyIntegrations), "FastAPI must not validate Vercel CRON_SECRET");
    assert.ok(!/x-cron-secret/i.test(pyIntegrations), "FastAPI must not trust the BFF cron header");
  });

  it("wires bounded scheduled-job failure release in the Python dispatcher", () => {
    assert.ok(pyWebhooks.includes("def dispatch_due_comparison_jobs"));
    assert.ok(pyWebhooks.includes("release_scheduled_job_after_failure("));
    assert.ok(pyClaims.includes("def release_scheduled_job_after_failure"));
    assert.ok(pyClaims.includes("MAX_SCHEDULED_JOB_ATTEMPTS = 5"));
    assert.ok(pyClaims.includes("JOB_RETRY_BACKOFF_SECONDS"));
    assert.ok(pyClaims.includes('"failed"'));
    // Ownership-guarded terminal/retry transition preserves lease protections.
    assert.ok(pyClaims.includes("guarded_update_scheduled_job"));
    assert.ok(pyClaims.includes("lease_version"));
    assert.ok(pyClaims.includes("claim_id"));
  });
});

// ---------------------------------------------------------------------------
// Phase 1 — Durable delivered-outbox -> digest-checkpoint recovery.
// Source-contract tests (node:test + fs only). They prove the bounded sweep,
// strict event-id parse, idempotent/guarded reconciliation and no-HTTP recovery
// are wired into the TS cron path. They are NOT live Postgres/Vercel tests; the
// DB state machine is covered by the Python SQLite suites for the analogous
// path and remains PostgreSQL-unverified for the TS BFF.
// ---------------------------------------------------------------------------
describe("Phase1 durable delivered digest recovery (source contract)", () => {
  const src = integrationsTs;
  const n = src.replace(/\s+/g, " ");

  const sweepStart = src.indexOf("export async function recoverDeliveredDigestCheckpoints");
  const sweepEnd = src.indexOf("\n}\n", sweepStart);
  const sweep = sweepStart !== -1 && sweepEnd !== -1 ? src.slice(sweepStart, sweepEnd) : "";

  const recStart = src.indexOf("async function reconcileDigestCheckpointFromDelivery");
  const recEnd = src.indexOf("\n}\n", recStart);
  const reconcileBody = recStart !== -1 && recEnd !== -1 ? src.slice(recStart, recEnd) : "";

  it("defines a bounded sweep exported for the cron flow", () => {
    assert.ok(sweepStart !== -1, "recoverDeliveredDigestCheckpoints must exist");
    assert.ok(sweep.includes("batch_size: batchSize"));
    assert.ok(sweep.includes("Math.min(Math.max(1, Math.trunc(num(options.batchSize) || 100)), 200)"));
    assert.ok(n.includes("recoverDeliveredDigestCheckpoints({ batchSize: 100 })"));
    assert.ok(n.includes("digest_recovery"));
  });

  it("1. selects only delivered, non-null-time digest outbox rows with the strict prefix", () => {
    assert.ok(sweep.includes("from webhook_deliveries d"));
    assert.ok(/where d\.status = 'delivered'/.test(sweep));
    assert.ok(sweep.includes("d.delivered_at is not null"));
    assert.ok(sweep.includes("d.event_id like 'evt_job_whj_digest_%'"));
    assert.ok(sweep.includes("order by d.delivered_at asc"));
    assert.ok(sweep.includes("limit $1"));
  });

  it("2. excludes rows whose checkpoint is already delivered (idempotent re-run)", () => {
    assert.ok(sweep.includes("not exists"));
    assert.ok(sweep.includes("rfq_digest_checkpoints"));
    assert.ok(sweep.includes("c.job_id = substring(d.event_id from 9)"));
    assert.ok(sweep.includes("c.status = 'delivered'"));
    assert.ok(sweep.includes("c.delivered_at is not null"));
    // reconcile itself also no-ops on an already-delivered checkpoint.
    assert.ok(reconcileBody.includes('return { action: "already_delivered", jobId }'));
    assert.ok(reconcileBody.includes("status === \"delivered\" || cp.delivered_at"));
  });

  it("3+4. superseded and cancelled checkpoints are terminal no-ops", () => {
    assert.ok(reconcileBody.includes('status === "superseded" || status === "cancelled"'));
    assert.ok(reconcileBody.includes('return { action: "obsolete_terminal", jobId }'));
    assert.ok(sweep.includes("obsolete_terminal"));
  });

  it("5. old-generation delivery is skipped, never advanced", () => {
    assert.ok(reconcileBody.includes("if (cpGen < rfqGen)"));
    assert.ok(reconcileBody.includes('return { action: "old_generation_skipped", jobId }'));
    assert.ok(sweep.includes("old_generation_skipped"));
    // Conditional UPDATE pins exact RFQ generation equality, not a lower-bound range.
    assert.ok(reconcileBody.includes("and generation = $4"));
    assert.ok(!reconcileBody.includes("generation >= $4"));
  });

  it("6. missing checkpoint is safely reported, not thrown", () => {
    assert.ok(reconcileBody.includes("if (!cp)"));
    assert.ok(reconcileBody.includes('return { action: "checkpoint_missing", jobId }'));
    assert.ok(sweep.includes("checkpoint_missing"));
  });

  it("7. malformed event id is skipped via the strict parser", () => {
    assert.ok(src.includes("function parseDigestJobIdFromEventId"));
    assert.ok(src.includes('DIGEST_JOB_EVENT_PREFIX = "evt_job_whj_digest_"'));
    assert.ok(src.includes('DIGEST_JOB_ID_FROM_EVENT_PREFIX = "evt_job_"'));
    assert.ok(src.includes("id.startsWith(DIGEST_JOB_EVENT_PREFIX)"));
    assert.ok(src.includes("id.slice(DIGEST_JOB_ID_FROM_EVENT_PREFIX.length)"));
    assert.ok(src.includes('jobId.startsWith("whj_digest_")'));
    assert.ok(sweep.includes("parseDigestJobIdFromEventId(d?.event_id)"));
    assert.ok(sweep.includes("if (!jobId)"));
    assert.ok(sweep.includes("malformed_event"));
  });

  it("8+9. pending and retrying outbox rows are never selected by recovery", () => {
    assert.ok(/where d\.status = 'delivered'/.test(sweep));
    assert.ok(!sweep.includes("'retrying'"), "recovery must not scan retrying deliveries");
    assert.ok(!/d\.status\s*=\s*'pending'/.test(sweep), "recovery must not scan pending deliveries");
    // HTTP retry is a separate function, not invoked by the sweep.
    assert.ok(!/retryDueWebhookDeliveries\s*\(/.test(sweep));
  });

  it("10. repeated execution advances at most once via guarded conditional UPDATE", () => {
    assert.ok(reconcileBody.includes("status not in ('delivered', 'superseded', 'cancelled')"));
    assert.ok(reconcileBody.includes("coalesce(delivered_at, now())"));
    assert.ok(reconcileBody.includes("returning id, status, delivered_at"));
    assert.ok(reconcileBody.includes('"advanced_to_delivered"'));
    assert.ok(reconcileBody.includes('"guarded_noop"'));
    assert.ok(sweep.includes("recovery_count"));
  });

  it("11. concurrent/stale workers cannot overwrite newer checkpoint state", () => {
    // The single row-level conditional UPDATE + status/generation predicates are the
    // TS concurrency guard; stale owners affect zero rows and get guarded_noop.
    assert.ok(reconcileBody.includes("update rfq_digest_checkpoints"));
    assert.ok(reconcileBody.includes("where id = $1"));
    assert.ok(reconcileBody.includes("and status not in ('delivered', 'superseded', 'cancelled')"));
    // Exact generation equality, never a lower-bound range against the current RFQ generation.
    assert.ok(reconcileBody.includes("and generation = $4"));
    assert.ok(!reconcileBody.includes("generation >= $4"));
    // Exact event<->checkpoint<->RFQ three-way correspondence is enforced before any write.
    assert.ok(reconcileBody.includes("event_checkpoint_generation_mismatch"));
    assert.ok(reconcileBody.includes("old_generation_skipped"));
    assert.ok(reconcileBody.includes("future_generation_anomaly_skipped"));
    assert.ok(reconcileBody.includes("generation_data_invalid"));
    assert.ok(sweep.includes("guarded_noop"));
    assert.ok(sweep.includes("already_delivered"));
  });

  it("12. recovery never invokes HTTP transport; it only re-runs SQL reconciliation", () => {
    assert.ok(sweep.includes("reconcileDigestCheckpointFromDelivery(d)"));
    assert.ok(!/attemptDelivery\s*\(/.test(sweep), "sweep must not call attemptDelivery");
    assert.ok(!/activeWebhookTransport\s*\(/.test(sweep), "sweep must not call the webhook transport");
    assert.ok(!/postWebhookSafely\s*\(/.test(sweep), "sweep must not POST");
    assert.ok(!/\bfetch\s*\(/.test(sweep), "sweep must not fetch");
    // per-row and outer isolation: a failure never propagates / fails the cron.
    assert.ok(sweep.includes("try {"));
    assert.ok(sweep.includes("} catch"));
    assert.ok(sweep.includes("summary.errors"));
    assert.ok(n.includes("digest_recovery_failed"));
  });

  it("13. malformed/missing payload HWM/counts fail safe and never overwrite good state", () => {
    // Payload is parsed defensively; parse failure yields nulls, never a throw.
    assert.ok(reconcileBody.includes("JSON.parse"));
    assert.ok(/catch\s*\{/.test(reconcileBody));
    // COALESCE preserves existing checkpoint cursor/counts when payload values are null.
    assert.ok(reconcileBody.includes("last_quote_created_at = coalesce($5::timestamptz, last_quote_created_at)"));
    assert.ok(reconcileBody.includes("last_quote_id = coalesce($6, last_quote_id)"));
    assert.ok(reconcileBody.includes("cumulative_count = coalesce($7::int, cumulative_count)"));
    assert.ok(reconcileBody.includes("new_count = coalesce($8::int, new_count)"));
    // The immutable outbox body is never rewritten by checkpoint reconciliation.
    const updateSlice = reconcileBody.slice(
      reconcileBody.indexOf("update rfq_digest_checkpoints"),
      reconcileBody.indexOf("returning id, status, delivered_at")
    );
    assert.ok(!updateSlice.includes("payload_json"), "checkpoint UPDATE must not rewrite outbox payload_json");
  });
});

// ---------------------------------------------------------------------------
// Generation-safety audit — adversarial event/checkpoint/RFQ generation cases.
// Source-contract tests over the guarded reconcile UPDATE (no live DB). They
// prove every rejected generation combination returns BEFORE the checkpoint
// write, uses exact (not range) generation identity, and fails closed on
// missing/malformed generation data.
// ---------------------------------------------------------------------------
describe("Phase1 reconcile generation guard — adversarial contract", () => {
  const src = integrationsTs;
  const recStart = src.indexOf("async function reconcileDigestCheckpointFromDelivery");
  const recEnd = src.indexOf("\n}\n", recStart);
  const body = recStart !== -1 && recEnd !== -1 ? src.slice(recStart, recEnd) : "";
  const updateIdx = body.indexOf("update rfq_digest_checkpoints");
  const idx = (m) => body.indexOf(m);
  const beforeUpdate = (m) => {
    const i = idx(m);
    return i !== -1 && updateIdx !== -1 && i < updateIdx;
  };

  it("reconcile body and guarded UPDATE are present", () => {
    assert.ok(recStart !== -1 && recEnd !== -1, "reconcile function must exist");
    assert.ok(updateIdx !== -1, "checkpoint UPDATE must exist");
    assert.ok(body.includes("where id = $1"));
    assert.ok(body.includes("and status not in ('delivered', 'superseded', 'cancelled')"));
    assert.ok(body.includes("and generation = $4"));
    assert.ok(!body.includes("generation >= $4"), "range predicate must be replaced by exact equality");
  });

  it("case 1: event=2 checkpoint=2 RFQ=2 is the valid exact-correspondence path", () => {
    // No reject marker may sit between the three-way guards and the UPDATE for equal gens;
    // the exact equality predicate + active status guard permit the single advance.
    for (const m of [
      "generation_data_invalid",
      "event_checkpoint_generation_mismatch",
      "old_generation_skipped",
      "future_generation_anomaly_skipped",
    ]) {
      // markers exist as branches; for the valid path none is forced, but the UPDATE is reachable
      // after the guard block (source order: all early returns precede the payload/UPDATE).
      assert.ok(idx(m) < updateIdx, `${m} branch must be an early return before any write`);
    }
    assert.ok(body.includes("eventGen === cpGen === rfqGen") || body.includes("eventGen !== cpGen"));
    assert.ok(body.includes("and generation = $4"));
  });

  it("case 2: event gen2 vs checkpoint gen3 / RFQ gen3 -> identity mismatch, no write", () => {
    assert.ok(beforeUpdate('return { action: "event_checkpoint_generation_mismatch", jobId }'));
    // exact event<->checkpoint parse drives the mismatch; never a range pass.
    assert.ok(body.includes("const eventGen"));
    assert.ok(body.includes("eventGen !== cpGen"));
  });

  it("case 3: event gen3 vs obsolete checkpoint gen2 / RFQ gen3 -> mismatch then old-gen skip, no write", () => {
    assert.ok(beforeUpdate('return { action: "event_checkpoint_generation_mismatch", jobId }'));
    assert.ok(beforeUpdate('return { action: "old_generation_skipped", jobId }'));
    assert.ok(body.includes("if (cpGen < rfqGen)"));
  });

  it("case 4: event/checkpoint gen2 vs RFQ gen3 (superseded by extension) -> old_generation_skipped", () => {
    assert.ok(beforeUpdate('return { action: "old_generation_skipped", jobId }'));
    // The stale lower-bound range that previously let 2>=3 style logic leak is gone.
    assert.ok(!body.includes("generation >= $4"));
    assert.ok(body.includes("and generation = $4"));
  });

  it("case 5: event/checkpoint gen3 vs RFQ gen2 (lifecycle anomaly) -> fail-closed skip, no write", () => {
    assert.ok(beforeUpdate('return { action: "future_generation_anomaly_skipped", jobId }'));
    assert.ok(body.includes("if (cpGen > rfqGen)"));
    // Exact equality means a newer checkpoint can never satisfy the RFQ predicate.
    assert.ok(body.includes("and generation = $4"));
  });

  it("case 6: missing/malformed/conflicting generation data fails safely with no RFQ-default mask", () => {
    assert.ok(beforeUpdate('return { action: "generation_data_invalid", jobId }'));
    // The unsafe `rfq_generation ?? cpGen` default (which masked a missing RFQ join) is removed.
    assert.ok(!body.includes("rfq_generation ?? cpGen"));
    assert.ok(body.includes("finiteNum(cp.rfq_generation)"));
    assert.ok(body.includes("Number.isFinite"));
    // Malformed job-id generation suffix parses to NaN -> invalid, never advances.
    assert.ok(body.includes("_g(\\d+)_(?:15|30|45|final)"));
  });

  it("terminal delivered/superseded/cancelled early-returns also precede the write", () => {
    assert.ok(beforeUpdate('return { action: "already_delivered", jobId }'));
    assert.ok(beforeUpdate('return { action: "obsolete_terminal", jobId }'));
    // COALESCE payload safety remains: malformed HWM never nulls/overwrites good cursor state.
    assert.ok(body.includes("coalesce($5::timestamptz, last_quote_created_at)"));
    assert.ok(body.includes("coalesce($8::int, new_count)"));
  });
});
