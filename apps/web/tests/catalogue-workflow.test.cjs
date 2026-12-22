const { describe, it, after } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const zlib = require("node:zlib");
const ts = require("typescript");

const WEB_ROOT = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(WEB_ROOT, "..", "..");
const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "nb-web-wf-test-"));

function compileLib(relPath) {
  const file = path.join(WEB_ROOT, "src", "lib", relPath);
  const opts = {
    target: ts.ScriptTarget.ES2022,
    module: ts.ModuleKind.CommonJS,
    moduleResolution: ts.ModuleResolutionKind.NodeJs,
    esModuleInterop: true,
    skipLibCheck: true,
    outDir: TMP_DIR,
  };
  const prog = ts.createProgram([file], opts, ts.createCompilerHost(opts));
  prog.emit();
}

compileLib("vendor-catalog-import.ts");
const impMod = require(path.join(TMP_DIR, "vendor-catalog-import.js"));

after(() => {
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
});

function buildMinimalZip(entries) {
  const chunks = [];
  const central = [];
  let offset = 0;
  for (const { name, content } of entries) {
    const nameBuf = Buffer.from(name, "utf8");
    const dataBuf = Buffer.isBuffer(content) ? content : Buffer.from(content, "utf8");
    const compBuf = zlib.deflateRawSync(dataBuf);
    const local = Buffer.alloc(30 + nameBuf.length);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(8, 8);
    local.writeUInt32LE(compBuf.length, 18);
    local.writeUInt32LE(dataBuf.length, 22);
    local.writeUInt16LE(nameBuf.length, 26);
    nameBuf.copy(local, 30);
    const cd = Buffer.alloc(46 + nameBuf.length);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(20, 4);
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(8, 10);
    cd.writeUInt32LE(compBuf.length, 20);
    cd.writeUInt32LE(dataBuf.length, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt32LE(offset, 42);
    nameBuf.copy(cd, 46);
    central.push(cd);
    chunks.push(local, compBuf);
    offset += local.length + compBuf.length;
  }
  const centralBuf = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  return Buffer.concat([...chunks, centralBuf, eocd]);
}

function sheetXml(rows) {
  const body = rows
    .map((cells, ri) => {
      const cs = cells
        .map((val, ci) => {
          const col = String.fromCharCode(65 + ci);
          return `<c r="${col}${ri + 1}" t="inlineStr"><is><t>${val}</t></is></c>`;
        })
        .join("");
      return `<row r="${ri + 1}">${cs}</row>`;
    })
    .join("");
  return `<?xml version="1.0"?><worksheet><sheetData>${body}</sheetData></worksheet>`;
}

describe("Catalogue workflow: upload validation, extraction and frontend contracts", () => {
  it("validates MIME type against extension and rejects unsafe spreadsheet content", () => {
    const csv = Buffer.from("product_name,brand,unit,price\nSand,Local,Bags,55");
    assert.throws(() => impMod.parseUploadedCatalogFile("rate.csv", csv, "application/pdf"), /MIME type.*does not match/);
    assert.doesNotThrow(() => impMod.validateUploadMime("rate.csv", "text/csv"));
    assert.throws(() => impMod.validateUploadMime("rate.exe", "application/octet-stream"), /Unsupported file type/);

    const macroXlsx = buildMinimalZip([
      { name: "xl/worksheets/sheet1.xml", content: sheetXml([["product_name"], ["Cement"]]) },
      { name: "xl/vbaProject.bin", content: Buffer.from("macro") },
    ]);
    assert.throws(() => impMod.parseUploadedCatalogFile("macro.xlsx", macroXlsx), /macro|unsafe/i);

    const dtdXlsx = buildMinimalZip([
      { name: "xl/worksheets/sheet1.xml", content: '<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "b">]><worksheet/>' },
    ]);
    assert.throws(() => impMod.parseUploadedCatalogFile("dtd.xlsx", dtdXlsx), /DTD|DOCTYPE|entity|unsafe/i);

    const xlsXml = Buffer.from('<?xml version="1.0"?><!DOCTYPE Workbook [<!ENTITY x "y">]><Workbook/>');
    assert.throws(() => impMod.parseUploadedCatalogFile("dtd.xls", xlsXml), /DTD|DOCTYPE|entity|unsafe/i);
  });

  it("extracts extended catalogue fields, preserves source references and flags low-confidence rows", () => {
    const res = impMod.parseUploadedCatalogFile(
      "catalogue.pdf",
      Buffer.from("%PDF-1.4\nstream\nBT\n(product_name | brand | category_name | subcategory_name | material_type | model_name | sku_code | description | specification | specifications | unit | price | gst_rate | availability | vendor_name) Tj\n(UltraTech OPC 53 | UltraTech | Cement | OPC | Portland | OPC-53-G | UT-OPC53 | High strength cement | Compressive strength: 53 MPa | {\"grade\":\"53\"} | Bag | 420 | 28 | in_stock | ABC Traders) Tj\nET\nendstream\n%%EOF"),
      "application/pdf"
    );
    assert.equal(res.ext, "pdf");
    assert.equal(res.rows.length, 1);
    const row = res.rows[0];
    assert.equal(row.product_name, "UltraTech OPC 53");
    assert.equal(row.brand, "UltraTech");
    assert.equal(row.category_name, "Cement");
    assert.equal(row.subcategory_name, "OPC");
    assert.equal(row.material_type, "Portland");
    assert.equal(row.model_name, "OPC-53-G");
    assert.equal(row.sku_code, "UT-OPC53");
    assert.equal(row.description, "High strength cement");
    assert.equal(row.unit, "Bag");
    assert.equal(row.vendor_name, "ABC Traders");
    assert.ok(row._source_document === "catalogue.pdf");
    assert.ok(row._source_row_ref);
    assert.ok(row._extraction_confidence || row.extraction_confidence);

    const { normalized, errors } = impMod.validateAndNormalizeImportRow(row);
    assert.equal(errors.length, 0);
    assert.equal(normalized.unit_price_paise, 42000);
    assert.equal(normalized.gst_rate_bps, 2800);
    assert.equal(normalized.availability_status, "in_stock");
    assert.ok(normalized.specifications_json);

    // Missing values stay missing; no fabricated brand/SKU/price
    const sparse = impMod.validateAndNormalizeImportRow({ product_name: "River Sand", unit: "Load" });
    assert.equal(sparse.errors.length, 0);
    assert.equal(sparse.normalized.brand, null);
    assert.equal(sparse.normalized.sku_code, null);
    assert.equal(sparse.normalized.unit_price_paise, null);
    assert.equal(sparse.normalized.gst_rate_bps, null);

    // Low-confidence extraction requires manual verification
    const low = impMod.validateAndNormalizeImportRow({
      product_name: "Unclear entry",
      _extraction_confidence: "low",
      _requires_manual_correction: "true",
    });
    assert.equal(low.normalized.requires_manual_correction, true);

    // Invalid SKU characters and invalid GST are rejected per-row
    const bad = impMod.validateAndNormalizeImportRow({
      product_name: "Bad SKU",
      sku_code: "SKU<script>",
      gst_rate: "99",
      min_order_qty: "0",
    });
    assert.ok(bad.errors.some((e) => /sku_code/.test(e)));
    assert.ok(bad.errors.some((e) => /GST/.test(e)));
    assert.ok(bad.errors.some((e) => /min_order_qty/.test(e)));
  });

  it("defines vendor and admin UI workflow states and secure API contracts", () => {
    const vendorUi = fs.readFileSync(
      path.join(WEB_ROOT, "src", "components", "vendor", "VendorCatalogManager.tsx"),
      "utf8"
    );
    for (const marker of [
      "/vendors/me/imports/upload",
      "/revalidate",
      "/duplicate-resolution",
      "/confirm",
      "/download-url",
      "idempotency_key",
      "rejection_reason",
      "correction_notes",
      "Approval History",
      "Original extracted value",
      "Duplicate candidates",
      "Submit for Approval",
      "Resubmit for Approval",
    ]) {
      assert.ok(vendorUi.includes(marker), `vendor UI missing workflow marker: ${marker}`);
    }

    const adminUi = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "portal", "admin", "page.tsx"), "utf8");
    for (const marker of [
      "/admin/catalogue/submissions",
      "/review",
      "/publish",
      "/category-proposals/",
      "/source-download-url",
      "Request Corrections",
      "Reject Submission",
      "Publish Approved Rows",
      "Existing vs uploaded comparison",
      "Approval &amp; Publication History",
      "Download Source File",
    ]) {
      assert.ok(adminUi.includes(marker), `admin UI missing workflow marker: ${marker}`);
    }

    const wf = fs.readFileSync(path.join(WEB_ROOT, "src", "lib", "catalogue-workflow.ts"), "utf8");
    for (const marker of [
      "Administrator access required",
      "A rejection or correction reason is required",
      "idempotency_key",
      "private, no-store",
      "timingSafeEqual",
      "update_existing",
      "No approved rows available for publication",
      "Submission must be approved before publication",
      "catalogue_publication_records",
      "catalogue_approval_history",
    ]) {
      const found =
        wf.toLowerCase().includes(marker.toLowerCase()) ||
        wf.includes(marker);
      assert.ok(found, `workflow module missing contract marker: ${marker}`);
    }

    const route = fs.readFileSync(path.join(WEB_ROOT, "src", "app", "api", "v1", "[...path]", "route.ts"), "utf8");
    for (const marker of [
      "wfVendorUpload",
      "wfRevalidateImport",
      "wfResolveDuplicate",
      "wfConfirmImport",
      "wfSourceFile",
      "wfAdminListSubmissions",
      "wfAdminReviewSubmission",
      "wfAdminPublishSubmission",
      "wfAdminMapRow",
      "wfAdminReviewProposal",
    ]) {
      assert.ok(route.includes(marker), `API route missing workflow handler: ${marker}`);
    }

    // Publication/approval tables must exist in the additive migration and models.
    const migration = fs.readFileSync(
      path.join(REPO_ROOT, "packages", "db", "alembic", "versions", "0038_catalogue_upload_workflow.py"),
      "utf8"
    );
    for (const table of [
      "catalogue_submissions",
      "catalogue_submission_rows",
      "catalogue_approval_history",
      "catalogue_category_proposals",
      "catalogue_publication_records",
    ]) {
      assert.ok(migration.includes(table), `migration missing workflow table: ${table}`);
    }
    const backendWorkflow = fs.readFileSync(
      path.join(REPO_ROOT, "apps", "api", "src", "modules", "catalogue_workflow.py"),
      "utf8"
    );
    for (const marker of [
      "idempotency_key",
      "rejection/correction reason is required",
      'require_roles("admin")',
      "publish",
    ]) {
      assert.ok(backendWorkflow.toLowerCase().includes(marker.toLowerCase()), `backend workflow missing: ${marker}`);
    }
  });
});
