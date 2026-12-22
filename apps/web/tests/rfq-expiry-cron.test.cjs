const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const routePath = path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts");
const cronPath = path.join(WEB_ROOT, "src", "lib", "integrations.ts");
const vercelPath = path.resolve(WEB_ROOT, "../../vercel.json");

const route = fs.readFileSync(routePath, "utf8").replace(/\r\n/g, "\n");
const cronLib = fs.readFileSync(cronPath, "utf8").replace(/\r\n/g, "\n");
const vercel = JSON.parse(fs.readFileSync(vercelPath, "utf8"));

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end >= 0, `missing end: ${endMarker}`);
  return source.slice(start, end);
}

const batch = between(route, "const RFQ_EXPIRY_BATCH_SIZE = 100;", "async function runScheduledCron");
const cronWrapper = between(route, "async function runScheduledCron", "async function declineVendorInvitation");
const cronGetRoute = between(route, 'if (p1 === "webhooks" && p2 === "dispatch-due" && method === "GET")', 'if (p1 === "webhooks" && p2 === "dispatch-due" && method === "POST")');
const manualExpire = between(route, "async function expireRfq(", "async function expireDueRfqs");

describe("automatic RFQ expiry cron", () => {
  it("reuses the existing Vercel daily cron instead of adding a scheduler", () => {
    assert.ok(Array.isArray(vercel.crons));
    assert.equal(vercel.crons.length, 1);
    assert.equal(vercel.crons[0].path, "/api/v1/integrations/webhooks/dispatch-due");
    assert.match(vercel.crons[0].schedule, /^[0-9*/,-]+\s+[0-9*/,-]+\s+\*\s+\*\s+\*$/);
    assert.match(cronGetRoute, /runScheduledCron\(req\)/);
    assert.match(cronWrapper, /handleCronDispatch\(req\)/);
    assert.match(route, /if \(p1 === "webhooks" && p2 === "dispatch-due" && method === "GET"\)/);
  });

  it("keeps cron authentication in the existing secret-verified handler and does not run expiry on failed auth", () => {
    assert.match(cronLib, /async function handleCronDispatch/);
    assert.match(cronLib, /const expected = String\(process\.env\.CRON_SECRET/);
    assert.match(cronLib, /timingSafeEqual/);
    assert.match(cronLib, /Invalid cron credentials/);
    assert.match(cronWrapper, /const response = await handleCronDispatch\(req\)/);
    assert.match(cronWrapper, /if \(response\.status === 200\)/);
    assert.match(cronWrapper, /await expireDueRfqs\(\)/);
    assert.ok(!cronGetRoute.includes("requireUser(req)"));
    assert.match(manualExpire, /existing\.org_id !== user\.org_id/);
    assert.match(manualExpire, /requireRole\(user, \["buyer", "admin"\]\)/);
  });

  it("selects only past-deadline open RFQs and excludes awarded quotes", () => {
    assert.match(batch, /from rfqs/);
    assert.match(batch, /lower\(coalesce\(status, ''\)\) in \('open', 'issued', 'active', 'submitted'\)/);
    assert.match(batch, /submission_deadline is not null/);
    assert.match(batch, /submission_deadline < current_date/);
    assert.match(batch, /not exists \(\s*select 1 from quotes q\s+where q\.rfq_id = rfqs\.id and lower\(q\.status\) = 'awarded'\s*\)/);
    assert.match(batch, /order by submission_deadline asc/);
    assert.match(batch, /const RFQ_EXPIRY_BATCH_SIZE = 100/);
    assert.match(batch, /limit \$\{limitPlaceholder\}/);
    for (const terminal of ["awarded", "cancelled", "closed", "expired"]) {
      assert.ok(!new RegExp(`in \\([^)]*'${terminal}'`).test(batch), `batch candidate filter should not include ${terminal}`);
    }
  });

  it("processes multiple RFQs sequentially with idempotent terminal updates and claim release", () => {
    assert.match(batch, /const dueRfqs = await sql<any>/);
    assert.match(batch, /for \(const row of dueRfqs\)/);
    assert.match(batch, /update rfqs r/);
    assert.match(batch, /set status = 'expired', updated_at = now\(\)/);
    assert.match(batch, /lower\(t\.status\) in \('open', 'issued', 'active', 'submitted'\)/);
    assert.match(batch, /t\.submission_deadline < current_date/);
    assert.match(batch, /delete from active_rfq_line_item_claims/);
    assert.match(batch, /on conflict|where c\.rfq_id = er\.id/);
    assert.match(batch, /\[rfqId, true, null\]/);
    assert.match(batch, /const attemptedIds = new Set<string>\(\)/);
    assert.match(batch, /id not in/);
    assert.match(batch, /RFQ_EXPIRY_BATCH_SIZE = 100/);
    assert.match(batch, /RFQ_EXPIRY_MAX_BATCHES = 5/);
    assert.match(batch, /for \(let batchIndex = 0; batchIndex < RFQ_EXPIRY_MAX_BATCHES;/);
  });

  it("isolates individual RFQ failures and continues the batch", () => {
    const loop = between(batch, "for (const row of dueRfqs)", "console.log(\"[cron] rfq expiry summary\"");
    assert.match(loop, /try \{/);
    assert.match(loop, /catch \(error: any\)/);
    assert.match(loop, /summary\.failed \+= 1/);
    assert.match(loop, /summary\.expired \+= 1/);
    assert.match(loop, /summary\.skipped \+= 1/);
    assert.match(loop, /console\.error\("\[cron\] rfq expiry item failed"/);
  });

  it("logs only aggregate counts and does not mutate quotes or purchase orders", () => {
    assert.match(batch, /const summary = \{[\s\S]*checked: 0,[\s\S]*expired: 0,[\s\S]*skipped: 0,[\s\S]*failed: 0,[\s\S]*batches: 0/);
    assert.match(batch, /summary\.checked \+= dueRfqs\.length/);
    assert.match(batch, /console\.log\("\[cron\] rfq expiry summary", JSON\.stringify\(summary\)\)/);
    assert.ok(!/contact_name|contact_phone|invite_token|authorization/i.test(batch));
    assert.ok(!/update quotes|insert into quotes|update purchase_orders|insert into purchase_orders/i.test(batch));
  });
});
