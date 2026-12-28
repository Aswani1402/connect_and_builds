const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const routePath = path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts");
const awardPath = path.join(WEB_ROOT, "src", "lib", "purchase-award.ts");
const modelPath = path.resolve(WEB_ROOT, "../../packages/db/models/procurement.py");

const route = fs.readFileSync(routePath, "utf8");
const award = fs.readFileSync(awardPath, "utf8");
const model = fs.readFileSync(modelPath, "utf8");

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end >= 0, `missing end: ${endMarker}`);
  return source.slice(start, end);
}

const cancelHandler = between(route, "async function cancelRfq", "async function expireRfq");
const expireHandler = between(route, "async function expireRfq", "async function declineVendorInvitation");
const declineHandler = between(route, "async function declineVendorInvitation", "function getRfqSubmissionRejectionReason");
const procurementDispatch = between(route, 'if (p0 === "procurement")', 'if (p1 === "quotes")');

describe("RFQ and invitation lifecycle", () => {
  it("uses existing status vocabulary and schema fields without a new migration", () => {
    assert.match(model, /status = Column\(String\(50\), default="open"/);
    assert.match(model, /# open, closed, awarded, cancelled/);
    assert.match(model, /invited, viewed, quoted, declined/);
    assert.match(route, /status = 'cancelled'/);
    assert.match(route, /status = 'expired'/);
    assert.match(route, /status = 'declined'/);
    assert.ok(!fs.existsSync(path.resolve(WEB_ROOT, "../../packages/db/alembic/versions/0029_rfq_lifecycle.sql")));
  });

  it("allows owning builder/admin cancellation before award and rejects cross-org cancellation", () => {
    assert.match(cancelHandler, /requireRole\(user, \["buyer", "admin"\]\)/);
    assert.match(cancelHandler, /existing\.org_id !== user\.org_id/);
    assert.match(cancelHandler, /fail\(403, "Access denied"\)/);
    assert.match(cancelHandler, /lower\(t\.status\) in \('open', 'issued', 'active', 'submitted'\)/);
    assert.match(cancelHandler, /update rfqs[\s\S]*set status = 'cancelled'/);
    assert.match(cancelHandler, /delete from active_rfq_line_item_claims/);
    assert.match(procurementDispatch, /p3 === "cancel"[\s\S]*requireBuilder\(user\)[\s\S]*cancelRfq\(user, p2\)/);
  });

  it("rejects cancellation after award and does not overwrite quotes or purchase orders", () => {
    assert.match(cancelHandler, /currentStatus === "awarded"[\s\S]*Cannot cancel an awarded RFQ/);
    assert.match(cancelHandler, /q\.status = 'awarded'/);
    assert.match(cancelHandler, /Cannot cancel an RFQ with an awarded quotation/);
    assert.ok(!/update quotes/.test(cancelHandler));
    assert.ok(!/update purchase_orders/.test(cancelHandler));
    assert.match(award, /Cannot award a cancelled RFQ/);
    assert.match(award, /Cannot award a closed RFQ/);
    assert.match(award, /Cannot award an expired RFQ/);
  });

  it("makes repeated cancellation idempotent", () => {
    assert.match(cancelHandler, /currentStatus === "cancelled"/);
    assert.match(cancelHandler, /idempotent: true/);
    assert.match(cancelHandler, /status: "cancelled"/);
  });

  it("closes the linked requirement only when no other active or awarded RFQ remains", () => {
    assert.match(cancelHandler, /update requirements[\s\S]*set status = 'closed'/);
    assert.match(cancelHandler, /lower\(coalesce\(req\.status, ''\)\) in \('submitted', 'rfq_created', 'quoted'\)/);
    assert.match(cancelHandler, /not exists \([\s\S]*from rfqs other/);
    assert.match(cancelHandler, /lower\(other\.status\) in \('open', 'issued', 'active', 'submitted', 'awarded'\)/);
  });

  it("allows only the invited vendor to decline and rejects cross-vendor access", () => {
    assert.match(declineHandler, /isVendor\(user\)/);
    assert.match(declineHandler, /findLinkedVendorForUser\(user\)/);
    assert.match(declineHandler, /verifyVendorInviteToken\(rawToken, rfq\.id\)/);
    assert.match(declineHandler, /loadSignedInvitationContext\(rfq, verified\)/);
    assert.match(declineHandler, /from rfq_vendor_invitations where rfq_id = \$1 and vendor_id = \$2/);
    assert.match(declineHandler, /Only the invited vendor can decline this invitation/);
    assert.match(declineHandler, /fail\(403, "Only the invited vendor can decline this invitation\."\)/);
    const declineDispatch = between(
      procurementDispatch,
      'if (p2 && p3 === "decline"',
      'if (p2 && p3 === "invite-links"'
    );
    assert.match(declineDispatch, /method === "POST"/);
    assert.match(declineDispatch, /declineVendorInvitation\(req, p2/);
    assert.ok(!declineDispatch.includes("requireUser(req)"));
  });

  it("persists decline without closing the RFQ or overwriting quotations", () => {
    assert.match(declineHandler, /set status = 'declined'/);
    assert.match(declineHandler, /first_responded_at = coalesce\(first_responded_at, now\(\)\)/);
    assert.match(declineHandler, /not in \('quoted', 'revoked'\)/);
    assert.match(declineHandler, /RFQ_INVITATION_DECLINED/);
    assert.ok(!/update rfqs/.test(declineHandler));
    assert.ok(!/update quotes/.test(declineHandler));
    assert.match(route, /Your vendor organisation has declined the invitation to quote on this RFQ/);
  });

  it("makes repeated decline idempotent and blocks revoked or already quoted invitations", () => {
    assert.match(declineHandler, /invitationStatus === "declined"[\s\S]*idempotent: true/);
    assert.match(declineHandler, /invitation\.revoked_at[\s\S]*This vendor invitation has been revoked/);
    assert.match(declineHandler, /invitationStatus === "quoted"[\s\S]*already has a quotation/);
  });

  it("handles RFQ expiry from the existing deadline and keeps expiry idempotent", () => {
    assert.match(expireHandler, /async function expireRfq/);
    assert.match(expireHandler, /requireRole\(user, \["buyer", "admin"\]\)/);
    assert.match(expireHandler, /RFQ_SUBMISSION_CUTOFF_SQL\("t"\)\} <= clock_timestamp\(\)/);
    assert.match(expireHandler, /set status = 'expired'/);
    assert.match(expireHandler, /OPEN_RFQ_STATUSES\.has\(status\)/);
    assert.match(expireHandler, /status === "expired"[\s\S]*idempotent: true/);
    assert.match(expireHandler, /delete from active_rfq_line_item_claims/);
    assert.match(procurementDispatch, /p3 === "expire"[\s\S]*requireBuilder\(user\)[\s\S]*expireRfq\(user, p2\)/);
    assert.match(route, /This RFQ submission deadline/);
  });

  it("preserves existing quote and award workflow guards", () => {
    assert.match(route, /async function submitQuote/);
    assert.match(route, /insert into quotes/);
    assert.match(route, /vendor_id/);
    assert.match(route, /status = 'quoted'|'quoted'/);
    assert.match(award, /upd_rfq as \([\s\S]*set status = 'awarded'/);
    assert.match(award, /upd_quote as \([\s\S]*set status = 'awarded'/);
    assert.match(award, /Cannot award a closed RFQ/);
    assert.match(award, /Cannot award a cancelled RFQ/);
    assert.match(award, /Cannot award an expired RFQ/);
  });
});

const { rfqSubmissionClosesAt, resolveRfqSubmissionClosesAt } = require("../src/lib/rfq-collection.ts");
const { test } = require("node:test");

test("one-hour comparison never shortens a 24-hour submission window, and 48/custom/legacy times are exact", () => {
  const now = Date.parse("2026-12-27T16:30:00Z"); // 10pm IST
  const old = { created_at: "2026-12-27 16:30:00", collection_deadline: "2026-12-27T17:30:00Z" };
  assert.equal(rfqSubmissionClosesAt(old), "2026-12-28T16:30:00.000Z");
  assert.equal(resolveRfqSubmissionClosesAt({}, "2026-12-30", now), "2026-12-28T16:30:00.000Z");
  assert.equal(resolveRfqSubmissionClosesAt({ submission_hours: 48 }, "2026-12-30", now), "2026-12-29T16:30:00.000Z");
  assert.equal(resolveRfqSubmissionClosesAt({ submission_closes_at: "2026-12-30T10:30+05:30" }, "2026-12-30", now), "2026-12-30T05:00:00.000Z");
  assert.equal(rfqSubmissionClosesAt({ ...old, submission_deadline: "2026-12-31" }), "2027-01-01T00:00:00.000Z");
  assert.equal(rfqSubmissionClosesAt({ ...old, submission_closes_at: "2026-12-29T16:30:00Z" }), "2026-12-29T16:30:00.000Z");
  assert.equal(rfqSubmissionClosesAt({ ...old, submission_closes_at: "2026-12-29T16:30:00.965085+00:00" }), rfqSubmissionClosesAt({ ...old, submission_closes_at: new Date("2026-12-29T16:30:00.965Z") }));
  assert.equal(resolveRfqSubmissionClosesAt({}, "2026-12-27", now), "2026-12-27T18:30:00.000Z");
  assert.throws(() => resolveRfqSubmissionClosesAt({ submission_hours: 48 }, "2026-12-28", now), /exceeds/);
  assert.throws(() => resolveRfqSubmissionClosesAt({ submission_closes_at: "2026-12-29T10:30" }, null, now), /timezone/);
  assert.throws(() => resolveRfqSubmissionClosesAt({ submission_closes_at: "2026-12-30T10:30+05:30" }, "2026-12-28", now), /delivery date/);
  assert.throws(() => resolveRfqSubmissionClosesAt({ submission_hours: 48, submission_deadline: "2026-12-30" }, null, now), /only one/);
  assert.throws(() => resolveRfqSubmissionClosesAt({ submission_closes_at: "2026-12-27T14:00Z" }, null, now), /future/);
});
