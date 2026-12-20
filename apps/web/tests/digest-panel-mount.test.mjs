/**
 * Item 8 — RFQ detail page mount wiring + mounted-panel state contract.
 *
 * Static, dependency-free integration test (node:test + fs). The web app has no
 * jsdom / @testing-library harness and no network install is permitted, so this does
 * NOT render React. It proves the authenticated builder RFQ page mounts the existing
 * RfqDigestStatusPanel with the real RFQ id/number, and that the mounted component
 * implements the truthful loading / sign-in / unavailable / empty / six-phase states
 * and never fabricates quote counts. The state MAPPING logic is covered behaviorally
 * in digest-status-presenter.test.mjs; live browser rendering against a running
 * backend/preview remains a manual verification step.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const webRoot = path.resolve(here, "..");
const pagePath = path.join(
  webRoot,
  "src",
  "app",
  "portal",
  "builder",
  "rfqs",
  "[id]",
  "page.tsx"
);
const panelPath = path.join(
  webRoot,
  "src",
  "components",
  "procurement",
  "digest",
  "RfqDigestStatusPanel.tsx"
);

test("builder RFQ detail page mounts RfqDigestStatusPanel with the existing RFQ id and number", () => {
  assert.ok(fs.existsSync(pagePath), `RFQ detail page exists: ${pagePath}`);
  const page = fs.readFileSync(pagePath, "utf8");

  assert.match(
    page,
    /import\s+RfqDigestStatusPanel\s+from\s+["']@\/components\/procurement\/digest\/RfqDigestStatusPanel["'];/,
    "page imports the existing digest panel component"
  );

  assert.ok(
    page.includes('<RfqDigestStatusPanel rfqId={rfq.id} rfqNumber={rfq.rfq_number} />'),
    "page renders the panel using the existing RFQ id and RFQ number"
  );
});

test("mounted panel reuses the presenter/session auth and implements truthful states", () => {
  assert.ok(fs.existsSync(panelPath), `panel component exists: ${panelPath}`);
  const panel = fs.readFileSync(panelPath, "utf8");

  assert.ok(panel.includes("export default function RfqDigestStatusPanel"), "default-exported component");
  assert.ok(panel.includes("deriveDigestView"), "reuses the existing presenter (no duplicate digest UI/logic)");

  // Read-only builder-session data path. The backend route is a separate, ownership-blocked integration.
  assert.ok(panel.includes("procurement/rfqs"), "calls the builder procurement RFQ path");
  assert.ok(panel.includes("/digest-status"), "calls the digest-status endpoint");
  assert.ok(panel.includes("Authorization:") && panel.includes("Bearer "), "uses the builder bearer session, not an integration API key");
  assert.ok(!panel.includes("nb_live_"), "no live integration API key in the frontend bundle");
  assert.ok(!panel.includes("CRON_SECRET"), "no cron secret in the frontend bundle");

  // Required UI states are implemented in the mounted component.
  assert.ok(panel.includes("Loading digest status"), "loading state");
  assert.ok(panel.includes("Builder sign-in required"), "unauthenticated (401) state");
  assert.ok(panel.includes("Digest status unavailable"), "forbidden/not-found/unavailable state");
  assert.ok(panel.includes("No digest scheduled yet"), "empty state");

  // All six digest lifecycle phases have explicit visual handling.
  for (const phase of ["pending", "processing", "delivered", "failed", "superseded", "cancelled"]) {
    assert.ok(panel.includes(`case "${phase}":`), `visual handling for phase: ${phase}`);
  }

  // Unpopulated counts render as an em dash, never as fabricated zeros or success.
  assert.ok(
    panel.includes('row.newCount === null ? "—" : row.newCount'),
    "new quote count is truthful (—) until finalized/delivered"
  );
  assert.ok(
    panel.includes('row.cumulativeCount === null ? "—" : row.cumulativeCount'),
    "cumulative quote count is truthful (—) until finalized/delivered"
  );
});
