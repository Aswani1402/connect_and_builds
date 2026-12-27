import crypto from "crypto";
import { NextRequest } from "next/server";
import { audit } from "@/lib/audit";
import { dbConfigured, iso, newId, num, sql, sqlOne, withSqlTransaction } from "@/lib/neon";
import { getJwtSigningSecret, isPlatformAdmin, isVendor, type SessionUser } from "@/lib/server-auth";
import {
  CatalogImportError,
  MAX_IMPORT_BYTES,
  parseUploadedCatalogFile,
  validateAndNormalizeImportRow,
} from "@/lib/vendor-catalog-import";
import { IMPORT_FILE_TOO_LARGE, IMPORT_PREVIEW_TOO_LARGE, MAX_IMPORT_BASE64_CHARS, MAX_IMPORT_REQUEST_BYTES, MAX_IMPORT_RESPONSE_BYTES } from "@/lib/catalogue-upload-limits";

export class WorkflowError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
    this.name = "WorkflowError";
  }
}

function fail(status: number, message: string): never {
  throw new WorkflowError(status, message);
}

function json(data: any, status = 200) {
  const serialized = JSON.stringify(data);
  if (Buffer.byteLength(serialized, "utf8") > MAX_IMPORT_RESPONSE_BYTES) {
    fail(413, IMPORT_PREVIEW_TOO_LARGE);
  }
  return new Response(serialized, { status, headers: { "Content-Type": "application/json" } });
}

function safeJson<T>(raw: any, fallback: T): T {
  if (raw === null || raw === undefined || raw === "") return fallback;
  if (typeof raw === "object") return raw as T;
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}

function norm(value: any): string {
  return String(value || "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

function slugify(value: string): string {
  return norm(value).replace(/\s+/g, "-").slice(0, 180) || "item";
}

function tokens(value: any): Set<string> {
  return new Set(norm(value).split(/\s+/).filter((t) => t.length >= 2));
}

function similarity(a: any, b: any): number {
  const ta = tokens(a);
  const tb = tokens(b);
  if (!ta.size || !tb.size) return 0;
  let shared = 0;
  ta.forEach((t) => {
    if (tb.has(t)) shared++;
  });
  const jaccard = shared / (ta.size + tb.size - shared);
  const na = norm(a);
  const nb = norm(b);
  if (na && na === nb) return 1;
  if (na && nb && (na.includes(nb) || nb.includes(na))) return Math.max(jaccard, 0.8);
  return jaccard;
}

function locations(value: any): string[] {
  if (Array.isArray(value)) return value.map((x) => String(x || "").trim()).filter(Boolean);
  if (!value) return [];
  const parsed = safeJson<any>(value, null);
  if (Array.isArray(parsed)) return parsed.map((x) => String(x || "").trim()).filter(Boolean);
  return String(value)
    .split(/[;|,]/)
    .map((x) => x.trim())
    .filter(Boolean);
}

function isAdmin(user: SessionUser): boolean {
  return user.role === "admin";
}

async function resolveVendor(user: SessionUser): Promise<any> {
  let vendor: any = null;
  if (user.org_id) {
    vendor = await sqlOne<any>(`select * from vendors where org_id = $1 order by created_at asc limit 1`, [user.org_id]);
  }
  if (!vendor && isAdmin(user)) {
    vendor = await sqlOne<any>(`select * from vendors order by is_verified desc, id asc limit 1`);
  }
  if (!vendor) fail(404, "No supplier profile linked to this account. Register as a vendor or claim a directory profile first.");
  return vendor;
}

function requireVendorAccount(user: SessionUser) {
  if (!isVendor(user) && !isAdmin(user)) fail(403, "Only supplier accounts can manage catalogue imports");
}

function rowValues(r: any): any {
  const extracted = safeJson<Record<string, any>>(r.extracted_json, {});
  const corrected = safeJson<Record<string, any> | null>(r.corrected_json, null);
  const base = r.is_corrected && corrected ? corrected : extracted;
  const pick = (key: string, fallback: any = "") => {
    if (corrected && r.is_corrected && corrected[key] !== undefined && corrected[key] !== null) return corrected[key];
    if (extracted && extracted[key] !== undefined && extracted[key] !== null) return extracted[key];
    return fallback;
  };
  const paise = r.unit_price_paise !== null && r.unit_price_paise !== undefined ? num(r.unit_price_paise) : null;
  return {
    product_name: pick("product_name", r.product_name || ""),
    category_name: pick("category_name", r.category_name || ""),
    subcategory_name: pick("subcategory_name", r.subcategory_name || ""),
    material_type: pick("material_type", r.material_type || ""),
    model_name: pick("model_name", r.model_name || ""),
    sku_code: pick("sku_code", r.sku_code || ""),
    description: pick("description", r.description || ""),
    specification: pick("specification", r.specification || ""),
    specifications: pick("specifications", r.specifications_json || ""),
    brand: pick("brand", r.brand || ""),
    vendor_name: pick("vendor_name", r.vendor_name || ""),
    unit: pick("unit", r.unit || "Unit"),
    unit_price: pick("unit_price", pick("unit_price_inr", paise !== null ? paise / 100 : "")),
    gst_rate: pick("gst_rate", pick("gst_rate_bps", r.gst_rate_bps ?? "")),
    gst_included: pick("gst_included", Boolean(r.gst_included)),
    availability_status: pick("availability_status", r.availability_status || "in_stock"),
    min_order_qty: pick("min_order_qty", r.min_order_qty ?? ""),
    delivery_locations: pick("delivery_locations", locations(r.delivery_locations)),
    material_ref: pick("material_ref", ""),
    source_document: pick("source_document", r.source_document || ""),
    source_page: pick("source_page", r.source_page ?? ""),
    source_row_ref: pick("source_row_ref", r.source_row_ref || ""),
    _extraction_confidence: pick("_extraction_confidence", r.extraction_confidence || "high"),
    _requires_manual_correction: r.requires_manual_correction && !r.is_corrected ? "true" : "",
  };
}

function serializeHistory(h: any) {
  return {
    id: h.id,
    submission_id: h.submission_id,
    row_id: h.row_id || null,
    action: h.action,
    actor_user_id: h.actor_user_id || null,
    actor_role: h.actor_role || null,
    reason: h.reason || null,
    details: safeJson(h.details_json, {}),
    created_at: iso(h.created_at),
  };
}

function serializeProposal(p: any) {
  return {
    id: p.id,
    submission_id: p.submission_id,
    row_id: p.row_id || null,
    proposed_name: p.proposed_name,
    proposed_parent_name: p.proposed_parent_name || null,
    status: p.status,
    mapped_category_id: p.mapped_category_id || null,
    mapped_subcategory_id: p.mapped_subcategory_id || null,
    reviewed_by: p.reviewed_by || null,
    reviewed_at: iso(p.reviewed_at),
    review_notes: p.review_notes || null,
  };
}

function serializeRow(r: any, legacy?: any) {
  const original = safeJson<Record<string, any>>(r.original_json, {});
  const extracted = safeJson<Record<string, any>>(r.extracted_json, {});
  const corrected = safeJson<Record<string, any> | null>(r.corrected_json, null);
  const errors = safeJson<any[]>(r.validation_errors_json, []);
  const candidates = safeJson<any[]>(r.duplicate_candidates_json, []);
  const matchDetails = safeJson<Record<string, any>>(r.match_details_json, {});
  const paise = r.unit_price_paise !== null && r.unit_price_paise !== undefined ? num(r.unit_price_paise) : null;
  return {
    id: legacy?.id || r.source_row_id,
    workflow_row_id: r.id,
    batch_id: r.batch_id,
    submission_id: r.submission_id,
    row_number: num(r.row_number),
    product_name: r.product_name || null,
    category_name: r.category_name || null,
    subcategory_name: r.subcategory_name || null,
    material_type: r.material_type || null,
    model_name: r.model_name || null,
    sku_code: r.sku_code || null,
    description: r.description || null,
    brand: r.brand || null,
    specification: r.specification || null,
    specifications_json: r.specifications_json || null,
    vendor_name: r.vendor_name || null,
    unit: r.unit || null,
    unit_price_paise: paise,
    unit_price_inr: paise !== null ? `₹${(paise / 100).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 })}` : null,
    gst_rate_bps: r.gst_rate_bps !== null && r.gst_rate_bps !== undefined ? num(r.gst_rate_bps) : null,
    gst_included: Boolean(r.gst_included),
    availability_status: r.availability_status || null,
    min_order_qty: r.min_order_qty !== null && r.min_order_qty !== undefined ? num(r.min_order_qty) : null,
    delivery_locations: locations(r.delivery_locations),
    suggested_material_id: r.matched_material_id || legacy?.suggested_material_id || null,
    suggested_material_name: matchDetails.material?.name || legacy?.suggested_material_name || null,
    match_confidence: r.match_confidence || legacy?.match_confidence || "unmatched",
    duplicate_flag: Boolean(r.duplicate_flag),
    duplicate_reason: r.duplicate_reason || legacy?.duplicate_reason || null,
    validation_errors: errors.map((e: any) => (typeof e === "string" ? e : e.message || String(e))),
    row_status: legacy?.row_status || (errors.length ? "error" : "ready"),
    source_document: r.source_document || null,
    source_page: r.source_page !== null && r.source_page !== undefined ? num(r.source_page) : null,
    source_row_ref: r.source_row_ref || null,
    original,
    extracted,
    corrected,
    is_corrected: Boolean(r.is_corrected),
    extraction_confidence: r.extraction_confidence || "high",
    requires_manual_correction: Boolean(r.requires_manual_correction),
    extraction_warnings: safeJson<any[]>(r.extraction_warnings_json, []),
    validation_details: errors,
    duplicate_candidates: candidates,
    duplicate_action: r.duplicate_action || "pending",
    duplicate_target_type: r.duplicate_target_type || null,
    duplicate_target_id: r.duplicate_target_id || null,
    match_details: matchDetails,
    matches: {
      category_id: r.matched_category_id || null,
      subcategory_id: r.matched_subcategory_id || null,
      material_id: r.matched_material_id || null,
      brand_id: r.matched_brand_id || null,
      manufacturer_id: r.matched_manufacturer_id || null,
      product_id: r.matched_product_id || null,
      variant_id: r.matched_variant_id || null,
      confidence: r.match_confidence || "unmatched",
    },
    approval_status: r.approval_status || "draft",
    approval_reason: r.approval_reason || null,
    reviewed_by: r.reviewed_by || null,
    reviewed_at: iso(r.reviewed_at),
    listing_id: r.listing_id || null,
    published_at: iso(r.published_at),
    published_entity_type: r.published_entity_type || null,
    published_entity_id: r.published_entity_id || null,
    category_proposal_id: r.category_proposal_id || null,
  };
}

function buildSummary(submission: any, rows: any[], proposals: any[]) {
  const unmatched = safeJson<any[]>(submission.unmatched_categories_json, []);
  const missing = safeJson<any[]>(submission.missing_required_json, []);
  const warnings = safeJson<any[]>(submission.extraction_warnings_json, []);
  const ready: any[] = [];
  const rejected: any[] = [];
  const skipped: any[] = [];
  const duplicateResolutions: any[] = [];
  const existingMatches: any[] = [];
  const proposedEntries: any[] = [];
  for (const r of rows) {
    const errs = safeJson<any[]>(r.validation_errors_json, []);
    const deps = safeJson<Record<string, any>>(r.match_details_json, {});
    if (errs.length) rejected.push({ row_number: num(r.row_number), errors: errs.map((e: any) => e.message || String(e)) });
    else if (r.approval_status === "skipped" || r.duplicate_action === "skip") skipped.push({ row_number: num(r.row_number), reason: r.duplicate_reason || "Skipped by vendor" });
    else ready.push({ row_number: num(r.row_number), workflow_row_id: r.id, product_name: r.product_name, brand: r.brand, unit: r.unit, unit_price_paise: r.unit_price_paise != null ? num(r.unit_price_paise) : null, approval_status: r.approval_status });
    const cands = safeJson<any[]>(r.duplicate_candidates_json, []);
    if (r.duplicate_flag) {
      duplicateResolutions.push({ row_number: num(r.row_number), action: r.duplicate_action || "pending", target_type: r.duplicate_target_type || null, target_id: r.duplicate_target_id || null, candidate_count: cands.length });
    }
    for (const c of cands) {
      if (["vendor_listing", "catalogue_material", "catalogue_product"].includes(c.target_type) && ["exact", "high"].includes(c.confidence)) {
        existingMatches.push({ row_number: num(r.row_number), type: c.type, target_type: c.target_type, target_id: c.target_id, suggested_action: c.suggested_action });
      }
    }
    proposedEntries.push(...(deps.proposed_new_entries || []));
  }
  return {
    total_records: num(submission.total_rows),
    parsed_records: num(submission.parsed_rows),
    invalid_records: num(submission.invalid_rows),
    ready_records: ready.length,
    skipped_records: skipped.length,
    rejected_records: rejected.length,
    duplicate_candidates: rows.reduce((acc, r) => acc + (r.duplicate_flag ? safeJson<any[]>(r.duplicate_candidates_json, []).length : 0), 0),
    duplicate_rows: num(submission.duplicate_rows),
    unmatched_categories: unmatched,
    missing_required_fields: missing,
    extraction_warnings: warnings,
    low_confidence_rows: rows.filter((r) => r.requires_manual_correction).map((r) => num(r.row_number)),
    existing_catalogue_matches: existingMatches,
    proposed_new_catalogue_entries: proposedEntries.slice(0, 200),
    category_proposals: proposals.map((p) => ({ id: p.id, proposed_name: p.proposed_name, proposed_parent_name: p.proposed_parent_name, status: p.status })),
    duplicate_resolutions: duplicateResolutions,
    ready_rows: ready.slice(0, 1000),
    invalid_rows_detail: rejected.slice(0, 1000),
    skipped_rows_detail: skipped.slice(0, 1000),
    confirmation_ready: ready.length > 0 && rejected.length === 0,
  };
}

function buildConfirmationPreview(summary: any) {
  return {
    requires_explicit_confirmation: true,
    auto_publish: false,
    ready_records: summary.ready_records,
    invalid_records: summary.invalid_records,
    skipped_records: summary.skipped_records,
    duplicate_rows: summary.duplicate_rows,
    proposed_new_entries: summary.proposed_new_catalogue_entries,
    existing_matches: summary.existing_catalogue_matches,
    final_summary: {
      ready_records: summary.ready_records,
      rejected_records: summary.rejected_records,
      skipped_records: summary.skipped_records,
      duplicate_resolutions: summary.duplicate_resolutions.length,
    },
  };
}

function signSourceToken(batchId: string, scope: string, filename: string, contentType: string): string {
  const payload = Buffer.from(
    JSON.stringify({ bid: batchId, sc: scope, fn: filename, ct: contentType, exp: Math.floor(Date.now() / 1000) + 900 })
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", getJwtSigningSecret()).update(`catalogue-source:${payload}`).digest("base64url");
  return `${payload}.${sig}`;
}

function verifySourceToken(token: string, batchId: string, allowedScopes: string[]): any {
  const parts = String(token || "").split(".");
  if (parts.length !== 2) fail(403, "Invalid source file token");
  const expected = crypto.createHmac("sha256", getJwtSigningSecret()).update(`catalogue-source:${parts[0]}`).digest("base64url");
  if (expected.length !== parts[1].length || !crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(parts[1]))) {
    fail(403, "Invalid source file token");
  }
  const payload = safeJson<any>(Buffer.from(parts[0], "base64url").toString("utf8"), null);
  if (!payload || payload.bid !== batchId || !allowedScopes.includes(payload.sc) || !payload.exp || payload.exp < Math.floor(Date.now() / 1000)) {
    fail(403, "Source file link is invalid or expired");
  }
  return payload;
}

async function addHistory(
  submission: any,
  action: string,
  opts: { user?: SessionUser; rowId?: string; reason?: string; details?: any } = {}
) {
  await sql(
    `insert into catalogue_approval_history (
       id, submission_id, row_id, batch_id, action, actor_user_id, actor_role, reason, details_json, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, now(), now())`,
    [
      newId("cah"),
      submission.id,
      opts.rowId || null,
      submission.batch_id,
      action,
      opts.user?.id || null,
      opts.user?.role || null,
      opts.reason || null,
      JSON.stringify(opts.details || {}),
    ]
  );
}

async function getSubmissionByBatch(batchId: string): Promise<any> {
  return sqlOne<any>(`select * from catalogue_submissions where batch_id = $1`, [batchId]);
}

async function getSubmissionById(submissionId: string): Promise<any> {
  return sqlOne<any>(`select * from catalogue_submissions where id = $1`, [submissionId]);
}

async function rowsFor(submissionId: string): Promise<any[]> {
  return sql<any>(`select * from catalogue_submission_rows where submission_id = $1 order by row_number asc`, [submissionId]);
}

async function legacyRowsForBatch(batchId: string): Promise<any[]> {
  return sql<any>(`select * from vendor_import_rows where batch_id = $1 order by row_number asc`, [batchId]);
}

async function historyFor(submissionId: string): Promise<any[]> {
  const rows = await sql<any>(`select * from catalogue_approval_history where submission_id = $1 order by created_at asc, id asc`, [submissionId]);
  return rows.map(serializeHistory);
}

async function proposalsFor(submissionId: string): Promise<any[]> {
  return sql<any>(`select * from catalogue_category_proposals where submission_id = $1 order by created_at asc`, [submissionId]);
}

async function ensureSubmissionForBatch(batch: any, vendor: any, user: SessionUser): Promise<any> {
  const existing = await getSubmissionByBatch(batch.id);
  if (existing) return existing;
  return withSqlTransaction(async () => {
    const locked = await sqlOne<any>(`select id from vendor_import_batches where id = $1 for update`, [batch.id]);
    if (!locked) fail(404, "Import batch not found");
    const concurrent = await getSubmissionByBatch(batch.id);
    if (concurrent) return concurrent;
  const legacy = await legacyRowsForBatch(batch.id);
  if (legacy.length !== num(batch.total_rows)) fail(409, "Incomplete legacy import. Upload the original file again or ask an administrator to review it.");
  const submissionId = newId("csub");
  await sql(
    `insert into catalogue_submissions (
       id, batch_id, vendor_id, org_id, uploaded_by_user_id, status, source_document_label, total_rows,
       parsed_rows, invalid_rows, duplicate_rows, skipped_rows, matched_existing_rows, proposed_new_rows,
       submitted_rows, approved_rows, rejected_rows, published_rows, resubmission_count, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, 'draft', $6, $7, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), now())`,
    [submissionId, batch.id, batch.vendor_id, vendor.org_id || user.org_id || null, user.id, batch.filename, legacy.length]
  );
  const submission = await getSubmissionById(submissionId);
  for (const lr of legacy) {
    const raw = safeJson<Record<string, any>>(lr.raw_json, {});
    const { normalized } = validateAndNormalizeImportRow(raw);
    await insertWorkflowRow(submission, batch, vendor, lr, raw, normalized, num(lr.row_number));
  }
  await revalidateSubmission(submission.id);
  return (await getSubmissionById(submissionId)) || submission;
  });
}

async function insertWorkflowRow(submission: any, batch: any, vendor: any, legacy: any, raw: Record<string, any>, normalized: any, rowNumber: number) {
  const wid = newId("csr");
  await sql(
    `insert into catalogue_submission_rows (
       id, submission_id, batch_id, source_row_id, vendor_id, row_number,
       original_json, extracted_json, is_corrected,
       product_name, category_name, subcategory_name, material_type, model_name, sku_code,
       description, specification, specifications_json, brand, vendor_name, unit,
       unit_price_paise, gst_rate_bps, gst_included, availability_status, min_order_qty, delivery_locations,
       source_document, source_page, source_row_ref, extraction_confidence, requires_manual_correction,
       extraction_warnings_json, duplicate_flag, duplicate_action, approval_status, created_at, updated_at
     ) values (
       $1, $2, $3, $4, $5, $6,
       $7, $8, false,
       $9, $10, $11, $12, $13, $14,
       $15, $16, $17, $18, $19, $20,
       $21, $22, $23, $24, $25, $26,
       $27, $28, $29, $30, $31,
       $32, false, 'pending', 'draft', now(), now()
     )`,
    [
      wid, submission.id, batch.id, legacy.id, vendor.id, rowNumber,
      JSON.stringify(raw), JSON.stringify(raw),
      normalized.product_name || null, normalized.category_name || null, normalized.subcategory_name || null,
      normalized.material_type || null, normalized.model_name || null, normalized.sku_code || null,
      normalized.description || null, normalized.specification || null, normalized.specifications_json || null,
      normalized.brand || null, normalized.vendor_name || null, normalized.unit || "Unit",
      normalized.unit_price_paise, normalized.gst_rate_bps, Boolean(normalized.gst_included),
      normalized.availability_status || "in_stock", normalized.min_order_qty, normalized.delivery_locations,
      normalized.source_document || batch.filename || null, normalized.source_page, normalized.source_row_ref || String(rowNumber + 1),
      normalized.extraction_confidence || "high", Boolean(normalized.requires_manual_correction),
      JSON.stringify(normalized.validation_warnings || []),
    ]
  );
  return wid;
}

async function ensureCategoryProposal(submission: any, row: any, proposedName: string, proposedParent: string | null): Promise<any> {
  const all = await proposalsFor(submission.id);
  const found = all.find(
    (p) => p.proposed_name.toLowerCase() === proposedName.toLowerCase() && String(p.proposed_parent_name || "") === String(proposedParent || "")
  );
  if (found) return found;
  const pid = newId("ccp");
  await sql(
    `insert into catalogue_category_proposals (
       id, submission_id, row_id, proposed_name, proposed_parent_name, status, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, 'pending', now(), now())`,
    [pid, submission.id, row.id, proposedName.slice(0, 255), proposedParent ? proposedParent.slice(0, 255) : null]
  );
  return sqlOne<any>(`select * from catalogue_category_proposals where id = $1`, [pid]);
}

async function revalidateSubmission(submissionId: string) {
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  const vendor = await sqlOne<any>(`select * from vendors where id = $1`, [submission.vendor_id]);
  if (!batch || !vendor) fail(404, "Submission context not found");

  const rows = await rowsFor(submissionId);
  const legacyRows = await legacyRowsForBatch(batch.id);
  const legacyBySource = new Map<string, any>();
  const legacyByNumber = new Map<number, any>();
  for (const lr of legacyRows) {
    legacyBySource.set(lr.id, lr);
    legacyByNumber.set(num(lr.row_number), lr);
  }

  const categories = await sql(`select id, name, slug from material_categories`);
  const subcategories = await sql(`select id, category_id, name, slug from material_subcategories`);
  const materials = await sql(`select id, category_id, subcategory_id, material_code, name, spec, unit, is_active from materials`);
  const materialAliases = await sql(`select ma.alias_name, m.id, m.name from material_aliases ma join materials m on m.id = ma.material_id`);
  const brands = await sql(`select id, manufacturer_id, name, normalized_name, verification_status, is_active from catalogue_brands`);
  const manufacturers = await sql(`select id, name, normalized_name, is_active from catalogue_manufacturers`);
  const products = await sql(`select id, material_id, brand_id, manufacturer_id, name, normalized_name, model_name, verification_status, is_orderable, is_active from catalogue_products where is_active = true`);
  const variants = await sql(`select id, product_id, variant_name, normalized_variant_name, unit, is_active from catalogue_product_variants where is_active = true`);
  const orderables = await sql(`select id, variant_id, product_id, material_id, sku_code, display_label, normalized_label, unit, min_order_qty, is_orderable, is_active from catalogue_orderable_variants where is_active = true`);
  const existingListings = await sql(
    `select id, vendor_id, material_id, product_name, brand, specification, unit, unit_price_paise, gst_rate_bps, gst_included, availability_status, min_order_qty, delivery_locations, listing_status, is_active, import_batch_id
     from vendor_product_listings where vendor_id = $1 and is_active = true and (import_batch_id is null or import_batch_id <> $2)`,
    [vendor.id, batch.id]
  );

  const catByNorm = new Map<string, any>();
  categories.forEach((c) => catByNorm.set(norm(c.name), c));
  const catById = new Map<string, any>();
  categories.forEach((c) => catById.set(c.id, c));
  const subById = new Map<string, any>();
  subcategories.forEach((s) => subById.set(s.id, s));
  const subByCatNorm = new Map<string, any>();
  subcategories.forEach((s) => subByCatNorm.set(`${s.category_id}::${norm(s.name)}`, s));
  const matById = new Map<string, any>();
  const matByCode = new Map<string, any>();
  const matByNorm = new Map<string, any[]>();
  materials.forEach((m) => {
    matById.set(m.id, m);
    if (m.material_code) matByCode.set(String(m.material_code).toLowerCase(), m);
    const k = norm(m.name);
    if (!matByNorm.has(k)) matByNorm.set(k, []);
    matByNorm.get(k)!.push(m);
  });
  const aliasByNorm = new Map<string, any>();
  materialAliases.forEach((a: any) => aliasByNorm.set(norm(a.alias_name), a));
  const brandByNorm = new Map<string, any>();
  brands.forEach((b) => brandByNorm.set(norm(b.name), b));
  const brandById = new Map<string, any>();
  brands.forEach((b) => brandById.set(b.id, b));
  const mfrById = new Map<string, any>();
  manufacturers.forEach((m) => mfrById.set(m.id, m));
  const productById = new Map<string, any>();
  products.forEach((p) => productById.set(p.id, p));
  const variantById = new Map<string, any>();
  variants.forEach((v) => variantById.set(v.id, v));

  const skuSeen = new Map<string, any>();
  const priorFileRows: any[] = [];
  const unmatchedCategories: string[] = [];
  const missingRequired: any[] = [];
  const extractionWarnings: any[] = [];
  let parsedRows = 0;
  let invalidRows = 0;
  let duplicateRows = 0;
  let matchedExistingRows = 0;
  let proposedNewRows = 0;
  let submittedRows = 0;
  let approvedRows = 0;
  let rejectedRowsCount = 0;
  let publishedRows = 0;
  const lowConfidence: number[] = [];

  for (const r of rows) {
    const rawVals = rowValues(r);
    const { normalized, errors: baseErrors, warnings } = validateAndNormalizeImportRow(rawVals);
    const errs: any[] = baseErrors.map((message) => ({ field: null, code: "validation", message, severity: "error" }));
    if (r.requires_manual_correction && !r.is_corrected) {
      errs.push({ field: null, code: "manual_correction_required", message: "Low-confidence extracted record requires manual verification before submission.", severity: "error" });
    }
    const vals = normalized;
    const pname = String(vals.product_name || "");
    const pnameNorm = norm(pname);
    const brandNorm = norm(vals.brand);
    extractionWarnings.push(...warnings.map((message) => ({ row_number: num(r.row_number), message })));
    if (r.requires_manual_correction) lowConfidence.push(num(r.row_number));
    if (!pname) missingRequired.push({ row_number: num(r.row_number), field: "product_name" });
    if (pname) parsedRows++;

    const details = safeJson<Record<string, any>>(r.match_details_json, {});
    const manual = Boolean(details.manual_mapping);
    details.category = details.category || {};
    details.subcategory = details.subcategory || {};
    details.material = details.material || {};
    details.brand = details.brand || {};

    // ---- category / subcategory matching
    let cat: any = null;
    let sub: any = null;
    const providedCat = String(vals.category_name || "").trim();
    const providedSub = String(vals.subcategory_name || "").trim();
    if (providedCat) {
      cat = catByNorm.get(norm(providedCat)) || null;
      details.category = { provided: providedCat, matched: Boolean(cat), id: cat?.id || null, name: cat?.name || null };
    } else if (r.matched_category_id && catById.get(r.matched_category_id)) {
      cat = catById.get(r.matched_category_id);
    }
    if (providedSub) {
      if (cat) {
        sub = subByCatNorm.get(`${cat.id}::${norm(providedSub)}`) || null;
      } else {
        const cands = subcategories.filter((s) => norm(s.name) === norm(providedSub));
        if (cands.length === 1) {
          sub = cands[0];
          cat = catById.get(sub.category_id) || null;
        }
      }
      details.subcategory = { provided: providedSub, matched: Boolean(sub), id: sub?.id || null, name: sub?.name || null };
    } else if (r.matched_subcategory_id && subById.get(r.matched_subcategory_id)) {
      sub = subById.get(r.matched_subcategory_id);
    }

    // ---- material matching
    let material: any = null;
    let materialConfidence = "unmatched";
    const ref = String(vals.material_ref || "").trim();
    if (ref) {
      material = matById.get(ref) || matByCode.get(ref.toLowerCase()) || null;
      if (!material) {
        const cands = matByNorm.get(norm(ref)) || [];
        if (cands.length === 1) material = cands[0];
      }
      if (material) materialConfidence = "exact";
    }
    if (!material && pname) {
      const cands = matByNorm.get(pnameNorm) || [];
      if (cands.length === 1) {
        material = cands[0];
        materialConfidence = "exact";
      } else if (cands.length > 1 && sub) {
        const narrowed = cands.filter((m) => m.subcategory_id === sub.id);
        if (narrowed.length === 1) {
          material = narrowed[0];
          materialConfidence = "exact";
        }
      }
    }
    if (!material && pname) {
      const alias = aliasByNorm.get(pnameNorm);
      if (alias) {
        material = matById.get(alias.id) || null;
        if (material) materialConfidence = "high";
      }
    }
    if (!material && pname) {
      const pool = sub ? materials.filter((m) => m.subcategory_id === sub.id) : materials;
      let best: { score: number; m: any } | null = null;
      for (const m of pool.length ? pool : materials) {
        const sim = similarity(pname, m.name);
        if (sim >= 0.86 && (!best || sim > best.score)) best = { score: sim, m };
      }
      if (best) {
        material = best.m;
        materialConfidence = "fuzzy";
      }
    }
    if (manual && r.matched_material_id && matById.get(r.matched_material_id)) {
      material = matById.get(r.matched_material_id);
      materialConfidence = "admin_mapped";
    }

    if (material) {
      details.material = {
        provided: vals.material_ref || pname,
        matched: true,
        id: material.id,
        name: material.name,
        material_code: material.material_code,
        confidence: materialConfidence,
        ...(manual ? { mapped_by_admin: true } : {}),
      };
      if (cat && material.category_id && cat.id !== material.category_id) {
        errs.push({ field: "category_name", code: "category_mismatch", message: `Category does not match catalogue material '${material.name}'.`, severity: "error" });
      } else if (!cat && material.category_id) {
        cat = catById.get(material.category_id) || null;
        if (cat) details.category = { provided: providedCat || null, matched: true, id: cat.id, name: cat.name, derived_from_material: true };
      }
      if (sub && material.subcategory_id && sub.id !== material.subcategory_id) {
        errs.push({ field: "subcategory_name", code: "subcategory_mismatch", message: `Subcategory does not match catalogue material '${material.name}'.`, severity: "error" });
      } else if (!sub && material.subcategory_id) {
        sub = subById.get(material.subcategory_id) || null;
        if (sub) details.subcategory = { provided: providedSub || null, matched: true, id: sub.id, name: sub.name, derived_from_material: true };
      }
    } else {
      details.material = { provided: vals.material_ref || pname, matched: false, id: null, name: null, confidence: "unmatched" };
    }

    const unmatchedRow: string[] = [];
    if (providedCat && !details.category.matched) unmatchedRow.push(providedCat);
    if (providedSub && !details.subcategory.matched) unmatchedRow.push(`${cat?.name || providedCat || "Uncategorised"} / ${providedSub}`);
    if (!unmatchedRow.length && providedCat && !cat && !material) unmatchedRow.push(providedCat);
    for (const u of unmatchedRow) if (!unmatchedCategories.includes(u)) unmatchedCategories.push(u);

    // ---- brand / manufacturer matching (never fabricate)
    let brand: any = null;
    if (brandNorm) {
      brand = brandByNorm.get(brandNorm) || null;
      if (!brand && brands.length) {
        let best: { score: number; b: any } | null = null;
        for (const b of brands) {
          const sim = similarity(vals.brand, b.name);
          if (sim >= 0.9 && (!best || sim > best.score)) best = { score: sim, b };
        }
        if (best && best.score >= 0.95) brand = best.b;
      }
    }
    if (details.brand_override?.brand_id && brandById.get(details.brand_override.brand_id)) {
      brand = brandById.get(details.brand_override.brand_id);
    }
    const manufacturer = details.brand_override?.manufacturer_id && mfrById.get(details.brand_override.manufacturer_id)
      ? mfrById.get(details.brand_override.manufacturer_id)
      : brand?.manufacturer_id ? mfrById.get(brand.manufacturer_id) : null;
    details.brand = {
      ...(details.brand || {}),
      provided: vals.brand || null,
      matched: Boolean(brand),
      brand_id: brand?.id || null,
      brand_name: brand?.name || null,
      manufacturer_id: manufacturer?.id || null,
      manufacturer_name: manufacturer?.name || null,
      confidence: brand ? (brandNorm && norm(brand.name) === brandNorm ? "exact" : "fuzzy") : "unmatched",
    };

    // ---- product / variant / orderable matching
    let product: any = null;
    let variant: any = null;
    let orderable: any = null;
    if (material && pname) {
      const candidates = products.filter((p) => {
        if (p.material_id !== material.id) return false;
        if (brand && p.brand_id && p.brand_id !== brand.id) return false;
        return norm(p.name) === pnameNorm || (vals.model_name && norm(p.model_name) === norm(vals.model_name) && (!brand || p.brand_id === brand.id));
      });
      if (details.variant?.id && variantById.get(details.variant.id)) {
        variant = variantById.get(details.variant.id);
        product = productById.get(variant.product_id) || null;
      } else if (candidates.length) {
        product = candidates[0];
      }
      if (manual && r.matched_product_id && productById.get(r.matched_product_id)) product = productById.get(r.matched_product_id);
      if (product) {
        const pvars = variants.filter((v) => v.product_id === product.id);
        const vnorm = norm(vals.model_name || pname);
        for (const v of pvars) {
          if (norm(v.normalized_variant_name || v.variant_name) === vnorm) {
            variant = v;
            break;
          }
          if (vals.sku_code) {
            const ov = orderables.find((o) => o.variant_id === v.id && String(o.sku_code || "").toLowerCase() === String(vals.sku_code).toLowerCase());
            if (ov) {
              variant = v;
              orderable = ov;
              break;
            }
          }
        }
        if (!orderable && variant && vals.sku_code) {
          orderable = orderables.find((o) => o.variant_id === variant.id && String(o.sku_code || "").toLowerCase() === String(vals.sku_code).toLowerCase()) || null;
        }
      }
      if (!orderable && vals.sku_code && !variant) {
        orderable = orderables.find((o) => String(o.sku_code || "").toLowerCase() === String(vals.sku_code).toLowerCase()) || null;
        if (orderable) {
          variant = variantById.get(orderable.variant_id) || null;
          product = productById.get(orderable.product_id) || productById.get(variant?.product_id) || product;
        }
      }
    }
    details.product = product ? { matched: true, id: product.id, name: product.name, model_name: product.model_name, ...(manual ? { mapped_by_admin: true } : {}) } : (details.product || {});
    details.variant = variant ? { matched: true, id: variant.id, variant_name: variant.variant_name, ...(manual ? { mapped_by_admin: true } : {}) } : (details.variant || {});

    // ---- duplicate detection
    const candidates: any[] = [];
    const comparisonFields = (existing: any) => {
      const fields = ["product_name", "brand", "unit", "unit_price_paise", "unit", "gst_rate_bps", "min_order_qty", "specification", "model_name", "sku_code"];
      const matching: string[] = [];
      const differences: any[] = [];
      const uploaded: Record<string, any> = {
        product_name: vals.product_name,
        brand: vals.brand,
        unit: vals.unit,
        unit_price_paise: vals.unit_price_paise,
        gst_rate_bps: vals.gst_rate_bps,
        gst_included: vals.gst_included,
        availability_status: vals.availability_status,
        min_order_qty: vals.min_order_qty,
        model_name: vals.model_name,
        sku_code: vals.sku_code,
        specification: vals.specification,
      };
      const picked: Record<string, any> = {
        product_name: existing.product_name ?? existing.name,
        brand: existing.brand,
        unit: existing.unit,
        unit_price_paise: existing.unit_price_paise,
        gst_rate_bps: existing.gst_rate_bps,
        gst_included: existing.gst_included,
        availability_status: existing.availability_status,
        min_order_qty: existing.min_order_qty,
        model_name: existing.model_name,
        sku_code: existing.sku_code,
        specification: existing.specification,
      };
      for (const f of fields) {
        if (picked[f] === undefined || picked[f] === null) continue;
        const same = ["product_name", "brand", "unit", "specification", "model_name", "sku_code"].includes(f)
          ? norm(picked[f]) === norm(uploaded[f])
          : String(picked[f]) === String(uploaded[f]);
        if (same) matching.push(f);
        else differences.push({ field: f, existing: picked[f], uploaded: uploaded[f] });
      }
      if (uploaded.specification && !picked.specification && uploaded.specification) differences.push({ field: "specification", existing: null, uploaded: uploaded.specification });
      return { matching, differences, uploaded };
    };
    const addCandidate = (c: any) => {
      const key = `${c.type}:${c.target_type}:${c.target_id}`;
      if (!candidates.some((x) => `${x.type}:${x.target_type}:${x.target_id}` === key)) candidates.push(c);
    };

    if (vals.sku_code) {
      const skuKey = String(vals.sku_code).trim().toLowerCase();
      const priorSku = skuSeen.get(skuKey);
      if (priorSku) {
        errs.push({ field: "sku_code", code: "duplicate_sku_uploaded", message: `Duplicate SKU/product code '${vals.sku_code}' in uploaded file (also row ${priorSku.row_number}).`, severity: "error" });
        addCandidate({
          type: "duplicate_sku_uploaded",
          confidence: "exact",
          suggested_action: "skip",
          target_type: "uploaded_row",
          target_id: String(priorSku.row_number),
          existing_record: { row_number: priorSku.row_number, product_name: priorSku.product_name, brand: priorSku.brand, sku_code: priorSku.sku_code },
          uploaded_record: { product_name: vals.product_name, brand: vals.brand, sku_code: vals.sku_code },
          matching_fields: ["sku_code"],
          differences: [],
          reason: `Same SKU/product code as uploaded row ${priorSku.row_number}`,
        });
      } else {
        skuSeen.set(skuKey, { row_number: num(r.row_number), product_name: vals.product_name, brand: vals.brand, sku_code: vals.sku_code });
      }
    }
    if (pname) {
      for (const prior of priorFileRows) {
        if (prior.product_norm === pnameNorm && prior.brand_norm === brandNorm) {
          const samePrice = prior.unit_price_paise === vals.unit_price_paise;
          const sameUnit = norm(prior.unit) === norm(vals.unit);
          addCandidate({
            type: samePrice && sameUnit ? "uploaded_file_duplicate" : "uploaded_file_near_duplicate",
            confidence: samePrice && sameUnit ? "exact" : "high",
            suggested_action: "skip",
            target_type: "uploaded_row",
            target_id: String(prior.row_number),
            existing_record: { row_number: prior.row_number, product_name: prior.product_name, brand: prior.brand, unit: prior.unit, unit_price_paise: prior.unit_price_paise, specifications_json: prior.specifications_json },
            uploaded_record: { product_name: vals.product_name, brand: vals.brand, unit: vals.unit, unit_price_paise: vals.unit_price_paise, specifications_json: vals.specifications_json },
            matching_fields: ["product_name", "brand"],
            differences: samePrice && sameUnit ? [] : [{ field: "unit_price_paise", existing: prior.unit_price_paise, uploaded: vals.unit_price_paise }],
            reason: `Same product/brand as uploaded row ${prior.row_number}`,
          });
        }
      }
      priorFileRows.push({
        row_number: num(r.row_number),
        product_name: vals.product_name,
        brand: vals.brand,
        unit: vals.unit,
        unit_price_paise: vals.unit_price_paise,
        product_norm: pnameNorm,
        brand_norm: brandNorm,
        specifications_json: vals.specifications_json,
      });
    }
    for (const listing of existingListings) {
      const lName = norm(listing.product_name);
      const lBrand = norm(listing.brand);
      if (!lName) continue;
      const { matching, differences, uploaded } = comparisonFields(listing);
      if (lName === pnameNorm && (lBrand === brandNorm || (!brandNorm && !lBrand))) {
        const sameUnitPrice = norm(listing.unit) === norm(vals.unit) && listing.unit_price_paise === vals.unit_price_paise;
        addCandidate({
          type: sameUnitPrice ? "existing_vendor_listing" : "existing_vendor_listing_match",
          confidence: sameUnitPrice ? "exact" : "high",
          suggested_action: "update_existing",
          target_type: "vendor_listing",
          target_id: listing.id,
          existing_record: { ...listing, delivery_locations: locations(listing.delivery_locations) },
          uploaded_record: uploaded,
          matching_fields: matching,
          differences,
          reason: "Matches an existing product listing in your catalogue",
        });
      } else if (lBrand === brandNorm && brandNorm && similarity(listing.product_name, vals.product_name) >= 0.82) {
        addCandidate({
          type: "similar_product_name",
          confidence: "medium",
          suggested_action: "review",
          target_type: "vendor_listing",
          target_id: listing.id,
          existing_record: { ...listing, delivery_locations: locations(listing.delivery_locations) },
          uploaded_record: uploaded,
          matching_fields: matching,
          differences,
          reason: "Similar product name for the same brand",
        });
      }
    }
    if (orderable) {
      addCandidate({
        type: "duplicate_sku",
        confidence: "exact",
        suggested_action: "review",
        target_type: "orderable_variant",
        target_id: orderable.id,
        existing_record: { id: orderable.id, sku_code: orderable.sku_code, display_label: orderable.display_label, material_id: orderable.material_id, product_id: orderable.product_id },
        uploaded_record: { product_name: vals.product_name, brand: vals.brand, sku_code: vals.sku_code },
        matching_fields: ["sku_code"],
        differences: [],
        reason: "SKU/product code already exists in the catalogue",
      });
    }
    if (material) {
      const mExact = norm(material.name) === pnameNorm;
      addCandidate({
        type: "existing_catalogue_material",
        confidence: mExact ? "exact" : "high",
        suggested_action: "link_existing",
        target_type: "catalogue_material",
        target_id: material.id,
        existing_record: { id: material.id, material_code: material.material_code, name: material.name, category_id: material.category_id, subcategory_id: material.subcategory_id, spec: material.spec, unit: material.unit },
        uploaded_record: { product_name: vals.product_name, brand: vals.brand, unit: vals.unit, unit_price_paise: vals.unit_price_paise, specification: vals.specification },
        matching_fields: mExact ? ["product_name"] : ["material"],
        differences: mExact ? [] : [{ field: "material_name", existing: material.name, uploaded: vals.product_name }],
        reason: "Uploaded product matches an existing catalogue material",
      });
    }
    if (product) {
      addCandidate({
        type: vals.model_name ? "same_brand_model" : "existing_catalogue_product",
        confidence: "exact",
        suggested_action: "update_existing",
        target_type: "catalogue_product",
        target_id: product.id,
        existing_record: { id: product.id, name: product.name, model_name: product.model_name, brand_id: product.brand_id, material_id: product.material_id, verification_status: product.verification_status },
        uploaded_record: { product_name: vals.product_name, brand: vals.brand, model_name: vals.model_name, specification: vals.specification },
        matching_fields: ["product_name", ...(vals.model_name ? ["model_name"] : [])],
        differences: [],
        reason: "Existing catalogue product matches this brand/model combination",
      });
    }
    if (pname && (!material || norm(material.name) !== pnameNorm)) {
      const scored = (sub ? materials.filter((m) => m.subcategory_id === sub.id) : materials)
        .map((m) => ({ m, sim: similarity(m.name, pname) }))
        .filter((x) => x.sim >= 0.86 && (!material || x.m.id !== material.id))
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 3);
      for (const { m, sim } of scored) {
        addCandidate({
          type: "equivalent_material",
          confidence: "uncertain",
          suggested_action: "review",
          target_type: "catalogue_material",
          target_id: m.id,
          existing_record: { id: m.id, name: m.name, material_code: m.material_code, unit: m.unit },
          uploaded_record: { product_name: vals.product_name, brand: vals.brand, unit: vals.unit },
          matching_fields: [],
          differences: [{ field: "product_name", existing: m.name, uploaded: vals.product_name }],
          similarity: Math.round(sim * 100) / 100,
          reason: `Potentially equivalent material (${Math.round(sim * 100)}% similar)`,
        });
      }
    }

    // Preserve an explicit duplicate resolution only while its target candidate is still present
    let dupAction = r.duplicate_action || "pending";
    let dupTargetType = r.duplicate_target_type || null;
    let dupTargetId = r.duplicate_target_id || null;
    if (["update_existing", "merge_existing", "link_existing", "resolve_existing", "skip"].includes(dupAction)) {
      if (dupAction !== "skip" && dupTargetType && dupTargetId) {
        const stillValid = candidates.some((c) => c.target_type === dupTargetType && c.target_id === dupTargetId);
        const allowedActions = new Set(["update_existing", "merge_existing", "link_existing", "resolve_existing"]);
        if (!stillValid && allowedActions.has(dupAction)) {
          dupAction = "pending";
          dupTargetType = null;
          dupTargetId = null;
        }
      }
    } else {
      dupAction = "pending";
      dupTargetType = null;
      dupTargetId = null;
    }

    let categoryProposalId: string | null = r.category_proposal_id || null;
    if (!manual && !cat && providedCat) {
      const prop = await ensureCategoryProposal(submission, r, providedCat, providedSub || null);
      categoryProposalId = prop.id;
    } else if (!manual && !sub && providedSub) {
      const prop = await ensureCategoryProposal(submission, r, providedSub, cat?.name || providedCat || null);
      categoryProposalId = prop.id;
    }

    const errStrings = errs.map((e) => e.message);
    const rowStatus = r.approval_status === "skipped" || dupAction === "skip"
      ? "rejected"
      : errStrings.length
      ? "error"
      : ["published", "pending_approval", "approved", "correction_requested", "rejected"].includes(r.approval_status)
      ? r.approval_status === "published" ? "published" : (legacyBySource.get(r.source_row_id)?.row_status === "error" ? "ready" : legacyBySource.get(r.source_row_id)?.row_status || "ready")
      : "ready";

    // Update workflow row canonical fields, validation, duplicates, matches
    await sql(
      `update catalogue_submission_rows set
         product_name = $1, category_name = $2, subcategory_name = $3, material_type = $4,
         model_name = $5, sku_code = $6, description = $7, specification = $8, specifications_json = $9,
         brand = $10, vendor_name = $11, unit = $12, unit_price_paise = $13, gst_rate_bps = $14,
         gst_included = $15, availability_status = $16, min_order_qty = $17, delivery_locations = $18,
         source_document = $19, source_page = $20, source_row_ref = $21,
         extraction_confidence = $22, requires_manual_correction = $23,
         validation_errors_json = $24, validation_details_json = $24,
         duplicate_flag = $25, duplicate_reason = $26, duplicate_candidates_json = $27,
         duplicate_action = $28, duplicate_target_type = $29, duplicate_target_id = $30,
         matched_category_id = $31, matched_subcategory_id = $32, matched_material_id = $33,
         matched_brand_id = $34, matched_manufacturer_id = $35, matched_product_id = $36,
         matched_variant_id = $37, match_confidence = $38, match_details_json = $39,
         category_proposal_id = $40, updated_at = now()
       where id = $41`,
      [
        normalized.product_name || null, normalized.category_name || null, normalized.subcategory_name || null,
        normalized.material_type || null, normalized.model_name || null, normalized.sku_code || null,
        normalized.description || null, normalized.specification || null, normalized.specifications_json || null,
        normalized.brand || null, normalized.vendor_name || null, normalized.unit || "Unit",
        normalized.unit_price_paise, normalized.gst_rate_bps,
        Boolean(normalized.gst_included), normalized.availability_status || "in_stock", normalized.min_order_qty, normalized.delivery_locations,
        normalized.source_document || r.source_document || null, normalized.source_page, normalized.source_row_ref || r.source_row_ref || null,
        normalized.extraction_confidence || "high", Boolean(r.requires_manual_correction),
        errs.length ? JSON.stringify(errs) : null,
        candidates.length > 0, candidates.length ? (candidates[0].reason || "Possible duplicate") : null,
        candidates.length ? JSON.stringify(candidates) : null,
        dupAction, dupTargetType, dupTargetId,
        cat?.id || (manual ? r.matched_category_id : null), sub?.id || (manual ? r.matched_subcategory_id : null),
        material?.id || (manual ? r.matched_material_id : null),
        brand?.id || (details.brand_override?.brand_id ?? null), manufacturer?.id || (details.brand_override?.manufacturer_id ?? null),
        product?.id || (details.variant?.id ? variant?.product_id : (manual ? r.matched_product_id : null)),
        variant?.id || (manual ? r.matched_variant_id : null),
        materialConfidence,
        JSON.stringify(details),
        categoryProposalId,
        r.id,
      ]
    );

    const legacy = legacyBySource.get(r.source_row_id) || legacyByNumber.get(num(r.row_number));
    if (legacy) {
      await sql(
        `update vendor_import_rows set
           product_name = $1, brand = $2, specification = $3, unit = $4,
           unit_price_paise = $5, gst_rate_bps = $6, gst_included = $7, availability_status = $8,
           min_order_qty = $9, delivery_locations = $10, suggested_material_id = $11,
           suggested_material_name = $12, match_confidence = $13, duplicate_flag = $14,
           duplicate_reason = $15, validation_errors = $16, row_status = $17, updated_at = now()
         where id = $18`,
        [
          normalized.product_name || null, normalized.brand, normalized.specification, normalized.unit,
          normalized.unit_price_paise, normalized.gst_rate_bps, Boolean(normalized.gst_included),
          normalized.availability_status, normalized.min_order_qty, normalized.delivery_locations,
          material?.id || (manual ? r.matched_material_id : null), material?.name || (manual ? r.suggested_material_name : null),
          materialConfidence, candidates.length > 0, candidates.length ? candidates[0].reason : null,
          errStrings.length ? JSON.stringify(errStrings) : null,
          dupAction === "skip" || r.approval_status === "skipped" ? "rejected" : errStrings.length ? "error" : r.approval_status === "published" ? "published" : "ready",
          legacy.id,
        ]
      );
    }

    // counters
    invalidRows += errStrings.length ? 1 : 0;
    duplicateRows += candidates.length ? 1 : 0;
    matchedExistingRows += material ? 1 : 0;
    proposedNewRows += !material && pname ? 1 : 0;
    if (["pending_approval", "approved", "published", "correction_requested", "rejected"].includes(r.approval_status)) submittedRows++;
    if (r.approval_status === "approved") approvedRows++;
    if (r.approval_status === "published") publishedRows++;
    if (r.approval_status === "rejected" || r.approval_status === "correction_requested") rejectedRowsCount++;
  }

  const proposals = await proposalsFor(submissionId);
  const finalRows = await rowsFor(submissionId);
  let status = submission.status;
  const statuses = new Set(finalRows.map((r) => r.approval_status));
  if (["draft", "pending_approval", "rejected", "correction_requested"].includes(submission.status)) {
    if (submission.status !== "pending_approval" && submission.status !== "rejected" && submission.status !== "correction_requested") status = "draft";
  }
  computedSummaryUpdate(submission, status, proposals, finalRows);

  const summary = buildSummary(
    { ...submission, parsed_rows: parsedRows, invalid_rows: invalidRows, duplicate_rows: duplicateRows, unmatched_categories_json: JSON.stringify(unmatchedCategories), missing_required_json: JSON.stringify(missingRequired), extraction_warnings_json: JSON.stringify(extractionWarnings) },
    finalRows,
    proposals
  );
  await sql(
    `update catalogue_submissions set
       parsed_rows = $1, invalid_rows = $2, duplicate_rows = $3, skipped_rows = $4,
       matched_existing_rows = $5, proposed_new_rows = $6, submitted_rows = $7, approved_rows = $8,
       rejected_rows = $9, published_rows = $10,
       unmatched_categories_json = $11, missing_required_json = $12, extraction_warnings_json = $13,
       extraction_summary_json = $14, updated_at = now()
     where id = $15`,
    [
      parsedRows, invalidRows, duplicateRows, summary.skipped_records,
      matchedExistingRows, proposedNewRows, submittedRows, approvedRows,
      rejectedRowsCount, publishedRows,
      JSON.stringify(unmatchedCategories), JSON.stringify(missingRequired), JSON.stringify(extractionWarnings),
      JSON.stringify({ low_confidence_rows: lowConfidence, unmatched_categories: unmatchedCategories }),
      submissionId,
    ]
  );
  return summary;
}

function computedSummaryUpdate(submission: any, status: string, _proposals: any[], _rows: any[]) {
  submission.status = status;
  // status transitions are handled explicitly in route handlers; revalidation never auto-publishes
  void _proposals;
  void _rows;
}

function assertCompleteImport(batch: any, rows: any[], legacyRows: any[]) {
  const expected = num(batch.total_rows);
  if (rows.length !== expected || legacyRows.length !== expected) {
    fail(409, "Incomplete legacy import. Upload the original file again or ask an administrator to review it.");
  }
}

async function workflowDetail(batchOrSubmission: any, opts: { admin?: boolean; includeHistory?: boolean } = {}) {
  let submission: any;
  let batch: any;
  if (batchOrSubmission.batch_id && batchOrSubmission.vendor_id && !batchOrSubmission.filename) {
    submission = batchOrSubmission;
    batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  } else {
    batch = batchOrSubmission;
    submission = await ensureSubmissionForBatch(batch, { id: batch.vendor_id, org_id: null }, { id: "", org_id: null, role: "system" } as any);
  }
  if (!batch) fail(404, "Import batch not found");
  const rows = await rowsFor(submission.id);
  const legacyRows = await legacyRowsForBatch(batch.id);
  assertCompleteImport(batch, rows, legacyRows);
  const legacyBySource = new Map<string, any>();
  legacyRows.forEach((l) => legacyBySource.set(l.id, l));
  const proposals = await proposalsFor(submission.id);
  const summary = buildSummary(submission, rows, proposals);
  const history = opts.includeHistory === false ? [] : await historyFor(submission.id);
  const sourceUrl = batch.storage_key
    ? `/api/v1/vendors/me/imports/${batch.id}/source-file?t=${encodeURIComponent(signSourceToken(batch.id, opts.admin ? "admin" : "vendor", batch.filename, batch.storage_content_type || "application/octet-stream"))}`
    : null;
  const out: any = {
    id: batch.id,
    vendor_id: batch.vendor_id,
    filename: batch.filename,
    file_type: batch.file_type,
    file_size_bytes: num(batch.file_size_bytes),
    status: batch.status,
    total_rows: num(batch.total_rows),
    valid_rows: num(batch.valid_rows),
    invalid_rows: num(batch.invalid_rows),
    confirmed_rows: num(batch.confirmed_rows),
    confirmed_at: iso(batch.confirmed_at),
    error_summary: batch.error_summary || null,
    storage_backend: batch.storage_backend || null,
    storage_object_stored: Boolean(batch.storage_key),
    created_at: iso(batch.created_at),
    updated_at: iso(batch.updated_at),
    submission_id: submission.id,
    submission_status: submission.status,
    approval_status: submission.status,
    rejection_reason: submission.rejection_reason || null,
    correction_notes: submission.correction_notes || null,
    decision_reason: submission.decision_reason || null,
    reviewed_by: submission.reviewed_by || null,
    reviewed_at: iso(submission.reviewed_at),
    submitted_at: iso(submission.submitted_at),
    published_at: iso(submission.published_at),
    submission_rejection_reason: submission.rejection_reason || null,
    submission_correction_notes: submission.correction_notes || null,
    resubmission_count: num(submission.resubmission_count),
    can_resubmit: ["rejected", "correction_requested", "partially_approved"].includes(submission.status) && batch.status !== "confirmed",
    can_edit: batch.status !== "confirmed" || ["correction_requested", "rejected"].includes(submission.status),
    submission: {
      id: submission.id,
      batch_id: submission.batch_id,
      vendor_id: submission.vendor_id,
      status: submission.status,
      rejection_reason: submission.rejection_reason || null,
      correction_notes: submission.correction_notes || null,
      decision_reason: submission.decision_reason || null,
      reviewed_by: submission.reviewed_by || null,
      reviewed_at: iso(submission.reviewed_at),
      submitted_at: iso(submission.submitted_at),
      published_at: iso(submission.published_at),
      resubmission_count: num(submission.resubmission_count),
      summary,
    },
    summary,
    confirmation_preview: buildConfirmationPreview(summary),
    parsed_rows: num(submission.parsed_rows),
    duplicate_candidates_count: summary.duplicate_candidates,
    unmatched_categories: summary.unmatched_categories,
    missing_required_fields: summary.missing_required_fields,
    extraction_warnings: summary.extraction_warnings,
    rows: rows.map((r) => serializeRow(r, legacyBySource.get(r.source_row_id))),
    history,
  };
  if (opts.admin) {
    const vendor = await sqlOne<any>(`select id, name, is_verified, verification_status, town from vendors where id = $1`, [batch.vendor_id]);
    out.vendor = vendor ? { id: vendor.id, name: vendor.name, is_verified: Boolean(vendor.is_verified), verification_status: vendor.verification_status, town: vendor.town } : null;
    out.source_file = {
      filename: batch.filename,
      file_type: batch.file_type,
      file_size_bytes: num(batch.file_size_bytes),
      storage_backend: batch.storage_backend || null,
      storage_object_stored: Boolean(batch.storage_key),
      download_url: sourceUrl,
    };
    out.category_proposals = proposals.map(serializeProposal);
  }
  return out;
}

async function ensureCanEdit(submission: any, batch: any) {
  if (["pending_approval", "approved", "partially_approved", "published", "partially_published"].includes(submission.status)) {
    fail(409, "Submission is locked while awaiting approval or after approval/publication");
  }
  if (batch.status === "confirmed" && !["correction_requested", "rejected", "partially_approved"].includes(submission.status)) {
    fail(409, "Import batch has already been confirmed");
  }
}

export async function wfVendorUpload(req: NextRequest, user: SessionUser) {
  requireVendorAccount(user);
  if (!dbConfigured()) fail(503, "Database is not configured");
  const vendor = await resolveVendor(user);
  const requestBytes = Number(req.headers.get("content-length") || 0);
  if (requestBytes > MAX_IMPORT_REQUEST_BYTES) fail(413, IMPORT_FILE_TOO_LARGE);
  const ctype = (req.headers.get("content-type") || "").toLowerCase();
  let filename = "";
  let fileBuf: Buffer = Buffer.alloc(0);
  let declaredContentType = "";
  if (ctype.includes("multipart/form-data")) {
    const fd = await req.formData();
    const f = fd.get("file");
    if (!f || typeof (f as any).arrayBuffer !== "function") fail(400, "Multipart 'file' upload field is required");
    const fileObj = f as File;
    filename = fileObj.name || "";
    declaredContentType = fileObj.type || "";
    if (fileObj.size > MAX_IMPORT_BYTES) fail(413, IMPORT_FILE_TOO_LARGE);
    fileBuf = Buffer.from(await fileObj.arrayBuffer());
  } else {
    const body = await req.json().catch(() => ({} as any));
    filename = String(body.filename || "").trim();
    declaredContentType = String(body.content_type || "").trim();
    const b64 = String(body.content_base64 || "").trim();
    if (!filename || !b64) fail(400, "Provide multipart file or JSON {filename, content_base64}");
    if (b64.length > MAX_IMPORT_BASE64_CHARS) fail(413, IMPORT_FILE_TOO_LARGE);
    if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(b64)) fail(400, "Invalid base64 file content");
    fileBuf = Buffer.from(b64, "base64");
    if (fileBuf.toString("base64") !== b64) fail(400, "Invalid base64 file content");
  }
  if (fileBuf.length > MAX_IMPORT_BYTES) fail(413, IMPORT_FILE_TOO_LARGE);
  if (!filename || filename.length > 255 || declaredContentType.length > 255) {
    fail(400, "Invalid file name or content type");
  }

  let ext = "";
  let rawRows: Record<string, string>[] = [];
  try {
    const parsed = parseUploadedCatalogFile(filename, fileBuf, declaredContentType || undefined);
    ext = parsed.ext;
    rawRows = parsed.rows;
  } catch (err: any) {
    if (err instanceof CatalogImportError) fail(err.statusCode, err.message);
    throw err;
  }

  // Optional caller key is scoped to the vendor. Retrying an ambiguous
  // response returns precisely the same complete batch, not another import.
  const uploadKey = (req.headers.get("idempotency-key") || "").trim();
  if (uploadKey && !/^[A-Za-z0-9._-]{1,128}$/.test(uploadKey)) fail(400, "Invalid upload idempotency key");
  const batchId = uploadKey
    ? "vib_" + crypto.createHash("sha256").update(JSON.stringify([vendor.id, uploadKey])).digest("hex").slice(0, 28)
    : newId("vib");
  return withSqlTransaction(async () => {
  if (uploadKey) {
    // Same-vendor uploads using this key serialize even before the batch exists.
    const owner = await sqlOne<any>(`select id from vendors where id = $1 for update`, [vendor.id]);
    if (!owner) fail(404, "Supplier profile not found");
    const existingBatch = await sqlOne<any>(`select * from vendor_import_batches where id = $1 and vendor_id = $2`, [batchId, vendor.id]);
    if (existingBatch) {
      const existingSubmission = await getSubmissionByBatch(batchId);
      if (!existingSubmission || existingBatch.filename !== filename ||
          (existingSubmission.source_content_type || "") !== (declaredContentType || "application/octet-stream") ||
          existingSubmission.source_content_base64 !== fileBuf.toString("base64")) {
        fail(409, "Upload idempotency key belongs to a different file");
      }
      return json(await workflowDetail(existingBatch, { includeHistory: true }));
    }
  }
  const storageKey = `db-private://${vendor.id}/${batchId}/${filename.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 120)}`;
  await sql(
    `insert into vendor_import_batches (
       id, vendor_id, uploaded_by_user_id, filename, file_type, file_size_bytes, status, total_rows,
       storage_key, storage_backend, storage_content_type, storage_size_bytes,
       valid_rows, invalid_rows, confirmed_rows, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, $6, 'preview', $7, $8, 'db-private', $9, $10, 0, 0, 0, now(), now())`,
    [batchId, vendor.id, user.id, filename.slice(0, 255), ext, fileBuf.length, rawRows.length, storageKey, declaredContentType || null, fileBuf.length]
  );
  const submissionId = newId("csub");
  await sql(
    `insert into catalogue_submissions (
       id, batch_id, vendor_id, org_id, uploaded_by_user_id, status, source_document_label,
       source_content_base64, source_content_type, total_rows,
       parsed_rows, invalid_rows, duplicate_rows, skipped_rows, matched_existing_rows, proposed_new_rows,
       submitted_rows, approved_rows, rejected_rows, published_rows, resubmission_count, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, 'draft', $6, $7, $8, $9, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, now(), now())`,
    [submissionId, batchId, vendor.id, vendor.org_id || user.org_id || null, user.id, filename.slice(0, 255), fileBuf.toString("base64"), declaredContentType || "application/octet-stream", rawRows.length]
  );
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  const submission = await getSubmissionById(submissionId);

  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i];
    const { normalized, errors } = validateAndNormalizeImportRow(raw);
    const legacyId = newId("vir");
    await sql(
      `insert into vendor_import_rows (
         id, batch_id, row_number, raw_json, product_name, brand, specification, unit,
         unit_price_paise, gst_rate_bps, gst_included, availability_status, min_order_qty,
         delivery_locations, match_confidence, validation_errors, row_status, duplicate_flag, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, false, now(), now())`,
      [
        legacyId, batchId, i + 1, JSON.stringify(raw), normalized.product_name || null, normalized.brand,
        normalized.specification, normalized.unit, normalized.unit_price_paise, normalized.gst_rate_bps,
        Boolean(normalized.gst_included), normalized.availability_status, normalized.min_order_qty,
        normalized.delivery_locations, "unmatched", errors.length ? JSON.stringify(errors) : null,
        errors.length ? "error" : "ready",
      ]
    );
    const legacy = { id: legacyId, row_number: i + 1 };
    await insertWorkflowRow(submission, batch, vendor, legacy, raw, normalized, i + 1);
  }
  const validation = await revalidateSubmission(submissionId);
  await sql(`update vendor_import_batches set valid_rows = $1, invalid_rows = $2, updated_at = now() where id = $3`, [
    rawRows.length - validation.invalid_records, validation.invalid_records, batchId
  ]);
  const freshSubmission = await getSubmissionById(submissionId);
  await addHistory(freshSubmission, "uploaded", { user, details: { filename, file_type: ext, total_rows: rawRows.length } });
  await audit("VENDOR_CATALOG_IMPORT_PREVIEWED", "vendor_import_batch", batchId, { orgId: user.org_id, userId: user.id, details: { file_type: ext, total_rows: rawRows.length } });
  const freshBatch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  return json(await workflowDetail(freshBatch, { includeHistory: true }));
  });
}

export async function wfListVendorImports(user: SessionUser) {
  requireVendorAccount(user);
  const vendor = await resolveVendor(user);
  const batches = await sql<any>(`select * from vendor_import_batches where vendor_id = $1 order by created_at desc`, [vendor.id]);
  const out: any[] = [];
  for (const batch of batches) {
    const submission = await ensureSubmissionForBatch(batch, vendor, user);
    const rows = await rowsFor(submission.id);
    const proposals = await proposalsFor(submission.id);
    out.push({
      id: batch.id,
      vendor_id: batch.vendor_id,
      filename: batch.filename,
      file_type: batch.file_type,
      status: batch.status,
      total_rows: num(batch.total_rows),
      valid_rows: num(batch.valid_rows),
      invalid_rows: num(batch.invalid_rows),
      confirmed_rows: num(batch.confirmed_rows),
      created_at: iso(batch.created_at),
      submission_id: submission.id,
      submission_status: submission.status,
      rejection_reason: submission.rejection_reason || null,
      correction_notes: submission.correction_notes || null,
      summary: buildSummary(submission, rows, proposals),
    });
  }
  return json(out);
}

export async function wfVendorImportDetail(user: SessionUser, batchId: string) {
  requireVendorAccount(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  const vendor = await resolveVendor(user);
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized to access another vendor's import batch");
  const owner = batch.vendor_id === vendor.id ? vendor : await sqlOne<any>(`select * from vendors where id = $1`, [batch.vendor_id]);
  const submission = await ensureSubmissionForBatch(batch, owner || vendor, user);
  return json(await workflowDetail({ ...batch, submission }, { includeHistory: true }));
}

export async function wfVendorImportHistory(user: SessionUser, batchId: string) {
  requireVendorAccount(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  const vendor = await resolveVendor(user);
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized to access another vendor's import batch");
  const submission = await ensureSubmissionForBatch(batch, vendor, user);
  return json({ submission_id: submission.id, history: await historyFor(submission.id) });
}

export async function wfVendorDownloadUrl(user: SessionUser, batchId: string) {
  requireVendorAccount(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  const vendor = await resolveVendor(user);
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized to access another vendor's import batch");
  if (!batch.storage_key) fail(404, "No stored source file is available for this import");
  const token = signSourceToken(batch.id, "vendor", batch.filename, batch.storage_content_type || "application/octet-stream");
  return json({
    url: `/api/v1/vendors/me/imports/${batch.id}/source-file?t=${encodeURIComponent(token)}`,
    expires_in: 900,
    storage_backend: batch.storage_backend || "db-private",
  });
}

export async function wfAdminDownloadUrl(user: SessionUser, submissionId: string) {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  if (!batch || !batch.storage_key) fail(404, "No stored source file is available");
  const token = signSourceToken(batch.id, "admin", batch.filename, batch.storage_content_type || "application/octet-stream");
  return json({
    url: `/api/v1/admin/catalogue/submissions/${submission.id}/source-file?t=${encodeURIComponent(token)}`,
    expires_in: 900,
    storage_backend: batch.storage_backend || "db-private",
  });
}

/** Admin routes are keyed by submission ID; source tokens are bound to batch ID. */
export async function wfAdminSourceFile(user: SessionUser, submissionId: string, token: string) {
  if (!isPlatformAdmin(user)) fail(403, "Administrator access required");
  const submission = await sqlOne<any>("select id, batch_id from catalogue_submissions where id = $1", [submissionId]);
  if (!submission) fail(404, "Catalogue submission not found");
  if (!token) {
    // Preserve authenticated direct-download compatibility with the original route.
    const signed = await wfAdminDownloadUrl(user, submissionId).then((r) => r.json());
    token = new URL(String(signed.url || ""), "http://local").searchParams.get("t") || "";
  }
  return wfSourceFile(submission.batch_id, token, ["admin"]);
}

export async function wfSourceFile(batchId: string, token: string, allowedScopes: string[]) {
  const payload = verifySourceToken(token, batchId, allowedScopes);
  const submission = await getSubmissionByBatch(batchId);
  if (!submission || !submission.source_content_base64) fail(404, "Source file is not stored in the database for this submission");
  const buf = Buffer.from(submission.source_content_base64, "base64");
  if (buf.length > MAX_IMPORT_RESPONSE_BYTES) {
    fail(413, "This original is too large for direct hosted download. It remains stored; ask your administrator to migrate it to private object storage.");
  }
  const safeName = String(payload.fn || "source-file").replace(/["\r\n]/g, "_");
  return new Response(buf, {
    status: 200,
    headers: {
      "Content-Type": payload.ct || "application/octet-stream",
      "Content-Disposition": `attachment; filename="${safeName}"`,
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function applyEditToRaw(base: Record<string, any>, body: any): Record<string, any> {
  const merged = { ...base };
  const setIf = (key: string, val: any) => {
    if (val !== undefined) merged[key] = val;
  };
  setIf("product_name", body.product_name);
  setIf("brand", body.brand);
  setIf("category_name", body.category_name);
  setIf("subcategory_name", body.subcategory_name);
  setIf("material_type", body.material_type);
  setIf("model_name", body.model_name);
  setIf("sku_code", body.sku_code);
  setIf("description", body.description);
  setIf("specification", body.specification);
  setIf("vendor_name", body.vendor_name);
  setIf("unit", body.unit);
  setIf("gst_included", body.gst_included);
  setIf("availability_status", body.availability_status);
  setIf("min_order_qty", body.min_order_qty);
  setIf("delivery_locations", body.delivery_locations);
  setIf("gst_rate", body.gst_rate);
  if (body.gst_rate_bps !== undefined) merged.gst_rate = Number(body.gst_rate_bps) / 100;
  if (body.unit_price_inr !== undefined) merged.unit_price = body.unit_price_inr;
  if (body.unit_price_paise !== undefined) merged.unit_price = Number(body.unit_price_paise) / 100;
  if (body.specifications !== undefined) {
    merged.specifications = typeof body.specifications === "string" ? body.specifications : JSON.stringify(body.specifications);
    delete merged.specification;
  }
  delete merged._requires_manual_correction;
  merged._extraction_confidence = "high";
  return merged;
}

export async function wfEditImportRow(user: SessionUser, batchId: string, rowId: string, body: any) {
  return withSqlTransaction(async () => {
  requireVendorAccount(user);
  const vendor = await resolveVendor(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1 for update`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized");
  const submission = await ensureSubmissionForBatch(batch, vendor, user);
  await ensureCanEdit(submission, batch);
  const allRows = await rowsFor(submission.id);
  const row = allRows.find((r) => r.id === rowId || r.source_row_id === rowId);
  if (!row) fail(404, "Import row not found");

  if (body.row_status === "rejected") {
    await sql(`update catalogue_submission_rows set approval_status = 'skipped', duplicate_action = 'skip', approval_reason = 'Skipped by vendor', updated_at = now() where id = $1`, [row.id]);
    await revalidateSubmission(submission.id);
    const freshRows = await rowsFor(submission.id);
    const legacyRows = await legacyRowsForBatch(batch.id);
    const fresh = freshRows.find((r) => r.id === row.id);
    const lr = legacyRows.find((l) => l.id === fresh.source_row_id);
    await addHistory(submission, "row_skipped", { user, rowId: row.id, details: { row_number: num(row.row_number) } });
    return json(serializeRow(fresh, lr));
  }

  const extracted = safeJson<Record<string, any>>(row.extracted_json, {});
  const corrected = safeJson<Record<string, any> | null>(row.corrected_json, null);
  const base = row.is_corrected && corrected ? corrected : extracted;
  const mergedRaw = applyEditToRaw(base, body);
  if (body.suggested_material_id !== undefined) {
    const mid = String(body.suggested_material_id || "").trim();
    const details = safeJson<Record<string, any>>(row.match_details_json, {});
    if (mid) {
      const mat = await sqlOne<any>(`select id, name, category_id, subcategory_id, manufacturer_id, material_code from materials where id = $1 or material_code = $1`, [mid]);
      if (!mat) fail(400, "Referenced suggested_material_id not found");
      details.manual_mapping = true;
      details.material = { matched: true, id: mat.id, name: mat.name, material_code: mat.material_code, confidence: "manual" };
      await sql(`update catalogue_submission_rows set matched_material_id = $1, match_details_json = $2 where id = $3`, [mat.id, JSON.stringify(details), row.id]);
    }
  }
  const { normalized } = validateAndNormalizeImportRow(mergedRaw);
  await sql(
    `update catalogue_submission_rows set
       corrected_json = $1, is_corrected = true, requires_manual_correction = false,
       extraction_confidence = 'high',
       product_name = $2, category_name = $3, subcategory_name = $4, material_type = $5,
       model_name = $6, sku_code = $7, description = $8, specification = $9, specifications_json = $10,
       brand = $11, vendor_name = $12, unit = $13, unit_price_paise = $14, gst_rate_bps = $15,
       gst_included = $16, availability_status = $17, min_order_qty = $18, delivery_locations = $19,
       source_document = $20, source_page = $21, source_row_ref = $22,
       approval_status = case when approval_status in ('rejected','correction_requested','skipped','draft') then 'draft' else approval_status end,
       approval_reason = case when approval_status in ('rejected','correction_requested','skipped','draft') then null else approval_reason end,
       updated_at = now()
     where id = $23`,
    [
      JSON.stringify(mergedRaw), normalized.product_name || null, normalized.category_name || null,
      normalized.subcategory_name || null, normalized.material_type || null, normalized.model_name || null,
      normalized.sku_code || null, normalized.description || null, normalized.specification || null,
      normalized.specifications_json || null, normalized.brand || null, normalized.vendor_name || null,
      normalized.unit || "Unit", normalized.unit_price_paise, normalized.gst_rate_bps,
      Boolean(normalized.gst_included), normalized.availability_status || "in_stock", normalized.min_order_qty,
      normalized.delivery_locations, normalized.source_document || row.source_document || null,
      normalized.source_page, normalized.source_row_ref || row.source_row_ref || null, row.id,
    ]
  );
  await revalidateSubmission(submission.id);
  const freshRows = await rowsFor(submission.id);
  const legacyRows = await legacyRowsForBatch(batch.id);
  const fresh = freshRows.find((r) => r.id === row.id)!;
  const lr = legacyRows.find((l) => l.id === fresh.source_row_id);
  await addHistory(submission, "row_corrected", { user, rowId: row.id, details: { row_number: num(row.row_number), fields: Object.keys(body || {}) } });
  return json(serializeRow(fresh, lr));
  });
}

export async function wfRevalidateImport(user: SessionUser, batchId: string) {
  return withSqlTransaction(async () => {
  requireVendorAccount(user);
  const vendor = await resolveVendor(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1 for update`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized");
  const submission = await ensureSubmissionForBatch(batch, vendor, user);
  if (["pending_approval", "approved", "partially_approved", "published", "partially_published"].includes(submission.status)) {
    fail(409, "Submission is locked while awaiting approval or after approval/publication");
  }
  await revalidateSubmission(submission.id);
  const fresh = await sqlOne<any>(`select * from catalogue_submissions where id = $1`, [submission.id]);
  await addHistory(fresh, "revalidated", { user });
  const freshBatch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  return json(await workflowDetail(freshBatch, { includeHistory: true }));
  });
}

export async function wfResolveDuplicate(user: SessionUser, batchId: string, rowId: string, body: any) {
  return withSqlTransaction(async () => {
  requireVendorAccount(user);
  const vendor = await resolveVendor(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1 for update`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized");
  const submission = await ensureSubmissionForBatch(batch, vendor, user);
  await ensureCanEdit(submission, batch);
  const allRows = await rowsFor(submission.id);
  const row = allRows.find((r) => r.id === rowId || r.source_row_id === rowId);
  if (!row) fail(404, "Import row not found");
  const action = String(body.action || "").trim().toLowerCase();
  const allowed = new Set(["pending", "skip", "create_new", "update_existing", "merge_existing", "link_existing", "resolve_existing"]);
  if (!allowed.has(action)) fail(400, "Unsupported duplicate resolution action");
  let targetType: string | null = body.target_type || null;
  let targetId: string | null = body.target_id || null;
  if (action !== "pending" && action !== "skip") {
    if (!targetType || !targetId) fail(400, "target_type and target_id are required for the selected duplicate resolution");
    const cands = safeJson<any[]>(row.duplicate_candidates_json, []);
    const match = cands.find((c) => c.target_type === targetType && String(c.target_id) === String(targetId));
    if (!match) fail(400, "Selected duplicate target is not one of the detected duplicate candidates");
    if (targetType === "vendor_listing") {
      const listing = await sqlOne<any>(`select id, vendor_id from vendor_product_listings where id = $1`, [targetId]);
      if (!listing || listing.vendor_id !== vendor.id) fail(400, "Duplicate target listing is unavailable or belongs to another vendor");
    } else if (targetType === "catalogue_material") {
      const mat = await sqlOne<any>(`select id from materials where id = $1`, [targetId]);
      if (!mat) fail(400, "Duplicate target material not found");
    } else if (targetType === "catalogue_product") {
      const prod = await sqlOne<any>(`select id from catalogue_products where id = $1`, [targetId]);
      if (!prod) fail(400, "Duplicate target product not found");
    } else if (targetType === "orderable_variant") {
      const ov = await sqlOne<any>(`select id from catalogue_orderable_variants where id = $1`, [targetId]);
      if (!ov) fail(400, "Duplicate target SKU not found");
    }
  }
  if (action === "skip") {
    await sql(
      `update catalogue_submission_rows set duplicate_action = 'skip', duplicate_target_type = $1, duplicate_target_id = $2,
         approval_status = 'skipped', approval_reason = 'Skipped as duplicate by vendor', updated_at = now() where id = $3`,
      [targetType, targetId, row.id]
    );
  } else if (action === "pending") {
    await sql(
      `update catalogue_submission_rows set duplicate_action = 'pending', duplicate_target_type = null, duplicate_target_id = null,
         approval_status = case when approval_status = 'skipped' then 'draft' else approval_status end, updated_at = now() where id = $1`,
      [row.id]
    );
  } else {
    await sql(
      `update catalogue_submission_rows set duplicate_action = $1, duplicate_target_type = $2, duplicate_target_id = $3,
         approval_reason = null, updated_at = now() where id = $4`,
      [action, targetType, targetId, row.id]
    );
  }
  await revalidateSubmission(submission.id);
  const freshRows = await rowsFor(submission.id);
  const legacyRows = await legacyRowsForBatch(batch.id);
  const fresh = freshRows.find((r) => r.id === row.id)!;
  const lr = legacyRows.find((l) => l.id === fresh.source_row_id);
  await addHistory(submission, "duplicate_resolved", { user, rowId: row.id, details: { row_number: num(row.row_number), action, target_type: targetType, target_id: targetId } });
  return json(serializeRow(fresh, lr));
  });
}

async function confirmResponse(submission: any, batch: any, extra: any = {}) {
  const rows = await rowsFor(submission.id);
  assertCompleteImport(batch, rows, await legacyRowsForBatch(batch.id));
  return {
    status: "success",
    batch_id: batch.id,
    submission_id: submission.id,
    confirmed_rows: extra.confirmed_rows ?? rows.filter((r) => r.approval_status !== "draft").length,
    created_listing_ids: extra.created_listing_ids || rows.filter((r) => r.listing_id).map((r) => r.listing_id),
    listing_status: "pending_review",
    approval_status: submission.status,
    submission_status: submission.status,
    idempotent_replay: Boolean(extra.idempotent_replay),
  };
}

export async function wfConfirmImport(user: SessionUser, batchId: string, body: any) {
  return withSqlTransaction(async () => {
  requireVendorAccount(user);
  const vendor = await resolveVendor(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1 for update`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized");
  const submission = await ensureSubmissionForBatch(batch, vendor, user);
  const resubmission = batch.status === "correction_requested" || ["correction_requested", "rejected", "partially_approved"].includes(submission.status);
  const idem = String(body?.idempotency_key || "").trim() || null;
  if (idem) {
    const existingKey = await sqlOne<any>(`select * from catalogue_submissions where idempotency_key = $1`, [idem]);
    if (existingKey) {
      if (existingKey.id !== submission.id) fail(409, "idempotency_key was already used for a different submission");
      if (!resubmission) {
        const b = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [existingKey.batch_id]);
        return json(await confirmResponse(existingKey, b, { idempotent_replay: true }));
      }
      fail(409, "Use a new idempotency_key when resubmitting");
    }
    if (submission.idempotency_key && submission.idempotency_key !== idem && !resubmission) {
      fail(409, "A different idempotency_key was already used for this submission");
    }
  }
  if (!resubmission) {
    if (batch.status === "confirmed") fail(409, "Import batch has already been confirmed");
    if (["pending_approval", "approved", "partially_approved", "published", "partially_published"].includes(submission.status)) fail(409, "Import batch has already been confirmed");
  }
  const allRows = await rowsFor(submission.id);
  const legacyRows = await legacyRowsForBatch(batch.id);
  assertCompleteImport(batch, allRows, legacyRows);
  const legacyBySource = new Map<string, any>();
  legacyRows.forEach((l) => legacyBySource.set(l.id, l));
  const selectedIds: string[] | null = Array.isArray(body?.selected_row_ids) ? body.selected_row_ids : null;
  const chosen = allRows.filter((r) => {
    if (["skipped", "rejected", "correction_requested"].includes(r.approval_status)) return false;
    if (legacyBySource.get(r.source_row_id)?.row_status === "rejected") return false;
    if (selectedIds !== null) return selectedIds.includes(r.id) || selectedIds.includes(r.source_row_id);
    if (resubmission) return r.approval_status === "draft" && legacyBySource.get(r.source_row_id)?.row_status === "ready";
    if (["pending_approval", "approved", "published"].includes(r.approval_status)) return false;
    return legacyBySource.get(r.source_row_id)?.row_status === "ready";
  });
  if (!chosen.length) fail(400, resubmission ? "No corrected rows ready for resubmission." : "No valid rows selected for confirmation.");
  const bad = chosen.filter((r) => safeJson<any[]>(r.validation_errors_json, []).length > 0 || !r.product_name);
  if (bad.length) fail(400, `Row(s) ${bad.map((r) => r.row_number).join(", ")} have validation errors. Fix or reject them before confirming.`);
  if (resubmission && !chosen.some((r) => r.is_corrected)) fail(400, "Edit at least one rejected/correction row before resubmitting.");

  const listingIds: string[] = [];
  for (const w of chosen) {
    const vals = validateAndNormalizeImportRow(rowValues(w)).normalized;
    const lr = legacyBySource.get(w.source_row_id);
    let listingId: string | null = w.listing_id || null;
    const isUpdateExisting = ["update_existing", "merge_existing"].includes(w.duplicate_action || "") && w.duplicate_target_type === "vendor_listing" && w.duplicate_target_id;
    if (isUpdateExisting && w.duplicate_target_id) {
      const target = await sqlOne<any>(`select * from vendor_product_listings where id = $1`, [w.duplicate_target_id]);
      if (!target || target.vendor_id !== vendor.id) fail(400, `Row ${w.row_number}: duplicate update target is unavailable`);
      listingId = target.id;
      // Update-existing target is only mutated on admin approval + publication.
    } else if (listingId) {
      const existing = await sqlOne<any>(`select * from vendor_product_listings where id = $1`, [listingId]);
      if (existing && existing.vendor_id === vendor.id && existing.listing_status === "pending_review") {
        await sql(
          `update vendor_product_listings set material_id = $1, product_name = $2, brand = $3, specification = $4, unit = $5,
             unit_price_paise = $6, gst_rate_bps = $7, gst_included = $8, availability_status = $9, min_order_qty = $10,
             delivery_locations = $11, listing_status = 'pending_review', is_active = true, updated_at = now() where id = $12`,
          [
            w.matched_material_id || null, vals.product_name, vals.brand, vals.specification, vals.unit || "Unit",
            vals.unit_price_paise, vals.gst_rate_bps, Boolean(vals.gst_included), vals.availability_status || "in_stock",
            vals.min_order_qty, vals.delivery_locations, listingId,
          ]
        );
      } else if (!existing || existing.vendor_id !== vendor.id) {
        listingId = newId("vpl");
        await sql(
          `insert into vendor_product_listings (
             id, vendor_id, material_id, product_name, brand, specification, unit, unit_price_paise, gst_rate_bps,
             gst_included, availability_status, min_order_qty, delivery_locations, listing_status, is_active, import_batch_id, created_at, updated_at
           ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending_review', true, $14, now(), now())`,
          [
            listingId, vendor.id, w.matched_material_id || null, vals.product_name, vals.brand, vals.specification,
            vals.unit || "Unit", vals.unit_price_paise, vals.gst_rate_bps, Boolean(vals.gst_included),
            vals.availability_status || "in_stock", vals.min_order_qty, vals.delivery_locations, batch.id,
          ]
        );
      }
    } else {
      listingId = newId("vpl");
      await sql(
        `insert into vendor_product_listings (
           id, vendor_id, material_id, product_name, brand, specification, unit, unit_price_paise, gst_rate_bps,
           gst_included, availability_status, min_order_qty, delivery_locations, listing_status, is_active, import_batch_id, created_at, updated_at
         ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending_review', true, $14, now(), now())`,
        [
          listingId, vendor.id, w.matched_material_id || null, vals.product_name, vals.brand, vals.specification,
          vals.unit || "Unit", vals.unit_price_paise, vals.gst_rate_bps, Boolean(vals.gst_included),
          vals.availability_status || "in_stock", vals.min_order_qty, vals.delivery_locations, batch.id,
        ]
      );
    }
    listingIds.push(listingId);
    await sql(
      `update catalogue_submission_rows set approval_status = 'pending_approval', approval_reason = null, listing_id = $1, updated_at = now() where id = $2`,
      [listingId, w.id]
    );
    if (lr) await sql(`update vendor_import_rows set row_status = 'published', updated_at = now() where id = $1`, [lr.id]);
  }
  const nowStatus = "pending_approval";
  await sql(
    `update catalogue_submissions set status = $1, idempotency_key = coalesce($2, idempotency_key),
       submitted_at = coalesce(submitted_at, now()), resubmission_count = resubmission_count + $3,
       rejection_reason = null, correction_notes = null, decision_reason = null, updated_at = now()
     where id = $4`,
    [nowStatus, idem, resubmission ? 1 : 0, submission.id]
  );
  await sql(
    `update vendor_import_batches set status = 'confirmed', confirmed_rows = confirmed_rows + $1, confirmed_at = coalesce(confirmed_at, now()), updated_at = now() where id = $2`,
    [chosen.length, batch.id]
  );
  await revalidateSubmission(submission.id);
  const fresh = await getSubmissionById(submission.id);
  await addHistory(fresh, resubmission ? "resubmitted" : "submitted", { user, details: { confirmed_rows: chosen.length, listing_ids: listingIds, idempotency_key: idem } });
  await audit("VENDOR_CATALOG_IMPORT_CONFIRMED", "vendor_import_batch", batch.id, { orgId: user.org_id, userId: user.id, details: { confirmed_rows: chosen.length } });
  return json(await confirmResponse(fresh, await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batch.id]), { confirmed_rows: chosen.length, created_listing_ids: listingIds }));
  });
}

export async function wfListVendorSubmissions(user: SessionUser) {
  requireVendorAccount(user);
  const vendor = await resolveVendor(user);
  const subs = await sql<any>(`select * from catalogue_submissions where vendor_id = $1 order by created_at desc`, [vendor.id]);
  return json(subs.map((s) => ({
    id: s.id, batch_id: s.batch_id, vendor_id: s.vendor_id, status: s.status,
    source_document_label: s.source_document_label || null, rejection_reason: s.rejection_reason || null,
    correction_notes: s.correction_notes || null, submitted_at: iso(s.submitted_at), published_at: iso(s.published_at),
    resubmission_count: num(s.resubmission_count), created_at: iso(s.created_at),
  })));
}

export async function wfVendorSubmissionDetail(user: SessionUser, submissionId: string) {
  requireVendorAccount(user);
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  const vendor = await resolveVendor(user);
  if (submission.vendor_id !== vendor.id && !isAdmin(user)) fail(403, "Not authorized");
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  return json(await workflowDetail(batch, { includeHistory: true }));
}

async function adminDetail(submission: any) {
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  if (!batch) fail(404, "Associated import batch not found");
  return workflowDetail(batch, { admin: true, includeHistory: true });
}

export async function wfAdminListSubmissions(user: SessionUser, req: NextRequest) {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const url = new URL(req.url);
  const status = (url.searchParams.get("status") || "").trim();
  const vendorId = (url.searchParams.get("vendor_id") || "").trim();
  const params: any[] = [];
  const where: string[] = [];
  if (status) {
    params.push(status);
    where.push(`s.status = $${params.length}`);
  }
  if (vendorId) {
    params.push(vendorId);
    where.push(`s.vendor_id = $${params.length}`);
  }
  const rows = await sql<any>(
    `select s.*, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified,
            b.filename, b.file_type, b.total_rows
     from catalogue_submissions s
     join vendors v on v.id = s.vendor_id
     left join vendor_import_batches b on b.id = s.batch_id
     ${where.length ? `where ${where.join(" and ")}` : ""}
     order by coalesce(s.submitted_at, s.created_at) desc limit 200`,
    params
  );
  return json({
    total: rows.length,
    submissions: rows.map((s) => ({
      id: s.id, batch_id: s.batch_id, vendor_id: s.vendor_id, vendor_name: s.vendor_name || null,
      vendor_town: s.vendor_town || null, vendor_is_verified: Boolean(s.vendor_is_verified),
      filename: s.filename || s.source_document_label || null, file_type: s.file_type || null,
      status: s.status, total_rows: num(s.total_rows ?? s.parsed_rows), parsed_rows: num(s.parsed_rows),
      invalid_rows: num(s.invalid_rows), duplicate_rows: num(s.duplicate_rows),
      pending_rows: num(s.submitted_rows), approved_rows: num(s.approved_rows),
      published_rows: num(s.published_rows), rejection_reason: s.rejection_reason || null,
      correction_notes: s.correction_notes || null, submitted_at: iso(s.submitted_at),
      reviewed_by: s.reviewed_by || null, reviewed_at: iso(s.reviewed_at), published_at: iso(s.published_at),
      resubmission_count: num(s.resubmission_count),
    })),
  });
}

export async function wfAdminSubmissionDetail(user: SessionUser, submissionId: string) {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  return json(await adminDetail(submission));
}

export async function wfAdminSubmissionHistory(user: SessionUser, submissionId: string) {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  return json({ submission_id: submission.id, history: await historyFor(submission.id) });
}

function computedReviewStatus(rows: any[], previous: string): string {
  const statuses = new Set(rows.map((r) => r.approval_status));
  if (statuses.size === 0) return previous;
  if ([...statuses].every((s) => s === "published")) return "published";
  if (statuses.has("published")) return "partially_published";
  if (statuses.size === 1 && statuses.has("draft")) return "draft";
  if (statuses.has("pending_approval")) {
    if (statuses.has("rejected") || statuses.has("correction_requested")) return "correction_requested";
    return "pending_approval";
  }
  if ([...statuses].every((s) => s === "approved")) return "approved";
  if (statuses.has("approved")) return "partially_approved";
  if (statuses.has("correction_requested")) return "correction_requested";
  if (statuses.has("rejected")) return "rejected";
  return previous;
}

export async function wfAdminReviewSubmission(user: SessionUser, submissionId: string, body: any) {
  return withSqlTransaction(async () => {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const lock = await sqlOne<any>(
    `select b.id from vendor_import_batches b join catalogue_submissions s on s.batch_id = b.id where s.id = $1 for update of b`,
    [submissionId]
  );
  if (!lock) fail(404, "Catalogue submission not found");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  if (!batch) fail(404, "Submission context not found");
  if (["published", "partially_published"].includes(submission.status)) fail(409, "Published submission cannot be reviewed again");
  if (submission.status === "draft") fail(409, "Submission must be confirmed by the vendor before review");
  const decisionRaw = String(body.decision || "").trim().toLowerCase();
  let decision = "";
  if (["approve", "approved"].includes(decisionRaw)) decision = "approved";
  else if (["reject", "rejected"].includes(decisionRaw)) decision = "rejected";
  else if (["request_correction", "request-correction", "correction_requested", "corrections"].includes(decisionRaw)) decision = "request_correction";
  else fail(400, "Decision must be approved, rejected or request_correction");
  const reason = String(body.reason || body.notes || "").trim();
  if (["rejected", "request_correction"].includes(decision) && !reason) {
    fail(400, "A rejection or correction reason is required");
  }
  const rows = await rowsFor(submission.id);
  const wanted = Array.isArray(body.row_ids) && body.row_ids.length ? new Set<string>(body.row_ids) : null;
  let targets = rows.filter((r) => {
    if (wanted && !wanted.has(r.id) && !wanted.has(r.source_row_id)) return false;
    if (decision === "approved") return r.approval_status === "pending_approval";
    return ["pending_approval", "approved"].includes(r.approval_status);
  });
  if (!targets.length) fail(400, "No rows are available for the selected review decision");
  if (decision === "request_correction" || decision === "rejected") {
    if (submission.status === "approved" && !wanted) {
      // explicit re-review of approved rows is allowed; they will require re-approval
    }
  }
  for (const r of targets) {
    if (decision === "approved") {
      await sql(
        `update catalogue_submission_rows set approval_status = 'approved', approval_reason = $1, reviewed_by = $2, reviewed_at = now(), updated_at = now() where id = $3`,
        [reason || null, user.id, r.id]
      );
      if (r.listing_id) {
        // Listing stays pending_review until admin publishes it.
        await sql(`update vendor_product_listings set listing_status = 'pending_review', review_notes = $1, updated_at = now() where id = $2 and listing_status <> 'approved'`, [reason || null, r.listing_id]);
      }
    } else {
      const rowStatus = decision === "rejected" ? "rejected" : "correction_requested";
      await sql(
        `update catalogue_submission_rows set approval_status = $1, approval_reason = $2, reviewed_by = $3, reviewed_at = now(), updated_at = now() where id = $4`,
        [rowStatus, reason, user.id, r.id]
      );
      if (r.listing_id) {
        await sql(
          `update vendor_product_listings set listing_status = 'rejected', reviewed_by = $1, reviewed_at = now(), review_notes = $2, updated_at = now() where id = $3 and listing_status <> 'approved'`,
          [user.id, reason, r.listing_id]
        );
      }
      const lr = (await legacyRowsForBatch(batch.id)).find((l) => l.id === r.source_row_id);
      if (lr) await sql(`update vendor_import_rows set row_status = 'error', validation_errors = $1, updated_at = now() where id = $2`, [JSON.stringify([reason]), lr.id]);
    }
  }
  const freshRows = await rowsFor(submission.id);
  let computed = computedReviewStatus(freshRows, submission.status);
  if ((decision === "rejected" || decision === "request_correction") && computed !== "partially_approved") {
    computed = decision === "rejected" && freshRows.every((r) => r.approval_status === "rejected") ? "rejected" : "correction_requested";
  }
  if (["correction_requested", "rejected", "partially_approved"].includes(computed) || decision !== "approved") {
    await sql(`update vendor_import_batches set status = 'correction_requested', updated_at = now() where id = $1`, [batch.id]);
  }
  await sql(
    `update catalogue_submissions set status = $1::text, reviewed_by = $2, reviewed_at = now(),
       decision_reason = $3,
       rejection_reason = case when $4::text = 'rejected' then $3 when $1::text not in ('rejected','correction_requested') then null else rejection_reason end,
       correction_notes = case when $4::text = 'request_correction' then $3 when $1::text not in ('rejected','correction_requested') then null else correction_notes end,
       updated_at = now() where id = $5`,
    [computed, user.id, reason || null, decision, submission.id]
  );
  const fresh = await getSubmissionById(submission.id);
  await addHistory(fresh, decision === "approved" ? "approved" : decision === "rejected" ? "rejected" : "correction_requested", {
    user, reason: reason || undefined,
    details: { row_numbers: targets.map((r) => num(r.row_number)), status: computed },
  });
  await audit("CATALOGUE_SUBMISSION_REVIEWED", "catalogue_submission", submission.id, {
    orgId: user.org_id, userId: user.id, details: { decision, reason: reason || null, status: computed },
  });
  return json(await adminDetail(fresh));
  });
}

export async function wfAdminMapRow(user: SessionUser, submissionId: string, rowId: string, body: any) {
  return withSqlTransaction(async () => {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const lock = await sqlOne<any>(
    `select b.id from vendor_import_batches b join catalogue_submissions s on s.batch_id = b.id where s.id = $1 for update of b`,
    [submissionId]
  );
  if (!lock) fail(404, "Catalogue submission not found");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  if (["published", "partially_published"].includes(submission.status)) fail(409, "Submission is already published");
  const rows = await rowsFor(submission.id);
  const row = rows.find((r) => r.id === rowId || r.source_row_id === rowId);
  if (!row) fail(404, "Submission row not found");
  const details = safeJson<Record<string, any>>(row.match_details_json, {});
  const updates: Record<string, any> = {};
  let touchedMapping = false;
  let manualFlag = Boolean(details.manual_mapping);
  if (body.category_id) {
    const cat = await sqlOne<any>(`select id, name from material_categories where id = $1`, [body.category_id]);
    if (!cat) fail(400, "category_id not found");
    await sql(`update catalogue_submission_rows set matched_category_id = $1 where id = $2`, [cat.id, row.id]);
    details.category = { provided: cat.name, matched: true, id: cat.id, name: cat.name, mapped_by_admin: true };
    updates.category_name = cat.name;
  }
  if (body.subcategory_id) {
    const sub = await sqlOne<any>(`select id, name, category_id from material_subcategories where id = $1`, [body.subcategory_id]);
    if (!sub) fail(400, "subcategory_id not found");
    if (body.category_id && sub.category_id !== body.category_id) fail(400, "subcategory does not belong to category_id");
    const cat = await sqlOne<any>(`select id, name from material_categories where id = $1`, [sub.category_id]);
    await sql(`update catalogue_submission_rows set matched_subcategory_id = $1, matched_category_id = $2 where id = $3`, [sub.id, sub.category_id, row.id]);
    details.subcategory = { provided: sub.name, matched: true, id: sub.id, name: sub.name, mapped_by_admin: true };
    if (cat) details.category = { provided: cat.name, matched: true, id: cat.id, name: cat.name, mapped_by_admin: true };
    updates.subcategory_name = sub.name;
    if (cat) updates.category_name = cat.name;
  }
  if (body.material_id) {
    const mat = await sqlOne<any>(`select id, name, category_id, subcategory_id, material_code from materials where id = $1 or material_code = $1`, [body.material_id]);
    if (!mat) fail(400, "material_id not found");
    if (body.category_id && mat.category_id !== body.category_id) fail(400, "material does not belong to category_id");
    const cat = await sqlOne<any>(`select id, name from material_categories where id = $1`, [mat.category_id]);
    const sub = mat.subcategory_id ? await sqlOne<any>(`select id, name from material_subcategories where id = $1`, [mat.subcategory_id]) : null;
    details.material = { provided: body.material_id, matched: true, id: mat.id, name: mat.name, material_code: mat.material_code, confidence: "admin_mapped" };
    details.category = { provided: cat?.name || null, matched: true, id: mat.category_id, name: cat?.name || null, mapped_by_admin: true };
    details.subcategory = { provided: sub?.name || null, matched: true, id: mat.subcategory_id, name: sub?.name || null, mapped_by_admin: true };
    if (cat) updates.category_name = cat.name;
    if (sub) updates.subcategory_name = sub.name;
    touchedMapping = true;
  }
  if (body.brand_id || body.manufacturer_id) {
    let brand: any = null;
    let mfr: any = null;
    if (body.brand_id) {
      brand = await sqlOne<any>(`select id, name, manufacturer_id from catalogue_brands where id = $1`, [body.brand_id]);
      if (!brand) fail(400, "brand_id not found");
    }
    if (body.manufacturer_id) {
      mfr = await sqlOne<any>(`select id, name from catalogue_manufacturers where id = $1`, [body.manufacturer_id]);
      if (!mfr) fail(400, "manufacturer_id not found");
    }
    details.brand = {
      ...(details.brand || {}),
      matched: true,
      mapped_by_admin: true,
      brand_id: brand?.id || null,
      brand_name: brand?.name || null,
      manufacturer_id: mfr?.id || brand?.manufacturer_id || null,
      manufacturer_name: mfr?.name || null,
    };
    details.brand_override = {
      brand_id: brand?.id || null,
      brand_name: brand?.name || null,
      manufacturer_id: mfr?.id || brand?.manufacturer_id || null,
      manufacturer_name: mfr?.name || null,
    };
  }
  if (body.product_id) {
    const product = await sqlOne<any>(`select * from catalogue_products where id = $1`, [body.product_id]);
    if (!product) fail(400, "product_id not found");
    if (row.matched_material_id && body.material_id && product.material_id !== body.material_id) fail(400, "product does not belong to the mapped material");
    details.product = { matched: true, id: product.id, name: product.name, model_name: product.model_name, mapped_by_admin: true };
    if (product.brand_id) {
      details.brand_override = { ...(details.brand_override || {}), brand_id: product.brand_id, manufacturer_id: product.manufacturer_id || null };
    }
    touchedMapping = true;
  }
  if (body.variant_id) {
    const variant = await sqlOne<any>(`select id, product_id, variant_name from catalogue_product_variants where id = $1`, [body.variant_id]);
    if (!variant) fail(400, "variant_id not found");
    details.variant = { matched: true, id: variant.id, variant_name: variant.variant_name, mapped_by_admin: true };
    touchedMapping = true;
  }
  if (body.duplicate_action !== undefined && body.duplicate_action !== null) {
    const action = String(body.duplicate_action).trim().toLowerCase();
    if (!["pending", "skip", "create_new", "update_existing", "merge_existing", "link_existing", "resolve_existing"].includes(action)) fail(400, "Unsupported duplicate_action");
    if (["update_existing", "merge_existing", "link_existing", "resolve_existing"].includes(action)) {
      if (!body.duplicate_target_type || !body.duplicate_target_id) fail(400, "duplicate_target_type and duplicate_target_id are required");
    }
    const approval = action === "skip" ? "skipped" : row.approval_status === "skipped" ? "draft" : row.approval_status;
    await sql(
      `update catalogue_submission_rows set duplicate_action = $1, duplicate_target_type = $2, duplicate_target_id = $3,
         approval_status = $4, updated_at = now() where id = $5`,
      [action, body.duplicate_target_type || null, body.duplicate_target_id || null, approval, row.id]
    );
  }
  if (touchedMapping) manualFlag = true;
  details.manual_mapping = manualFlag;
  await sql(`update catalogue_submission_rows set match_details_json = $1, updated_at = now() where id = $2`, [JSON.stringify(details), row.id]);
  if (Object.keys(updates).length) {
    const extracted = safeJson<Record<string, any>>(row.extracted_json, {});
    const corrected = safeJson<Record<string, any> | null>(row.corrected_json, null);
    const merged = { ...(row.is_corrected && corrected ? corrected : extracted), ...updates };
    const { normalized } = validateAndNormalizeImportRow(merged);
    await sql(
      `update catalogue_submission_rows set corrected_json = $1, is_corrected = true, category_name = $2,
         subcategory_name = $3, product_name = $4, unit = $5, unit_price_paise = $6, updated_at = now() where id = $7`,
      [JSON.stringify(merged), normalized.category_name || null, normalized.subcategory_name || null, normalized.product_name || null, normalized.unit || "Unit", normalized.unit_price_paise, row.id]
    );
  }
  await revalidateSubmission(submission.id);
  const fresh = await getSubmissionById(submission.id);
  await addHistory(fresh, "row_mapped", { user, rowId: row.id, details: { row_number: num(row.row_number), mapped: body } });
  const freshRows = await rowsFor(submission.id);
  const legacy = (await legacyRowsForBatch(fresh.batch_id)).find((l) => l.id === row.source_row_id);
  return json(serializeRow(freshRows.find((r) => r.id === row.id)!, legacy));
  });
}

export async function wfAdminReviewProposal(user: SessionUser, submissionId: string, proposalId: string, body: any) {
  return withSqlTransaction(async () => {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const lock = await sqlOne<any>(
    `select b.id from vendor_import_batches b join catalogue_submissions s on s.batch_id = b.id where s.id = $1 for update of b`,
    [submissionId]
  );
  if (!lock) fail(404, "Catalogue submission not found");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  const proposal = await sqlOne<any>(`select * from catalogue_category_proposals where id = $1 and submission_id = $2`, [proposalId, submission.id]);
  if (!proposal) fail(404, "Category proposal not found");
  const decision = String(body.decision || "").trim().toLowerCase();
  if (!["approve", "approved", "map_existing", "reject", "rejected"].includes(decision)) fail(400, "Decision must be approve, map_existing or reject");
  const notes = String(body.notes || body.reason || "").trim();
  if (["reject", "rejected"].includes(decision) && !notes) fail(400, "A rejection reason is required");
  let mappedCatId: string | null = null;
  let mappedSubId: string | null = null;
  let status = "pending";
  if (decision === "reject" || decision === "rejected") {
    status = "rejected";
  } else if (decision === "map_existing") {
    if (!body.category_id) fail(400, "category_id is required");
    const cat = await sqlOne<any>(`select id, name from material_categories where id = $1`, [body.category_id]);
    if (!cat) fail(400, "category_id not found");
    let sub: any = null;
    if (body.subcategory_id) {
      sub = await sqlOne<any>(`select id, name, category_id from material_subcategories where id = $1`, [body.subcategory_id]);
      if (!sub) fail(400, "subcategory_id not found");
      if (sub.category_id !== cat.id) fail(400, "subcategory does not belong to category_id");
    }
    mappedCatId = cat.id;
    mappedSubId = sub?.id || null;
    status = "mapped_existing";
  } else {
    const allCats = await sql<any>(`select id, name from material_categories`);
    const parentNorm = norm(proposal.proposed_parent_name);
    const parentCat = parentNorm ? allCats.find((c) => norm(c.name) === parentNorm) : null;
    if (parentCat) {
      // proposed_parent_name is an existing category -> proposed_name is a new subcategory
      mappedCatId = parentCat.id;
      const existingSubs = await sql<any>(`select id, name from material_subcategories where category_id = $1`, [parentCat.id]);
      const foundSub = existingSubs.find((s) => norm(s.name) === norm(proposal.proposed_name));
      if (foundSub) mappedSubId = foundSub.id;
      else {
        mappedSubId = newId("sub");
        await sql(
          `insert into material_subcategories (id, category_id, name, slug, created_at, updated_at) values ($1, $2, $3, $4, now(), now())`,
          [mappedSubId, parentCat.id, proposal.proposed_name.slice(0, 255), slugify(proposal.proposed_name)]
        );
      }
    } else {
      let cat = allCats.find((c) => norm(c.name) === norm(proposal.proposed_name)) || null;
      if (!cat) {
        mappedCatId = newId("cat");
        await sql(
          `insert into material_categories (id, name, slug, created_at, updated_at) values ($1, $2, $3, now(), now())`,
          [mappedCatId, proposal.proposed_name.slice(0, 255), slugify(proposal.proposed_name)]
        );
      } else {
        mappedCatId = cat.id;
      }
      if (proposal.proposed_parent_name) {
        const existingSubs = await sql<any>(`select id, name from material_subcategories where category_id = $1`, [mappedCatId]);
        const foundSub = existingSubs.find((s) => norm(s.name) === norm(proposal.proposed_parent_name));
        if (foundSub) mappedSubId = foundSub.id;
        else {
          mappedSubId = newId("sub");
          await sql(
            `insert into material_subcategories (id, category_id, name, slug, created_at, updated_at) values ($1, $2, $3, $4, now(), now())`,
            [mappedSubId, mappedCatId, proposal.proposed_parent_name.slice(0, 255), slugify(proposal.proposed_parent_name)]
          );
        }
      }
    }
    status = "approved";
  }
  await sql(
    `update catalogue_category_proposals set status = $1, mapped_category_id = $2, mapped_subcategory_id = $3,
       reviewed_by = $4, reviewed_at = now(), review_notes = $5, updated_at = now() where id = $6`,
    [status, mappedCatId, mappedSubId, user.id, notes || null, proposal.id]
  );
  if (status !== "rejected") {
    const cat = mappedCatId ? await sqlOne<any>(`select name from material_categories where id = $1`, [mappedCatId]) : null;
    const sub = mappedSubId ? await sqlOne<any>(`select name from material_subcategories where id = $1`, [mappedSubId]) : null;
    const affected = await rowsFor(submission.id);
    for (const r of affected) {
      if (r.category_proposal_id !== proposal.id) continue;
      const extracted = safeJson<Record<string, any>>(r.extracted_json, {});
      const corrected = safeJson<Record<string, any> | null>(r.corrected_json, null);
      const merged = { ...(r.is_corrected && corrected ? corrected : extracted) };
      if (cat?.name) merged.category_name = cat.name;
      if (sub?.name) merged.subcategory_name = sub.name;
      const { normalized } = validateAndNormalizeImportRow(merged);
      await sql(
        `update catalogue_submission_rows set corrected_json = $1, is_corrected = true, category_name = $2, subcategory_name = $3,
           matched_category_id = $4, matched_subcategory_id = $5, updated_at = now() where id = $6`,
        [JSON.stringify(merged), normalized.category_name || null, normalized.subcategory_name || null, mappedCatId, mappedSubId, r.id]
      );
    }
  }
  await revalidateSubmission(submission.id);
  const freshProposal = await sqlOne<any>(`select * from catalogue_category_proposals where id = $1`, [proposal.id]);
  const fresh = await getSubmissionById(submission.id);
  await addHistory(fresh, "category_proposal_reviewed", { user, reason: notes || undefined, details: { proposal_id: proposal.id, decision, status, proposed_name: proposal.proposed_name } });
  return json({ status, proposal: serializeProposal(freshProposal) });
  });
}

async function upsertSpec(productId: string, key: string, value: string, unit?: string | null) {
  const k = String(key || "").trim().slice(0, 100);
  const v = String(value ?? "").trim().slice(0, 255);
  if (!k || !v) return;
  const existing = await sqlOne<any>(
    `select id from catalogue_product_specs where product_id = $1 and spec_key = $2 and spec_value = $3 limit 1`,
    [productId, k, v]
  );
  if (existing) {
    await sql(`update catalogue_product_specs set verification_status = 'verified', updated_at = now() where id = $1`, [existing.id]);
    return;
  }
  await sql(
    `insert into catalogue_product_specs (id, product_id, spec_key, spec_value, unit, value_type, verification_status, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'string', 'verified', now(), now())`,
    [newId("psp"), productId, k, v, unit || null]
  );
}

async function publishSpecs(row: any, productId: string, vals: any) {
  const specs = safeJson<any>(row.specifications_json, null);
  if (specs && typeof specs === "object" && !Array.isArray(specs)) {
    for (const [k, v] of Object.entries(specs).slice(0, 100)) {
      await upsertSpec(productId, k, typeof v === "object" ? JSON.stringify(v) : String(v));
    }
  } else if (Array.isArray(specs)) {
    for (const item of specs.slice(0, 100)) {
      if (item && typeof item === "object") {
        const key = item.name || item.key || item.spec_key;
        const value = item.value ?? item.spec_value;
        if (key && value !== undefined && value !== null) await upsertSpec(productId, String(key), String(value), item.unit);
      } else {
        await upsertSpec(productId, "specification", String(item));
      }
    }
  }
  if (vals.specification) {
    const text = String(vals.specification);
    if (text.includes(":") && text.length < 180) {
      const [k, ...rest] = text.split(":");
      if (k.trim() && rest.join(":").trim()) await upsertSpec(productId, k.trim(), rest.join(":").trim(), vals.unit);
      else await upsertSpec(productId, "specification", text, vals.unit);
    } else {
      await upsertSpec(productId, "specification", text, vals.unit);
    }
  }
}

async function addPublication(submission: any, row: any, action: string, entityType: string, entityId: string, listingId: string | null, userId: string, details: any = {}) {
  const existing = await sqlOne<any>(
    `select id from catalogue_publication_records where row_id = $1 and entity_type = $2 and entity_id = $3 limit 1`,
    [row.id, entityType, entityId]
  );
  if (existing) {
    await sql(`update catalogue_publication_records set action = $1, details_json = $2, updated_at = now() where id = $3`, [action, JSON.stringify(details), existing.id]);
  } else {
    await sql(
      `insert into catalogue_publication_records (
         id, submission_id, row_id, batch_id, vendor_id, action, entity_type, entity_id, listing_id, details_json, published_by, published_at, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now(), now(), now())`,
      [newId("cpb"), submission.id, row.id, submission.batch_id, row.vendor_id, action, entityType, entityId, listingId, JSON.stringify(details), userId]
    );
  }
}

async function publishRow(submission: any, row: any, vendor: any, user: SessionUser, updateExistingTarget?: any) {
  const vals = validateAndNormalizeImportRow(rowValues(row)).normalized;
  const material = row.matched_material_id ? await sqlOne<any>(`select * from materials where id = $1`, [row.matched_material_id]) : null;
  if (!material) fail(422, `Row ${row.row_number} is not mapped to an existing catalogue material.`);
  const brand = row.matched_brand_id ? await sqlOne<any>(`select * from catalogue_brands where id = $1`, [row.matched_brand_id]) : null;
  const manufacturerId = row.matched_manufacturer_id || brand?.manufacturer_id || null;
  const manufacturer = manufacturerId ? await sqlOne<any>(`select * from catalogue_manufacturers where id = $1`, [manufacturerId]) : null;
  const details = safeJson<Record<string, any>>(row.match_details_json, {});

  // 1. Vendor listing (create or update preserving ID)
  let listing: any = null;
  let listingAction = "created";
  const targetListingId = updateExistingTarget?.id || row.listing_id || null;
  if (targetListingId) {
    const existing = await sqlOne<any>(`select * from vendor_product_listings where id = $1`, [targetListingId]);
    if (existing) {
      if (existing.vendor_id !== vendor.id) fail(400, `Row ${row.row_number}: listing belongs to another vendor`);
      listing = await sqlOne<any>(
        `update vendor_product_listings set
           material_id = $1, product_name = $2, brand = $3, specification = $4, unit = $5,
           unit_price_paise = $6, gst_rate_bps = $7, gst_included = $8, availability_status = $9,
           min_order_qty = $10, delivery_locations = $11, listing_status = 'approved', is_active = true,
           reviewed_by = $12, reviewed_at = now(), review_notes = $13, updated_at = now()
         where id = $14 returning *`,
        [
          material.id, vals.product_name, brand?.name || vals.brand || null, vals.specification, vals.unit || "Unit",
          vals.unit_price_paise, vals.gst_rate_bps, Boolean(vals.gst_included), vals.availability_status || "in_stock",
          vals.min_order_qty, vals.delivery_locations, user.id, row.approval_reason || "Approved via catalogue submission", existing.id,
        ]
      );
      listingAction = "updated";
    }
  }
  if (!listing) {
    const lid = newId("vpl");
    listing = await sqlOne<any>(
      `insert into vendor_product_listings (
         id, vendor_id, material_id, product_name, brand, specification, unit, unit_price_paise, gst_rate_bps,
         gst_included, availability_status, min_order_qty, delivery_locations, listing_status, is_active,
         reviewed_by, reviewed_at, review_notes, import_batch_id, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'approved', true, $14, now(), $15, $16, now(), now()) returning *`,
      [
        lid, vendor.id, material.id, vals.product_name, brand?.name || vals.brand || null, vals.specification,
        vals.unit || "Unit", vals.unit_price_paise, vals.gst_rate_bps, Boolean(vals.gst_included),
        vals.availability_status || "in_stock", vals.min_order_qty, vals.delivery_locations, user.id,
        row.approval_reason || "Approved via catalogue submission", submission.batch_id,
      ]
    );
  }
  await addPublication(submission, row, listingAction === "updated" ? "updated" : "created", "vendor_listing", listing.id, listing.id, user.id, { material_id: material.id });

  // 2. Vendor-material verified mapping
  await sql(
    `insert into vendor_materials (id, vendor_id, material_id, mapping_status, mapping_source, vendor_unit, is_active, notes, created_at, updated_at)
     values ($1, $2, $3, 'verified', 'admin_approved', $4, true, $5, now(), now())
     on conflict (vendor_id, material_id) do update
     set mapping_status = 'verified', mapping_source = 'admin_approved', is_active = true, updated_at = now()`,
    [newId("vmm"), vendor.id, material.id, vals.unit || "Unit", `Approved via catalogue submission ${submission.id}`]
  );

  // 3. Catalogue product (reuse existing when matched or unique index match)
  const normalizedName = norm(vals.product_name);
  let product: any = row.matched_product_id ? await sqlOne<any>(`select * from catalogue_products where id = $1`, [row.matched_product_id]) : null;
  if (!product) {
    product = await sqlOne<any>(
      `select * from catalogue_products where material_id = $1 and coalesce(brand_id,'') = $2 and normalized_name = $3 limit 1`,
      [material.id, brand?.id || "", normalizedName]
    );
  }
  let productAction = "created";
  if (product) {
    product = await sqlOne<any>(
      `update catalogue_products set brand_id = $1, manufacturer_id = $2, name = $3, normalized_name = $4,
         model_name = coalesce($5, model_name), product_type = coalesce($6, product_type), description = coalesce($7, description),
         verification_status = 'verified', is_orderable = true, is_active = true, updated_at = now()
       where id = $8 returning *`,
      [brand?.id || product.brand_id || null, manufacturer?.id || product.manufacturer_id || null, vals.product_name, normalizedName, vals.model_name || null, vals.material_type || null, vals.description || null, product.id]
    );
    productAction = "updated";
  } else {
    product = await sqlOne<any>(
      `insert into catalogue_products (
         id, material_id, brand_id, manufacturer_id, name, normalized_name, model_name, product_type, description,
         verification_status, is_orderable, is_active, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'verified', true, true, now(), now()) returning *`,
      [newId("prd"), material.id, brand?.id || null, manufacturer?.id || null, vals.product_name, normalizedName, vals.model_name || null, vals.material_type || null, vals.description || null]
    );
  }
  await addPublication(submission, row, productAction, "catalogue_product", product.id, listing.id, user.id, { material_id: material.id });

  // specs + material-product link
  await publishSpecs(row, product.id, vals);
  const link = await sqlOne<any>(
    `select id from catalogue_material_product_links where material_id = $1 and product_id = $2 and relation_type = 'primary' limit 1`,
    [material.id, product.id]
  );
  if (link) {
    await sql(`update catalogue_material_product_links set verification_status = 'verified', updated_at = now() where id = $1`, [link.id]);
  } else {
    await sql(
      `insert into catalogue_material_product_links (id, material_id, product_id, relation_type, verification_status, created_at, updated_at)
       values ($1, $2, $3, 'primary', 'verified', now(), now())`,
      [newId("mpl"), material.id, product.id]
    );
  }

  // 4. Variant (reuse matched or existing normalized name)
  const variantName = vals.model_name || vals.product_name;
  const vnorm = norm(variantName);
  let variant: any = row.matched_variant_id ? await sqlOne<any>(`select * from catalogue_product_variants where id = $1`, [row.matched_variant_id]) : null;
  let variantAction = "created";
  if (variant && variant.product_id !== product.id) {
    // A variant cannot belong to two products; create under the matched product instead
    variant = null;
  }
  if (!variant) {
    variant = await sqlOne<any>(
      `select * from catalogue_product_variants where product_id = $1 and normalized_variant_name = $2 limit 1`,
      [product.id, vnorm]
    );
  }
  if (variant) {
    variant = await sqlOne<any>(
      `update catalogue_product_variants set variant_name = $1, normalized_variant_name = $2, unit = $3,
         verification_status = 'verified', is_active = true, updated_at = now() where id = $4 returning *`,
      [variantName, vnorm, vals.unit || "Unit", variant.id]
    );
    variantAction = "updated";
  } else {
    variant = await sqlOne<any>(
      `insert into catalogue_product_variants (id, product_id, variant_name, normalized_variant_name, unit, verification_status, is_active, created_at, updated_at)
       values ($1, $2, $3, $4, $5, 'verified', true, now(), now()) returning *`,
      [newId("pvr"), product.id, variantName, vnorm, vals.unit || "Unit"]
    );
  }
  await addPublication(submission, row, variantAction, "product_variant", variant.id, listing.id, user.id, { product_id: product.id });

  // 5. Orderable variant (reuse by SKU within variant, else by normalized label)
  const displayLabel = `${product.name}${vals.model_name ? ` ${vals.model_name}` : ""}`;
  const normalizedLabel = norm(displayLabel);
  let orderable: any = null;
  if (vals.sku_code) {
    orderable = await sqlOne<any>(
      `select * from catalogue_orderable_variants where variant_id = $1 and lower(sku_code) = lower($2) limit 1`,
      [variant.id, vals.sku_code]
    );
  }
  if (!orderable) {
    orderable = await sqlOne<any>(
      `select * from catalogue_orderable_variants where variant_id = $1 and normalized_label = $2 limit 1`,
      [variant.id, normalizedLabel]
    );
  }
  let orderableAction = "created";
  if (orderable) {
    orderable = await sqlOne<any>(
      `update catalogue_orderable_variants set product_id = $1, material_id = $2, sku_code = coalesce($3, sku_code),
         display_label = $4, normalized_label = $5, unit = $6, min_order_qty = coalesce($7, min_order_qty),
         is_orderable = true, verification_status = 'verified', is_active = true, updated_at = now()
       where id = $8 returning *`,
      [product.id, material.id, vals.sku_code || null, displayLabel, normalizedLabel, vals.unit || "Unit", vals.min_order_qty, orderable.id]
    );
    orderableAction = "updated";
  } else {
    orderable = await sqlOne<any>(
      `insert into catalogue_orderable_variants (
         id, variant_id, product_id, material_id, sku_code, display_label, normalized_label, unit, min_order_qty,
         is_orderable, verification_status, is_active, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, 'verified', true, now(), now()) returning *`,
      [newId("ovr"), variant.id, product.id, material.id, vals.sku_code || null, displayLabel, normalizedLabel, vals.unit || "Unit", vals.min_order_qty]
    );
  }
  await addPublication(submission, row, orderableAction, "orderable_variant", orderable.id, listing.id, user.id, { product_id: product.id, variant_id: variant.id, sku_code: orderable.sku_code });

  await sql(
    `update catalogue_submission_rows set approval_status = 'published', published_at = now(),
       published_entity_type = 'vendor_listing', published_entity_id = $1, listing_id = $1, updated_at = now() where id = $2`,
    [listing.id, row.id]
  );
  return {
    row_number: num(row.row_number),
    listing_id: listing.id,
    listing_action: listingAction,
    material_id: material.id,
    product_id: product.id,
    variant_id: variant.id,
    orderable_variant_id: orderable.id,
    product_action: productAction,
  };
}

export async function wfAdminPublishSubmission(user: SessionUser, submissionId: string, body: any) {
  return withSqlTransaction(async () => {
  if (!isAdmin(user)) fail(403, "Administrator access required");
  const lock = await sqlOne<any>(
    `select b.id from vendor_import_batches b join catalogue_submissions s on s.batch_id = b.id where s.id = $1 for update of b`,
    [submissionId]
  );
  if (!lock) fail(404, "Catalogue submission not found");
  const submission = await getSubmissionById(submissionId);
  if (!submission) fail(404, "Catalogue submission not found");
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [submission.batch_id]);
  const vendor = await sqlOne<any>(`select * from vendors where id = $1`, [submission.vendor_id]);
  if (!batch || !vendor) fail(404, "Submission context not found");
  const rows = await rowsFor(submission.id);
  assertCompleteImport(batch, rows, await legacyRowsForBatch(batch.id));
  const wanted = Array.isArray(body?.row_ids) && body.row_ids.length ? new Set<string>(body.row_ids) : null;
  const targets = rows.filter((r) => {
    if (wanted && !wanted.has(r.id) && !wanted.has(r.source_row_id)) return false;
    return r.approval_status === "approved" && r.duplicate_action !== "skip";
  });
  if (submission.status === "publishing") fail(409, "Publication is already in progress for this submission");
  if (!targets.length && ["published", "partially_published"].includes(submission.status)) {
    const requested = rows.filter((r) => !wanted || wanted.has(r.id) || wanted.has(r.source_row_id));
    if (requested.length && requested.every((r) => r.approval_status === "published")) {
      return json({
        status: "success", submission_id: submission.id, submission_status: submission.status,
        published: [], published_rows: 0, already_published: true,
      });
    }
  }
  if (submission.status === "draft" || rows.some((r) => r.approval_status === "pending_approval")) fail(409, "Submission must be approved before publication");
  if (!targets.length) fail(400, "No approved rows available for publication");
  const unmapped = targets.filter((r) => !r.matched_material_id).map((r) => num(r.row_number));
  if (unmapped.length) {
    fail(422, `Row(s) ${unmapped.join(", ")} are not mapped to an existing catalogue material. Map them before publishing.`);
  }
  const updateTargets = new Map<string, any>();
  for (const r of targets) {
    if (["update_existing", "merge_existing"].includes(r.duplicate_action || "") && r.duplicate_target_type === "vendor_listing" && r.duplicate_target_id) {
      const listing = await sqlOne<any>(`select * from vendor_product_listings where id = $1`, [r.duplicate_target_id]);
      if (!listing || listing.vendor_id !== vendor.id) fail(400, `Row ${r.row_number}: update target listing is missing or belongs to another vendor`);
      updateTargets.set(r.id, listing);
    }
  }
  const claim = await sqlOne<any>(
    `update catalogue_submissions set status = 'publishing', updated_at = now()
     where id = $1 and status in ('approved', 'partially_approved', 'partially_published', 'correction_requested', 'pending_approval') returning id`,
    [submission.id]
  );
  if (!claim) fail(409, "Publication is already in progress or not permitted for this submission");
  const published: any[] = [];
    for (const r of targets) {
      published.push(await publishRow(submission, r, vendor, user, updateTargets.get(r.id)));
    }
    const freshRows = await rowsFor(submission.id);
    const remainingApproved = freshRows.some((r) => r.approval_status === "approved");
    const pending = freshRows.some((r) => r.approval_status === "pending_approval");
    const mixed = freshRows.some((r) => ["rejected", "correction_requested"].includes(r.approval_status));
    const publishedAny = freshRows.some((r) => r.approval_status === "published");
    const nextStatus = remainingApproved || pending || (mixed && publishedAny) ? "partially_published" : "published";
    await sql(
      `update catalogue_submissions set status = $1, published_at = coalesce(published_at, now()), updated_at = now() where id = $2`,
      [nextStatus, submission.id]
    );
    const fresh = await getSubmissionById(submission.id);
    await addHistory(fresh, "published", { user, details: { published_rows: published, submission_status: nextStatus } });
    await audit("CATALOGUE_SUBMISSION_PUBLISHED", "catalogue_submission", submission.id, {
      orgId: user.org_id, userId: user.id, details: { published_rows: published.length, submission_status: nextStatus },
    });
    return json({
      status: "success",
      submission_id: submission.id,
      submission_status: nextStatus,
      published_rows: published.length,
      published,
      already_published: false,
    });
  });
}
