const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");

describe("integration PO routes (Next.js BFF)", () => {
  it("wires integration-key purchase-orders list/detail/pdf routes", () => {
    const route = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts"), "utf8");
    assert.match(route, /handleIntegrationListPurchaseOrders/);
    assert.match(route, /handleIntegrationGetPurchaseOrderPdf/);
    assert.match(route, /handleIntegrationGetPurchaseOrder/);
    assert.match(route, /p1 === "purchase-orders"/);
    assert.match(route, /p3 === "pdf"/);
  });

  it("uses integration pdf_url and org-scoped integration auth handlers", () => {
    const lib = fs.readFileSync(path.join(WEB_ROOT, "src", "lib", "integrations.ts"), "utf8");
    assert.match(lib, /export async function handleIntegrationListPurchaseOrders/);
    assert.match(lib, /export async function handleIntegrationGetPurchaseOrder\(/);
    assert.match(lib, /export async function handleIntegrationGetPurchaseOrderPdf/);
    assert.match(lib, /authenticateIntegrationRequest\(req\)/);
    assert.match(lib, /where po\.org_id = \$1 and \(po\.id = \$2 or po\.po_number = \$2\)/);
    assert.match(lib, /pdf_url: `\/api\/v1\/integrations\/purchase-orders\/\$\{po\.id\}\/pdf`/);
    assert.match(lib, /buildPurchaseOrderPdf\(/);
  });
});
