const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const builderPath = path.join(WEB_ROOT, "src", "app", "portal", "builder", "page.tsx");
const vendorPath = path.join(WEB_ROOT, "src", "app", "portal", "vendor", "page.tsx");
const quotePath = path.join(WEB_ROOT, "src", "app", "quote", "[id]", "page.tsx");

const builder = fs.readFileSync(builderPath, "utf8");
const vendor = fs.readFileSync(vendorPath, "utf8");
const quotePage = fs.readFileSync(quotePath, "utf8");

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end >= 0, `missing end: ${endMarker}`);
  return source.slice(start, end);
}

describe("portal RFQ lifecycle actions", () => {
  it("builder shows cancellation only for open RFQ statuses", () => {
    assert.match(builder, /const CANCELLABLE_RFQ_STATUSES = new Set\(\["open", "issued", "active", "submitted"\]\)/);
    assert.match(builder, /function isRfqCancellable\(status: unknown\)/);
    assert.match(builder, /CANCELLABLE_RFQ_STATUSES\.has\(String\(status \|\| ""\)\.trim\(\)\.toLowerCase\(\)\)/);
    assert.match(builder, /\{isRfqSubmissionOpen\(rfq, rfqNow\) && isRfqCancellable\(rfq\.status\) && \(/);
    assert.match(builder, /\{isRfqSubmissionOpen\(selectedRfqDetail, rfqNow\) && isRfqCancellable\(selectedRfqDetail\.status\) && \(/);
    const setValues = builder.match(/CANCELLABLE_RFQ_STATUSES = new Set\(\[([^\]]+)\]/);
    assert.ok(setValues, "cancellable status set should be defined");
    for (const inactiveStatus of ["awarded", "closed", "expired", "cancelled"]) {
      assert.equal(setValues[1].includes(`"${inactiveStatus}"`), false);
    }
  });

  it("builder cancellation confirms, calls the existing endpoint, preserves RFQ ID, and refreshes state", () => {
    const handler = between(builder, "const handleCancelRfq = async", "// Live Material Search");
    assert.match(handler, /window\.confirm\(/);
    assert.match(handler, /\/procurement\/rfqs\/\$\{encodeURIComponent\(rfqId\)\}\/cancel/);
    assert.match(handler, /method: "POST"/);
    assert.match(handler, /body: JSON\.stringify\(\{\}\)/);
    assert.ok(!/org_id|user_id|vendor_id/.test(handler));
    assert.match(handler, /setCancellingRfqId\(rfqId\)/);
    assert.match(handler, /setRfqActionError\(null\)/);
    assert.match(handler, /setActionNotice\(/);
    assert.match(handler, /setSelectedRfqDetail\(\(prev: any\)[\s\S]*status: "cancelled"/);
    assert.match(handler, /await loadDashboardData\(token\)/);
    assert.match(handler, /setRfqActionError\(message\)/);
    assert.match(handler, /finally[\s\S]*setCancellingRfqId\(null\)/);

    assert.match(builder, /onClick=\{\(\) => handleCancelRfq\(rfq\.id\)\}/);
    assert.match(builder, /onClick=\{\(\) => handleCancelRfq\(selectedRfqDetail\.id\)\}/);
    assert.match(builder, /\{cancellingRfqId === rfq\.id \? "Cancelling\.\.\." : "Cancel RFQ"\}/);
    assert.match(builder, /\{cancellingRfqId === selectedRfqDetail\.id \? "Cancelling\.\.\." : "Cancel RFQ"\}/);
    assert.match(builder, /role="alert"[\s\S]*\{rfqActionError\}/);
  });

  it("vendor decline is limited to an eligible invited, non-quoted, non-revoked RFQ", () => {
    assert.match(vendor, /const isInvitationDeclined = selectedInvitationStatus === "declined"/);
    assert.match(vendor, /const isInvitationRevoked =/);
    assert.match(vendor, /const isInvitationQuoted = Boolean\(existingQuoteForSelected \|\| selectedInvitationStatus === "quoted"\)/);
    assert.match(vendor, /const rfqOpenForVendorAction = \["open", "issued", "active", "submitted"\]/);
    assert.match(vendor, /const canDeclineInvitation = Boolean\([\s\S]*selectedInvitation[\s\S]*rfqOpenForVendorAction[\s\S]*!\s*isInvitationDeclined[\s\S]*!\s*isInvitationRevoked[\s\S]*!\s*isInvitationQuoted/);
    assert.match(vendor, /\["invited", "viewed", ""\]\.includes\(selectedInvitationStatus\)/);
    assert.match(vendor, /\{canDeclineInvitation && \(/);
    assert.match(vendor, /Decline Invitation/);
  });

  it("vendor decline confirms, posts session-scoped empty body, updates status, and refreshes RFQs/quotes", () => {
    const handler = between(vendor, "const handleDeclineInvitation = async", "// Handle Store Profile Save");
    assert.match(handler, /if \(!selectedRfq \|\| isDecliningInvitation \|\| isInvitationDeclined\) return/);
    assert.match(handler, /window\.confirm\(/);
    assert.match(handler, /\/procurement\/rfqs\/\$\{encodeURIComponent\(selectedRfq\.id\)\}\/decline/);
    assert.match(handler, /method: "POST"/);
    assert.match(handler, /body: JSON\.stringify\(\{\}\)/);
    assert.ok(!/vendor_id\s*:|invite_token\s*:/.test(handler));
    assert.match(handler, /setIsDecliningInvitation\(true\)/);
    assert.match(handler, /setInvitationActionError\(null\)/);
    assert.match(handler, /my_invitation_status: "declined"/);
    assert.match(handler, /invitation_status: "declined"/);
    assert.match(handler, /status: "declined"/);
    assert.match(handler, /await loadRfqs\(token\)/);
    assert.match(handler, /await loadMyQuotes\(token\)/);
    assert.match(handler, /setInvitationActionError\(err\?\.message \|\| "Failed to decline invitation\."\)/);
    assert.match(handler, /finally[\s\S]*setIsDecliningInvitation\(false\)/);

    assert.match(vendor, /onClick=\{handleDeclineInvitation\}/);
    assert.match(vendor, /disabled=\{isDecliningInvitation\}/);
    assert.match(vendor, /\{isDecliningInvitation \? "Declining\.\.\." : "Decline Invitation"\}/);
    assert.match(vendor, /You declined this RFQ invitation\. Status: declined\./);
    assert.match(vendor, /role="alert"[\s\S]*\{invitationActionError\}/);
    assert.match(vendor, /disabled=\{isSubmittingQuote \|\| quoteItems\.length === 0 \|\| isInvitationDeclined\}/);
  });

  it("keeps existing vendor quotation submission and awarded quote flow intact", () => {
    const quoteHandler = between(vendor, "const handleSubmitQuotation = async", "const handleDeclineInvitation");
    assert.match(quoteHandler, /fetchApi\("\/procurement\/quotes"/);
    assert.match(quoteHandler, /method: "POST"/);
    assert.match(quoteHandler, /rfq_id: selectedRfq\.id/);
    assert.match(quoteHandler, /requirement_line_item_id/);
    assert.match(vendor, /Submit Commercial Quote/);
    assert.match(vendor, /Submit Revised Quote/);
    assert.match(vendor, /existingQuoteForSelected/);
  });

  it("vendor quotation lifecycle surfaces unchanged/revised outcomes, errors and history badges", () => {
    const quoteHandler = between(vendor, "const handleSubmitQuotation = async", "const handleDeclineInvitation");
    assert.match(quoteHandler, /setQuoteSubmitError\(null\)/);
    assert.match(quoteHandler, /setQuoteSubmitError\(/);
    assert.ok(!/alert\(/.test(quoteHandler), "quotation submit errors must render inline, not via alert()");
    assert.match(vendor, /role="alert"[\s\S]*\{quoteSubmitError\}/);
    assert.match(vendor, /These values match your active quotation, so no duplicate quotation was created\. Your existing submission stays active for builder review\./);
    assert.match(vendor, /REVISION SUBMITTED SUCCESSFULLY/);
    assert.match(vendor, /NO CHANGES — QUOTATION UNCHANGED/);
    assert.match(vendor, /submission_outcome/);
    assert.match(vendor, /Revision #\{q\.revision_number \|\| 1\}/);
    assert.match(vendor, /superseded_by_quote_number/);
    assert.match(vendor, /Edit Values & Resubmit/);
    assert.match(vendor, /aria-live="polite"/);
  });

  it("public quote confirmation page derives and displays created/revised/unchanged outcome", () => {
    assert.match(quotePage, /submittedQuote\.submission_outcome \|\| "created"/);
    assert.match(quotePage, /isUnchanged/);
    assert.match(quotePage, /isRevision/);
    assert.match(quotePage, /NO CHANGES DETECTED — QUOTATION UNCHANGED/);
    assert.match(quotePage, /REVISED QUOTATION SUBMITTED SUCCESSFULLY/);
    assert.match(quotePage, /Submission Outcome/);
    assert.match(quotePage, /Revision Number/);
    assert.match(quotePage, /aria-live="polite"/);
  });
  it("public signed quotation resumes the same guest session and shows the saved receipt", () => {
    const loadForm = between(quotePage, "async function loadForm()", "const subtotalPaise");
    assert.match(loadForm, /localStorage\.getItem\("cb-rfq-guest-" \+ formId\)/);
    assert.match(loadForm, /if \(!\/\^\[a-f0-9\]\{64\}\$\/\.test\(key\)\) return/);
    assert.match(loadForm, /share_token: shared, claim_key: key/);
    assert.match(loadForm, /res\.can_submit && res\.submission_mode === "signed_link" && latest\?\.quote_number/);
    assert.match(loadForm, /submission_outcome: "recorded"/);
    const receipt = between(quotePage, "if (submittedQuote)", "className=\"max-w-4xl mx-auto px-4 sm:px-6 py-10 space-y-6\">");
    assert.match(receipt, /You can now close this window/);
    assert.match(receipt, /No further submission is required/);
    assert.match(receipt, /Revise this quotation \(optional\)/);
    assert.match(quotePage, /Retry opening quotation/);
  });

});


describe("builder RFQ history", () => {
  const ts = require("typescript");
  const vm = require("node:vm");
  const source = fs.readFileSync(path.join(WEB_ROOT, "src", "lib", "rfq-history.ts"), "utf8");
  const compiled = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  const history = { exports: {} };
  vm.runInNewContext(compiled, { exports: history.exports });
  const { filterRfqHistory, isRfqSubmissionOpen, rfqDisplayStatus, rfqSubmissionTimestamp } = history.exports;

  it("retains expired and terminal RFQs, filters exact submission time independently of early comparison end", () => {
    const now = Date.parse("2026-12-28T06:00:00Z");
    const records = [
      { rfq_number: "A", status: "open", submission_closes_at: "2026-12-29T06:00:00Z", collection_deadline: "2026-12-28T01:00:00Z" },
      { rfq_number: "B", status: "open", submission_closes_at: "2026-12-28T06:00:00Z" },
      { rfq_number: "C", status: "awarded", submission_closes_at: "2026-12-29T06:00:00Z" },
      { rfq_number: "D", status: "closed" },
      { rfq_number: "E", status: "cancelled" },
      { rfq_number: "F", status: "expired" },
      { rfq_number: "G", status: "superseded" },
    ];
    assert.equal(isRfqSubmissionOpen(records[0], now), true);
    assert.equal(rfqDisplayStatus(records[1], now), "Submission ended");
    assert.deepEqual(Array.from(filterRfqHistory(records, "active", "", now), rfq => rfq.rfq_number), ["A"]);
    assert.deepEqual(Array.from(filterRfqHistory(records, "history", "", now), rfq => rfq.rfq_number), ["B", "C", "D", "E", "F", "G"]);
    assert.equal(filterRfqHistory(records, "all", "", now).length, records.length);
    assert.deepEqual(Array.from(filterRfqHistory(records, "history", "c", now), rfq => rfq.rfq_number), ["C"]);
    assert.equal(rfqSubmissionTimestamp({ submission_deadline: "2026-12-28T00:00:00.000Z" }), Date.parse("2026-12-29T00:00:00Z"));
  });

  it("shows permanent authorised details without invitation actions after closure; routes to linked records", () => {
    const detail = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "portal", "builder", "rfqs", "[id]", "page.tsx"), "utf8");
    const compare = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "portal", "builder", "rfqs", "[id]", "compare", "page.tsx"), "utf8");
    assert.match(builder, /filterRfqHistory\(rfqs, rfqFilter, rfqQuery, rfqNow\)/);
    assert.match(builder, /RFQ History/);
    assert.match(builder, /View RFQ Details/);
    assert.match(builder, /isRfqSubmissionOpen\(selectedRfqDetail, rfqNow\) \? \(/);
    assert.match(detail, /RFQ history · quotation submissions closed/);
    assert.match(detail, /Requested items/);
    assert.match(detail, /rows\.filter\(po => po\.rfq_id === detail\.id\)/);
    assert.match(detail, /portal\/builder\?open_po=/);
    assert.match(detail, /\{open && <SharedRfqLinkPanel/);
    assert.match(detail, /const usable = open && i\.signed_path/);
    assert.match(detail, /readOnly=\{!open\}/);
    assert.match(compare, /historicalDecision = !isRfqOpenStatus\(data\?\.status\)/);
    assert.match(compare, /historicalDecision \? <p[^>]*>Historical record/);
  });
});
