const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const formPath = path.join(WEB_ROOT, "src", "components", "procurement", "RequirementFormView.tsx");
const routePath = path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts");

const form = fs.readFileSync(formPath, "utf8");
const route = fs.readFileSync(routePath, "utf8");

function between(source, startMarker, endMarker) {
  const start = source.indexOf(startMarker);
  assert.ok(start >= 0, `missing start marker: ${startMarker}`);
  const end = source.indexOf(endMarker, start + startMarker.length);
  assert.ok(end >= 0, `missing end marker: ${endMarker}`);
  return source.slice(start, end);
}

describe("Direct RFQ invitation failure and retry", () => {
  it("preserves the real selected vendor IDs for multiple vendors", () => {
    assert.ok(form.includes("const directVendorIds = selectedVendors.map((v) => v.id);"));
    assert.ok(form.includes("vendor_ids: vendorIds"));
    assert.ok(!form.includes("vendor_names:"));
    assert.ok(route.includes("vendorIds.slice(offset, offset + 500)"));
    assert.ok(route.includes("eligibleIds.slice(offset, offset + 500).map(vid"));
    assert.ok(route.includes("const explicitVendorIds = new Set(vendorIds);"));
  });

  it("confirms invitations before showing submission success", () => {
    const submitFlow = between(form, "const handleCreateRequirement", "const selectedProjectObj");
    const inviteCall = submitFlow.indexOf("await inviteSelectedVendors(res.rfq_id, directVendorIds)");
    const successCall = submitFlow.indexOf("onSubmitted?.(res)");
    const failureReturn = submitFlow.indexOf("return;", inviteCall);

    assert.ok(inviteCall >= 0);
    assert.ok(successCall > inviteCall);
    assert.ok(failureReturn > inviteCall && failureReturn < successCall);
    assert.ok(!submitFlow.includes(".catch(() => undefined)"));

    const helper = between(form, "const inviteSelectedVendors", "const retryDirectInvites");
    assert.ok(helper.includes("fetchApi<any>(`/procurement/rfqs/${encodeURIComponent(rfqId)}/invite-links`"));
    assert.ok(helper.includes("auto_match: false"));
    assert.ok(helper.includes("Selected vendor invitation was not confirmed."));
    assert.ok(!helper.includes(".catch("));
  });

  it("shows a persistent retry state with the created RFQ and original vendor IDs", () => {
    assert.ok(form.includes("const [directInviteRetry, setDirectInviteRetry] = useState<{"));
    assert.ok(form.includes("rfqId: res.rfq_id"));
    assert.ok(form.includes("vendorIds: directVendorIds"));
    assert.ok(form.includes("Requirement and RFQ were created, but vendor invitation failed"));
    assert.ok(form.includes("Retry Vendor Invitation"));
    assert.ok(form.includes("onClick={retryDirectInvites}"));
    assert.ok(form.includes("pending.rfqId"));
    assert.ok(form.includes("pending.vendorIds"));
  });

  it("retries invitations without creating another requirement or RFQ", () => {
    const retry = between(form, "const retryDirectInvites", "const handleCreateRequirement");
    assert.ok(retry.includes("await inviteSelectedVendors(pending.rfqId, pending.vendorIds)"));
    assert.ok(!retry.includes('fetchApi("/procurement/requirements"'));
    assert.ok(!retry.includes("method: \"POST\""));
    assert.ok(form.includes("if (directInviteRetry)"));
    assert.ok(form.includes("disabled={isCreatingReq || Boolean(directInviteRetry)}"));
  });

  it("keeps invitation retries idempotent at the database boundary", () => {
    assert.ok(route.includes("insert into rfq_vendor_invitations"));
    assert.ok(route.includes("on conflict (rfq_id, vendor_id) do nothing"));
    assert.ok(route.includes("const invitedVendors = await fetchRfqInvitations(rfq.id);"));
  });

  it("preserves explicit multi-vendor and existing auto-match behavior", () => {
    assert.ok(form.includes("auto_match: false"));
    assert.ok(route.includes("body.auto_match === true"));
    assert.ok(route.includes("const collected: string[] = [];"));
    assert.ok(route.includes("vendorIds = Array.from(new Set(collected)).slice(0, 8);"));
    assert.ok(route.includes("if (vendorIds.length === 0 && body.auto_match === true)"));
  });

  it("rejects invalid explicit vendor IDs and enforces RFQ organization authorization", () => {
    assert.ok(route.includes("if (user.role !== \"admin\" && rfq.org_id !== user.org_id)"));
    assert.ok(route.includes("Access denied to invite vendors for this RFQ"));
    assert.ok(route.includes("const hasInvalidExplicitVendor = vendorIds.some("));
    assert.ok(route.includes("explicitVendorIds.has(vid) && !vendorEligibility.get(vid)"));
    assert.ok(route.includes("fail(400, \"One or more selected vendors could not be invited.\")"));
    assert.ok(form.includes("const missingVendorIds = vendorIds.filter"));
  });

  it("routes invite-links through authenticated builder authorization", () => {
    const dispatch = between(route, "if (p2 && p3 === \"invite-links\"", "if (p2 && p3 === \"invitations\"");
    assert.ok(dispatch.includes("method === \"POST\""));
    assert.ok(dispatch.includes("requireUser(req)"));
    assert.ok(dispatch.includes("requireBuilder(user)"));
    assert.ok(dispatch.includes("inviteVendorsForRfq(user, p2"));
  });
});
