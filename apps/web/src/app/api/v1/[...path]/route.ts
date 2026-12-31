import { collectionFields, rfqSubmissionClosesAt, resolveRfqSubmissionClosesAt } from "../../../../lib/rfq-collection";
import { ensureRfqShortSharePath, isRfqShareCode, matchesRfqShareCode } from "@/lib/rfq-short-link";
import crypto from "crypto";
import { NextRequest, NextResponse, after } from "next/server";
import {
  dbConfigured,
  withSqlTransaction,
  afterSqlCommit,
  iso,
  isUniqueViolation,
  money,
  NeonSqlError,
  newId,
  num,
  sql,
  sqlOne,
  todayCode,
  yearPrefix,
} from "@/lib/neon";
import { getAuthUser, isBuilder, isVendor, SigningConfigError, signVendorInviteToken, verifyVendorInviteToken, verifyRfqShareToken, type SessionUser, isPlatformAdmin, roleMatchesOrgType } from "@/lib/server-auth";
import { buildPurchaseOrderPdf } from "@/lib/po-pdf";
import {
  allocateSequential,
  hasDocumentCountersTable,
  nextSequential,
  nextSequential3,
  resetDocumentCountersCache,
} from "@/lib/document-counters";
import { audit } from "@/lib/audit";
import { adminListRequirements, adminRequirementDetail, adminCatalogueReview, adminTransitionCatalogueReview } from "@/lib/admin-catalogue-review";
import {
  approvalRequirement,
  awardQuoteCore,
  buildPoSnapshot,
  OPEN_RFQ_STATUSES,
  PurchaseAwardError,
} from "@/lib/purchase-award";
import {
  buildRfqComparisonData,
  configureIntegrationWebhook,
  createIntegrationApiKey,
  dispatchDueComparisonJobs,
  emitIntegrationEventBestEffort,
  getIntegrationConfig,
  getIntegrationActivity,
  handleIntegrationAuthCheck,
  handleCronDispatch,
  handleInboundRequirement,
  handleIntegrationGetRequirement,
  handleIntegrationListPurchaseOrders,
  handleIntegrationGetPurchaseOrder,
  handleIntegrationGetPurchaseOrderPdf,
  handleIntegrationGetRfq,
  handleIntegrationGetRfqQuotes,
  handleIntegrationSelectQuotation,
  handleReviseRfq,
  handleExtendCollection,
  extendBuilderCollection,
  digestStatusForOrg,
  handleDigestStatus,
  regenerateIntegrationApiKey,
  retryIntegrationWebhookDelivery,
  revokeIntegrationApiKey,
  scheduleComparisonWindowIfConfigured,
  testIntegrationWebhook,
  updateIntegrationConfig,
  verifiedProductPaths,
} from "@/lib/integrations";
import {
  getServiceDetail,
  getServiceVendors,
  listAdminMappings,
  listCategorySubcategories,
  listDuplicateReviews,
  listServiceCategories,
  listServices,
  reviewAdminMapping,
} from "@/lib/services-catalogue";
import {
  CatalogImportError,
  MAX_IMPORT_BYTES,
  parseUploadedCatalogFile,
  validateAndNormalizeImportRow,
} from "@/lib/vendor-catalog-import";
import {
  WorkflowError,
  wfAdminDownloadUrl,
  wfAdminSourceFile,
  wfAdminListSubmissions,
  wfAdminMapRow,
  wfAdminPublishSubmission,
  wfAdminReviewProposal,
  wfAdminReviewSubmission,
  wfAdminSubmissionDetail,
  wfAdminSubmissionHistory,
  wfConfirmImport,
  wfEditImportRow,
  wfListVendorImports,
  wfListVendorSubmissions,
  wfResolveDuplicate,
  wfRevalidateImport,
  wfSourceFile,
  wfVendorDownloadUrl,
  wfVendorImportDetail,
  wfVendorImportHistory,
  wfVendorSubmissionDetail,
  wfVendorUpload,
} from "@/lib/catalogue-workflow";
import {
  CANONICAL_UNITS,
  convertWithMaterial,
  normalizeUnit,
} from "@/lib/units";
import {
  isPublicVendorRow,
  loadVendorContactProofs,
  VENDOR_PHONE_OTP_PREFIX,
  VENDOR_BUILDER_VERIFIED_SQL,
  VENDOR_BUILDER_CONFIRMED_AT_SQL,
  VENDOR_SELF_VERIFIED_SQL,
  maskVendorPhone,
  serializePublicProductListing,
  serializePublicVendor,
  serializePublicVendorDetail,
  serializePublicVendorMatch,
} from "@/lib/public-vendor";
import {
  fallbackCategories,
  fallbackCategorySubcategories,
  fallbackMaterialDetail,
  fallbackMaterials,
  fallbackServiceCategories,
  fallbackServiceDetail,
  fallbackServices,
  fallbackVendorDetail,
  fallbackVendors,
} from "@/lib/public-fallback";import {
  ConsentError,
  DEFAULT_CONSENT_VERSION,
  OTPError,
  OTP_PURPOSE_PHONE_VERIFICATION,
  OTP_PURPOSE_REGISTRATION,
  checkAndRecordWebhookReplay,
  checkOtpRateLimit,
  ensureDefaultTemplates,
  getActiveConsent,
  getWhatsAppProvider,
  issueOtp,
  normalizePhone,
  recordConsent,
  revokeConsent,
  sendTemplateMessage,
  validateMetaWebhookTimestamp,
  verifyMetaChallenge,
  verifyMetaSignature,
  verifyOtp,
  WhatsAppError,
} from "@/lib/whatsapp";

import { getPublicBaseUrl } from "@/lib/site-url";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function fail(status: number, message: string): never {
  throw new HttpError(status, message);
}

function json(data: any, status = 200) {
  return NextResponse.json(data, { status });
}

async function requireUser(req: NextRequest): Promise<SessionUser> {
  const user = await getAuthUser(req);
  if (!user) fail(401, "Could not validate credentials");
  // The normal builder registration creates a buyer. Existing read-only team
  // viewers may inspect their own organisation, but must not mutate procurement,
  // financial records, supplier verification, projects, or integration settings.
  // Keep this guard at the authenticated business API boundary so new mutation
  // routes cannot accidentally grant viewer write access via isBuilder().
  if (user.role === "viewer" && !["GET", "HEAD", "OPTIONS"].includes(req.method.toUpperCase())) {
    fail(403, "This builder account is read-only and cannot change business records.");
  }
  return user;
}

function requireRole(user: SessionUser, allowed: string[]) {
  if (isPlatformAdmin(user)) return;
  const allowedForOrg =
    user.org_type === "builder"
      ? new Set(["buyer", "approver", "builder", "viewer"])
      : user.org_type === "vendor"
        ? new Set(["vendor", "vendor_admin"])
        : new Set<string>();
  if (!allowedForOrg.has(user.role) || !allowed.includes(user.role)) {
    fail(403, `Operation not permitted for role: ${user.role}`);
  }
}

function requireBuilder(user: SessionUser) {
  if (!isBuilder(user)) {
    fail(403, "This action is reserved for builder accounts. Please sign in as a builder.");
  }
}

const BUILDER_PROFILE_FIELDS = [
  "legal_name",
  "contact_person",
  "business_phone",
  "business_email",
  "whatsapp_number",
  "whatsapp_opt_in",
  "address",
  "town",
  "district",
  "state",
  "pincode",
  "gstin",
] as const;

const BUILDER_PROFILE_BLANKABLE = new Set([
  "legal_name",
  "contact_person",
  "business_phone",
  "whatsapp_number",
  "address",
  "town",
  "district",
  "state",
]);

const BUILDER_EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const BUILDER_PIN_RE = /^\d{6}$/;
const BUILDER_GSTIN_RE = /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/;

function builderBlankToNone(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  const text = String(value).trim();
  return text || null;
}

function normalizeBuilderGstin(value: unknown): string | null {
  const text = builderBlankToNone(value);
  if (!text) return null;
  const normalized = text.replace(/\s+/g, "").toUpperCase();
  if (!BUILDER_GSTIN_RE.test(normalized)) fail(400, "Invalid GSTIN format.");
  return normalized;
}

function requireBuilderProfileUser(user: SessionUser) {
  if (user.role === "admin") {
    fail(403, "Admin accounts do not manage a builder business profile");
  }
  if (user.org_type !== "builder") {
    fail(403, "Only builder accounts can access /builders/me");
  }
}

function serializeBuilderProfile(profile: any, user: SessionUser) {
  return {
    id: profile.id,
    org_id: profile.org_id,
    legal_name: profile.legal_name ?? null,
    contact_person: profile.contact_person ?? null,
    business_phone: profile.business_phone ?? null,
    business_email: profile.business_email ?? null,
    whatsapp_number: profile.whatsapp_number ?? null,
    whatsapp_opt_in: Boolean(profile.whatsapp_opt_in),
    address: profile.address ?? null,
    town: profile.town ?? null,
    district: profile.district ?? null,
    state: profile.state ?? null,
    pincode: profile.pincode ?? null,
    gstin: profile.gstin ?? null,
    organization: {
      id: user.org_id,
      name: user.org_name,
      org_type: user.org_type,
    },
    created_at: profile.created_at ?? null,
    updated_at: profile.updated_at ?? null,
  };
}

async function getOwnedBuilderProfile(user: SessionUser) {
  const profile = await sqlOne<any>(
    `select * from builder_business_profiles where org_id = $1`,
    [user.org_id]
  );
  if (!profile) fail(404, "Builder business profile not found for this organization");
  return profile;
}

async function getMyBuilderProfile(user: SessionUser) {
  requireBuilderProfileUser(user);
  const profile = await getOwnedBuilderProfile(user);
  return json(serializeBuilderProfile(profile, user));
}

function normalizeBuilderProfileUpdates(body: any) {
  const source = body && typeof body === "object" && !Array.isArray(body) ? body : {};
  const updates: Record<string, any> = {};

  for (const key of BUILDER_PROFILE_FIELDS) {
    if (!(key in source)) continue;
    const value = source[key];

    if (key === "whatsapp_opt_in") {
      if (value === null || value === undefined) continue;
      updates[key] = value === true;
      continue;
    }

    if (key === "business_email") {
      const email = builderBlankToNone(value);
      if (email) {
        const normalized = email.toLowerCase();
        if (!BUILDER_EMAIL_RE.test(normalized)) fail(400, "Invalid business email address.");
        updates[key] = normalized;
      } else {
        updates[key] = null;
      }
      continue;
    }

    if (key === "pincode") {
      const pincode = builderBlankToNone(value);
      if (pincode && !BUILDER_PIN_RE.test(pincode)) fail(400, "PIN code must be 6 digits.");
      updates[key] = pincode;
      continue;
    }

    if (key === "gstin") {
      updates[key] = normalizeBuilderGstin(value);
      continue;
    }

    if (BUILDER_PROFILE_BLANKABLE.has(key)) {
      updates[key] = builderBlankToNone(value);
    }
  }

  return updates;
}

async function createMyBuilderProfile(user: SessionUser, body: any) {
  requireBuilderProfileUser(user);
  const updates = normalizeBuilderProfileUpdates(body);
  const columns = ["id", "org_id", ...Object.keys(updates), "created_at", "updated_at"];
  const params = [newId("bbp"), user.org_id, ...Object.values(updates)];
  const placeholders = [...params.map((_, i) => `$${i + 1}`), "now()", "now()"];
  const profile = await sqlOne<any>(
    `insert into builder_business_profiles (${columns.join(", ")}) values (${placeholders.join(", ")}) on conflict (org_id) do nothing returning *`,
    params
  );
  if (!profile) fail(409, "A business profile already exists. Reload the page to edit it.");
  return json(serializeBuilderProfile(profile, user), 201);
}

async function updateMyBuilderProfile(user: SessionUser, body: any) {
  requireBuilderProfileUser(user);
  await getOwnedBuilderProfile(user);
  const updates = normalizeBuilderProfileUpdates(body);
  if (Object.keys(updates).length > 0) {
    const sets: string[] = [];
    const params: any[] = [];

    for (const [key, value] of Object.entries(updates)) {
      params.push(value);
      sets.push(`${key} = $${params.length}`);
    }

    params.push(user.org_id);
    await sql(
      `update builder_business_profiles set ${sets.join(", ")}, updated_at = now() where org_id = $${params.length}`,
      params
    );
  }

  const profile = await sqlOne<any>(
    `select * from builder_business_profiles where org_id = $1`,
    [user.org_id]
  );
  if (!profile) fail(404, "Builder business profile not found for this organization");
  return json(serializeBuilderProfile(profile, user));
}

function inClause(values: any[], params: any[]): string {
  return values
    .map((value) => {
      params.push(value);
      return `$${params.length}`;
    })
    .join(", ");
}

let _hasLifecycleColsCache: boolean | null = null;
async function hasInvitationLifecycleCols(): Promise<boolean> {
  if (_hasLifecycleColsCache === true) return true;
  try {
    const row = await sqlOne<any>(
      `select count(*)::int as c
       from information_schema.columns
       where table_name = 'rfq_vendor_invitations'
         and column_name in ('first_opened_at', 'first_responded_at')`
    );
    const hasBoth = num(row?.c) >= 2;
    if (hasBoth) _hasLifecycleColsCache = true;
    return hasBoth;
  } catch {
    return false;
  }
}

function isMissingColumnError(error: any): boolean {
  const msg = String(error?.message || "").toLowerCase();
  return msg.includes("does not exist") || msg.includes("no such column");
}

async function runWithLifecycleCols<T>(withCols: () => Promise<T>, withoutCols: () => Promise<T>): Promise<T> {
  if (await hasInvitationLifecycleCols()) {
    try {
      return await withCols();
    } catch (error) {
      if (!isMissingColumnError(error)) throw error;
      _hasLifecycleColsCache = null;
    }
  }
  return withoutCols();
}

function invitationSignedPath(rfqId: string, inv: any): string | null {
  if (!inv?.token_nonce || inv.revoked_at || ["revoked", "declined"].includes(String(inv.status || "").toLowerCase())) {
    return null;
  }
  const expMs = inv.token_expires_at ? new Date(inv.token_expires_at).getTime() : NaN;
  const expSec = Number.isFinite(expMs) ? Math.floor(expMs / 1000) : undefined;
  if (expSec !== undefined && expSec * 1000 <= Date.now()) return null;
  const token = signVendorInviteToken(rfqId, inv.vendor_id, inv.invitation_id, inv.token_nonce, expSec);
  return `/quote/${rfqId}?t=${encodeURIComponent(token)}`;
}

async function fetchRfqInvitations(rfqId: string, vendorIdFilter?: string) {
  const mapRows = (rows: any[], hasLifecycle: boolean) =>
    rows.map((inv) => ({
      invitation_id: inv.invitation_id,
      vendor_id: inv.vendor_id,
      vendor_name: inv.vendor_name,
      town: inv.town,
      phone: inv.phone,
      is_verified: Boolean(inv.is_verified),
      status: inv.revoked_at ? "revoked" : inv.status,
      invited_at: iso(inv.created_at),
      token_expires_at: iso(inv.token_expires_at),
      notify_status: inv.notify_status || null,
      notify_attempts: num(inv.notify_attempts),
      first_opened_at: hasLifecycle ? iso(inv.first_opened_at) : null,
      first_responded_at: hasLifecycle ? iso(inv.first_responded_at) : null,
      updated_at: iso(inv.updated_at),
      signed_path: invitationSignedPath(rfqId, inv),
    }));

  const selectInvitations = (extraCols: string) => {
    const params: any[] = [rfqId];
    let vendorWhere = "";
    if (vendorIdFilter) {
      params.push(vendorIdFilter);
      vendorWhere = " and i.vendor_id = $2";
    }
    return sql<any>(
      `select i.id as invitation_id, i.status, i.created_at, i.updated_at,
              i.token_nonce, i.revoked_at, i.token_expires_at${extraCols}, i.notify_status, i.notify_attempts,
              v.id as vendor_id, v.name as vendor_name, v.town, v.phone, v.is_verified
       from rfq_vendor_invitations i
       join vendors v on v.id = i.vendor_id
       where i.rfq_id = $1${vendorWhere}
       order by i.updated_at desc`,
      params
    );
  };

  return runWithLifecycleCols(
    async () => mapRows(await selectInvitations(", i.first_opened_at, i.first_responded_at"), true),
    async () => mapRows(await selectInvitations(""), false)
  );
}

async function recordInvitationOpened(rfqId: string, vendorId: string) {
  await runWithLifecycleCols(
    async () => {
      await sql(
        `insert into rfq_vendor_invitations
          (id, rfq_id, vendor_id, status, first_opened_at, token_nonce, created_at, updated_at)
         values ($1, $2, $3, 'viewed', now(), $4, now(), now())
         on conflict (rfq_id, vendor_id) do update
         set status = case when rfq_vendor_invitations.status = 'invited' then 'viewed' else rfq_vendor_invitations.status end,
             first_opened_at = coalesce(rfq_vendor_invitations.first_opened_at, now()),
             updated_at = now()`,
        [newId("rvi"), rfqId, vendorId, crypto.randomBytes(24).toString("hex")]
      );
    },
    async () => {
      await sql(
        `insert into rfq_vendor_invitations (id, rfq_id, vendor_id, status, token_nonce, created_at, updated_at)
         values ($1, $2, $3, 'viewed', $4, now(), now())
         on conflict (rfq_id, vendor_id) do update
         set status = case when rfq_vendor_invitations.status = 'invited' then 'viewed' else rfq_vendor_invitations.status end,
             updated_at = now()`,
        [newId("rvi"), rfqId, vendorId, crypto.randomBytes(24).toString("hex")]
      );
    }
  );
}

async function recordInvitationQuoted(rfqId: string, vendorId: string) {
  await runWithLifecycleCols(
    async () => {
      await sql(
        `insert into rfq_vendor_invitations
          (id, rfq_id, vendor_id, status, first_opened_at, first_responded_at, token_nonce, created_at, updated_at)
         values ($1, $2, $3, 'quoted', now(), now(), $4, now(), now())
         on conflict (rfq_id, vendor_id) do update
         set status = 'quoted',
             first_opened_at = coalesce(rfq_vendor_invitations.first_opened_at, now()),
             first_responded_at = coalesce(rfq_vendor_invitations.first_responded_at, now()),
             updated_at = now()`,
        [newId("rvi"), rfqId, vendorId, crypto.randomBytes(24).toString("hex")]
      );
    },
    async () => {
      await sql(
        `insert into rfq_vendor_invitations (id, rfq_id, vendor_id, status, token_nonce, created_at, updated_at)
         values ($1, $2, $3, 'quoted', $4, now(), now())
         on conflict (rfq_id, vendor_id) do update
         set status = 'quoted', updated_at = now()`,
        [newId("rvi"), rfqId, vendorId, crypto.randomBytes(24).toString("hex")]
      );
    }
  );
}

/* ----------------------------- Vendors ----------------------------- */

async function listVendors(req: NextRequest) {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") || "").trim();
  const town = (url.searchParams.get("town") || "").trim();
  const materialId = (url.searchParams.get("material_id") || "").trim();
  const serviceId = (url.searchParams.get("service_id") || "").trim();
  const verifiedOnly = url.searchParams.get("verified_only") === "true";
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
  const limit = Math.min(100, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10)));

  const params: any[] = [];
  const where: string[] = ["v.is_active = true", "v.is_public_directory = true"];
  if (q) {
    params.push(`%${q}%`);
    where.push(`(v.name ilike $${params.length} or v.address ilike $${params.length} or v.products_summary ilike $${params.length})`);
  }
  if (town) {
    params.push(`%${town}%`);
    where.push(
      `(v.town ilike $${params.length} or v.raw_town ilike $${params.length} or v.address ilike $${params.length} or v.district ilike $${params.length})`
    );
  }
  if (verifiedOnly) {
    where.push(`(v.is_verified = true or v.verification_status = 'verified' or ${VENDOR_BUILDER_VERIFIED_SQL} or ${VENDOR_SELF_VERIFIED_SQL})`);
  }
  if (materialId) {
    params.push(materialId);
    where.push(`exists (select 1 from vendor_materials vm where vm.vendor_id = v.id and vm.material_id = $${params.length} and vm.is_active = true and vm.mapping_status <> 'rejected')`);
  }
  if (serviceId) {
    params.push(serviceId);
    where.push(`exists (select 1 from vendor_services vs where vs.vendor_id = v.id and vs.service_id = $${params.length} and vs.is_active = true and vs.mapping_status <> 'rejected')`);
  }
  const whereSql = `where ${where.join(" and ")}`;

  const listParams = [...params, limit, (page - 1) * limit];
  const countRequest = sqlOne<any>(`select count(*)::int as total from vendors v ${whereSql}`, params);
  const rowsRequest = sql<any>(
    `select v.*,
            ${VENDOR_BUILDER_VERIFIED_SQL} as phone_confirmed_by_builder,
            ${VENDOR_SELF_VERIFIED_SQL} as phone_confirmed_by_vendor
     from vendors v ${whereSql}
     order by (v.is_verified or v.verification_status = 'verified' or ${VENDOR_BUILDER_VERIFIED_SQL} or ${VENDOR_SELF_VERIFIED_SQL}) desc, v.id asc
     limit $${listParams.length - 1} offset $${listParams.length}`,
    listParams
  ).catch(async (err: any) => {
    // Backward-compatible fallback if migration 0047 not applied yet.
    const msg = String(err?.message || err || "");
    if (!/vendor_phone_confirmations|phone_confirmed_by_builder/i.test(msg)) throw err;
    return sql<any>(
      `select v.* from vendors v ${whereSql} order by v.is_verified desc, v.id asc limit $${listParams.length - 1} offset $${listParams.length}`,
      listParams
    );
  });

  const [totalRow, rows] = await Promise.all([countRequest, rowsRequest]);
  if (num(totalRow?.total) === 0 && !materialId && !serviceId) {
    const sourceRow = await sqlOne<any>(
      `select count(*)::int as total from vendors v where v.is_active = true and v.is_public_directory = true`
    );
    if (num(sourceRow?.total) === 0) {
      console.warn("[vendors] vendors source is empty; using bundled public fallback");
      return json(fallbackVendors(url.searchParams));
    }
    // A truthful filtered-zero result must remain zero.
    return json({ total: 0, page, limit, pages: 1, items: [] });
  }

  const total = num(totalRow?.total);
  return json({
    total,
    page,
    limit,
    pages: Math.ceil(total / limit),
    items: rows.map((v) => serializePublicVendor(v)),
  });
}

async function findLinkedVendorForUser(user: SessionUser) {
  if (!user.org_id) return null;
  return sqlOne<any>(`select * from vendors where org_id = $1 order by created_at asc limit 1`, [user.org_id]);
}

async function resolveVendorForUser(user: SessionUser) {
  let vendor = await findLinkedVendorForUser(user);
  if (!vendor && user.role === "admin") {
    vendor = await sqlOne<any>(`select * from vendors order by is_verified desc, id asc limit 1`);
  }
  if (!vendor) {
    fail(404, "No supplier profile linked to this account. Register as a vendor or claim a directory profile first.");
  }
  return vendor;
}

async function getMyVendor(user: SessionUser) {
  if (!isVendor(user) && user.role !== "admin") {
    fail(403, "Only supplier accounts can access /vendors/me");
  }
  const vendor = await resolveVendorForUser(user);
  return getVendor(vendor.id, { internal: true });
}

async function updateMyVendor(user: SessionUser, body: any) {
  if (!isVendor(user) && user.role !== "admin") {
    fail(403, "Only supplier accounts can update /vendors/me");
  }
  const vendor = await resolveVendorForUser(user);
  return updateVendor(user, vendor.id, body);
}

async function listMyVendorQuotes(user: SessionUser) {
  if (!isVendor(user) && user.role !== "admin") {
    fail(403, "Only supplier accounts can access /vendors/me/quotes");
  }
  const vendor = await resolveVendorForUser(user);
  const rows = await sql<any>(
    `select q.*, r.rfq_number, r.title as rfq_title, req.requirement_code, p.name as project_name
     from quotes q
     left join rfqs r on r.id = q.rfq_id
     left join requirements req on req.id = r.requirement_id
     left join projects p on p.id = req.project_id
     where q.vendor_id = $1
     order by q.created_at desc`,
    [vendor.id]
  );
  const historyByRfq = new Map<string, any[]>();
  for (const q of rows) {
    const key = String(q.rfq_id || "");
    const group = historyByRfq.get(key) || [];
    group.push(q);
    historyByRfq.set(key, group);
  }
  const historyMeta = new Map<
    string,
    {
      revision_number: number;
      previous_quote_id: string | null;
      is_latest: boolean;
      superseded_by_quote_id: string | null;
      superseded_by_quote_number: string | null;
    }
  >();
  for (const group of historyByRfq.values()) {
    const ordered = [...group].sort((a, b) => {
      const t = String(a.created_at || "").localeCompare(String(b.created_at || ""));
      return t !== 0 ? t : String(a.id || "").localeCompare(String(b.id || ""));
    });
    ordered.forEach((q, index) => {
      const next = ordered[index + 1];
      historyMeta.set(q.id, {
        revision_number: index + 1,
        previous_quote_id: index > 0 ? ordered[index - 1].id : null,
        is_latest: index === ordered.length - 1,
        superseded_by_quote_id: next ? next.id : null,
        superseded_by_quote_number: next ? next.quote_number || null : null,
      });
    });
  }
  return json(
    rows.map((q) => {
      const meta = historyMeta.get(q.id);
      return {
        id: q.id,
        quote_number: q.quote_number,
        rfq_id: q.rfq_id,
        rfq_number: q.rfq_number || null,
        rfq_title: q.rfq_title || null,
        requirement_code: q.requirement_code || null,
        project_name: q.project_name || null,
        status: q.status,
        submission_outcome: q.submission_outcome || null,
        revision_number: meta?.revision_number || 1,
        previous_quote_id: meta?.previous_quote_id || null,
        is_latest: meta?.is_latest ?? true,
        superseded_by_quote_id: meta?.superseded_by_quote_id || null,
        superseded_by_quote_number: meta?.superseded_by_quote_number || null,
        subtotal_paise: num(q.subtotal_paise),
        tax_paise: num(q.tax_paise),
        delivery_paise: num(q.delivery_paise),
        other_charges_paise: num(q.other_charges_paise),
        total_paise: num(q.total_paise),
        total_inr: money(q.total_paise),
        payment_terms: q.payment_terms,
        delivery_timeline: q.delivery_timeline || null,
        delivery_location: q.delivery_location || null,
        delivery_terms: q.delivery_terms || null,
        notes: q.notes || null,
        valid_until: iso(q.valid_until),
        created_at: iso(q.created_at),
      };
    })
  );
}


function normalizePhone10(raw: unknown): string {
  return String(raw ?? "").replace(/[^0-9]/g, "").slice(-10);
}


async function getBuilderFavouriteForVendor(user: SessionUser, vendorId: string) {
  try {
    const r = await sqlOne<any>(
      `select * from builder_vendor_favourites where org_id=$1 and builder_user_id=$2 and vendor_id=$3`,
      [user.org_id, user.id, vendorId]
    );
    if (!r) return json({ favourite: null });
    return json({ favourite: {
      id: r.id, vendor_id: r.vendor_id, is_favourite: Boolean(r.is_favourite),
      phone_confirmed_status: r.phone_confirmed_status || 'unconfirmed',
      confirmed_phone: r.confirmed_phone || null,
      phone_confirmed_at: iso(r.phone_confirmed_at),
      reported_material_ids: safeJsonArray(r.reported_material_ids_json),
      reported_material_names: safeJsonArray(r.reported_material_names_json),
      notes: r.notes || '',
    }});
  } catch {
    return json({ favourite: null });
  }
}

async function listBuilderFavourites(user: SessionUser) {
  try {
    const rows = await sql<any>(
      `select f.*, v.name as vendor_name, v.phone as vendor_phone, v.town as vendor_town, v.pincode as vendor_pincode,
              v.address as vendor_address, v.products_summary as vendor_products_summary, v.is_verified as vendor_is_verified,
              ${VENDOR_BUILDER_VERIFIED_SQL} as phone_confirmed_by_builder,
              ${VENDOR_SELF_VERIFIED_SQL} as phone_confirmed_by_vendor,
              v.verification_status as vendor_verification_status
       from builder_vendor_favourites f
       join vendors v on v.id = f.vendor_id
       where f.org_id = $1 and f.builder_user_id = $2 and f.is_favourite = true and v.is_active = true and v.is_public_directory = true
       order by f.updated_at desc`,
      [user.org_id, user.id]
    );
    return json({ items: rows.map((r: any) => ({
      id: r.id,
      vendor_id: r.vendor_id,
      vendor_name: r.vendor_name,
      vendor_phone: r.vendor_phone,
      vendor_town: r.vendor_town,
      vendor_pincode: r.vendor_pincode,
      vendor_address: r.vendor_address,
      vendor_products_summary: r.vendor_products_summary,
      vendor_is_verified: Boolean(r.vendor_is_verified),
      business_verified: Boolean(r.vendor_is_verified) || r.vendor_verification_status === "verified",
      phone_confirmed_by_builder: Boolean(r.phone_confirmed_by_builder),
      phone_confirmed_by_vendor: Boolean(r.phone_confirmed_by_vendor),
      display_verified: Boolean(r.vendor_is_verified) || r.vendor_verification_status === "verified" || Boolean(r.phone_confirmed_by_builder) || Boolean(r.phone_confirmed_by_vendor),
      phone_confirmed_status: r.phone_confirmed_status || 'unconfirmed',
      confirmed_phone: r.confirmed_phone || null,
      phone_confirmed_at: iso(r.phone_confirmed_at),
      reported_material_ids: safeJsonArray(r.reported_material_ids_json),
      reported_material_names: safeJsonArray(r.reported_material_names_json),
      notes: r.notes || '',
      created_at: iso(r.created_at),
      updated_at: iso(r.updated_at),
    })) });
  } catch (err: any) {
    const msg = String(err?.message || err || '');
    if (/builder_vendor_favourites|vendor_phone_confirmations/.test(msg)) return json({ items: [], warning: 'Favourites not initialized yet.' });
    throw err;
  }
}

function safeJsonArray(raw: any): any[] {
  if (!raw) return [];
  try { const v = JSON.parse(String(raw)); return Array.isArray(v) ? v : []; } catch { return []; }
}

async function upsertBuilderFavourite(user: SessionUser, body: any) {
  const vendorId = String(body?.vendor_id || '').trim();
  if (!vendorId) fail(400, 'vendor_id is required');
  // Use the same row lock as profile phone edits. Favourite and public proof are
  // committed together, never as independent Neon HTTP requests.
  return withSqlTransaction(async () => {
    const vendor = await sqlOne<any>(`select id, phone, name, is_active, is_public_directory from vendors where id = $1 for update`, [vendorId]);
    if (!vendor) fail(404, 'Vendor not found');
    if (!vendor.is_active || !vendor.is_public_directory) fail(400, 'Vendor is not available for favourites.');

    const confirmPhone = body?.confirm_phone === true;
    const phoneValid = body?.phone_valid === true; // explicit yes
    const phoneInvalid = body?.phone_valid === false && body?.phone_confirmation_submitted === true;
    const currentPhone = String(vendor.phone || '');
    const currentNorm = normalizePhone10(currentPhone);
    if (confirmPhone && (phoneValid || phoneInvalid)) {
      // A builder confirms the number they actually saw and called, not a
      // different number that happens to have been saved since the page loaded.
      if (typeof body.phone_snapshot !== "string" || body.phone_snapshot.trim() !== currentPhone.trim()) {
        fail(409, "Vendor phone number has changed. Refresh the vendor profile before confirming.");
      }
    }
    const materialIds = Array.isArray(body?.reported_material_ids) ? body.reported_material_ids.map((x:any)=>String(x)).filter(Boolean).slice(0,100) : [];
    const materialNames = Array.isArray(body?.reported_material_names) ? body.reported_material_names.map((x:any)=>String(x).trim()).filter(Boolean).slice(0,100) : [];
    const notes = body?.notes ? String(body.notes).slice(0,2000) : null;
    const now = new Date().toISOString();
    const favId = newId('bvf');

    let phoneConfirmedStatus = 'unconfirmed';
    let confirmedPhone: string | null = null;
    let confirmedPhoneNorm: string | null = null;
    let phoneConfirmedAt: string | null = null;

    if (confirmPhone && phoneValid) {
      if (currentNorm.length !== 10) fail(400, 'Vendor has no valid phone number to confirm.');
      phoneConfirmedStatus = 'confirmed';
      confirmedPhone = currentPhone;
      confirmedPhoneNorm = currentNorm;
      phoneConfirmedAt = now;
    } else if (confirmPhone && phoneInvalid) {
      phoneConfirmedStatus = 'invalid';
      confirmedPhone = currentPhone;
      confirmedPhoneNorm = currentNorm || null;
    }

    const saved = await sqlOne<any>(
      `insert into builder_vendor_favourites (
        id, org_id, builder_user_id, vendor_id, is_favourite, phone_confirmed_status,
        confirmed_phone, confirmed_phone_normalized, phone_confirmed_at,
        reported_material_ids_json, reported_material_names_json, notes, created_at, updated_at
      ) values ($1,$2,$3,$4,true,$5,$6,$7,$8::timestamptz,$9,$10,$11,now(),now())
      on conflict (org_id, builder_user_id, vendor_id) do update set
        is_favourite = true,
        phone_confirmed_status = case when excluded.phone_confirmed_status = 'unconfirmed' then builder_vendor_favourites.phone_confirmed_status else excluded.phone_confirmed_status end,
        confirmed_phone = case when excluded.confirmed_phone is null then builder_vendor_favourites.confirmed_phone else excluded.confirmed_phone end,
        confirmed_phone_normalized = case when excluded.confirmed_phone_normalized is null then builder_vendor_favourites.confirmed_phone_normalized else excluded.confirmed_phone_normalized end,
        phone_confirmed_at = case when excluded.phone_confirmed_at is null then builder_vendor_favourites.phone_confirmed_at else excluded.phone_confirmed_at end,
        reported_material_ids_json = excluded.reported_material_ids_json,
        reported_material_names_json = excluded.reported_material_names_json,
        notes = excluded.notes,
        updated_at = now()
        returning phone_confirmed_status`,
      [favId, user.org_id, user.id, vendorId, phoneConfirmedStatus, confirmedPhone, confirmedPhoneNorm, phoneConfirmedAt,
       JSON.stringify(materialIds), JSON.stringify(materialNames), notes]
    );

    // Record confirmation event (only when user explicitly confirmed/invalidated after call)
    if (confirmPhone && (phoneValid || phoneInvalid) && currentNorm) {
      const confId = newId('vpc');
      // Both this proof write and the favourite record share the locked transaction.
      if (phoneInvalid) {
        await sql(
          `update vendor_phone_confirmations
              set status='invalid', invalidated_at=now(), invalidation_reason='reported_invalid_by_builder',
                  materials_confirmed_json=$4, notes=$5, updated_at=now()
            where builder_user_id=$1 and vendor_id=$2 and phone_normalized=$3 and status='confirmed'`,
          [user.id, vendorId, currentNorm, JSON.stringify(materialNames.map((n:string)=>({name:n}))), notes]
        );
        // ensure an invalid record exists even if no prior confirmed row
        const exists = await sqlOne<any>(
          `select id from vendor_phone_confirmations where builder_user_id=$1 and vendor_id=$2 and phone_normalized=$3 and status='invalid' order by created_at desc limit 1`,
          [user.id, vendorId, currentNorm]
        );
        if (!exists) {
          await sql(
            `insert into vendor_phone_confirmations (
              id, vendor_id, builder_user_id, org_id, phone_number, phone_normalized, status, confirmed_after_call,
              materials_confirmed_json, notes, invalidated_at, invalidation_reason, created_at, updated_at
            ) values ($1,$2,$3,$4,$5,$6,'invalid',true,$7,$8,now(),'reported_invalid_by_builder',now(),now())`,
            [confId, vendorId, user.id, user.org_id, currentPhone, currentNorm,
             JSON.stringify(materialNames.map((n:string)=>({name:n}))), notes]
          );
        }
      } else {
        await sql(
          `insert into vendor_phone_confirmations (
            id, vendor_id, builder_user_id, org_id, phone_number, phone_normalized, status, confirmed_after_call,
            materials_confirmed_json, notes, invalidated_at, invalidation_reason, created_at, updated_at
          ) values ($1,$2,$3,$4,$5,$6,'confirmed',true,$7,$8,null,null,now(),now())
          on conflict (builder_user_id, vendor_id, phone_normalized) where status = 'confirmed'
          do update set status='confirmed', materials_confirmed_json=excluded.materials_confirmed_json, notes=excluded.notes,
                        invalidated_at=null, invalidation_reason=null, updated_at=now()`,
          [confId, vendorId, user.id, user.org_id, currentPhone, currentNorm,
           JSON.stringify(materialNames.map((n:string)=>({name:n}))), notes]
        );
      }
    }

    return json({ ok: true, vendor_id: vendorId, phone_confirmed_status: saved?.phone_confirmed_status || phoneConfirmedStatus });
  });
}

async function deleteBuilderFavourite(user: SessionUser, vendorId: string) {
  await sql(
    `update builder_vendor_favourites set is_favourite=false, updated_at=now()
     where org_id=$1 and builder_user_id=$2 and vendor_id=$3`,
    [user.org_id, user.id, vendorId]
  );
  return json({ ok: true });
}

async function getVendorPhoneConfirmationState(vendorId: string, vendorPhone: unknown) {
  try {
    const row = await sqlOne<any>(
      `select ${VENDOR_BUILDER_VERIFIED_SQL} as phone_confirmed_by_builder,
          ${VENDOR_BUILDER_CONFIRMED_AT_SQL} as phone_confirmed_at,
          ${VENDOR_SELF_VERIFIED_SQL} as phone_confirmed_by_vendor
       from vendors v where v.id = $1 and coalesce(v.phone,'') = $2::text`,
      [vendorId, String(vendorPhone || "")]
    );
    return { phone_confirmed_by_builder: Boolean(row?.phone_confirmed_by_builder), phone_confirmed_by_vendor: Boolean(row?.phone_confirmed_by_vendor), phone_confirmed_at: row?.phone_confirmed_at || null };
  } catch {
    return { phone_confirmed_by_builder: false, phone_confirmed_by_vendor: false, phone_confirmed_at: null };
  }
}

async function getVendor(id: string, opts?: { internal?: boolean }) {
  const v = await sqlOne<any>(`select * from vendors where id = $1`, [id]);
  if (!v) fail(404, "Vendor not found");
  const phoneConfirm = await getVendorPhoneConfirmationState(v.id, v.phone);
  (v as any).phone_confirmed_by_builder = phoneConfirm.phone_confirmed_by_builder;
  (v as any).phone_confirmed_by_vendor = phoneConfirm.phone_confirmed_by_vendor;
  (v as any).phone_confirmed_at = phoneConfirm.phone_confirmed_at;
  const [cats, matMappings, svcMappings] = await Promise.all([
    sql<any>(`select category_name, subcategory_name from vendor_categories where vendor_id = $1`, [id]),
    sql<any>(
      `select vm.material_id, m.material_code, m.name as material_name, vm.mapping_status, vm.vendor_unit
       from vendor_materials vm join materials m on m.id = vm.material_id
       where vm.vendor_id = $1 and vm.is_active = true and vm.mapping_status <> 'rejected'
       limit 50`,
      [id]
    ),
    sql<any>(
      `select vs.service_id, s.service_code, s.name as service_name, vs.mapping_status, vs.service_unit
       from vendor_services vs join services s on s.id = vs.service_id
       where vs.vendor_id = $1 and vs.is_active = true and vs.mapping_status <> 'rejected'
       limit 50`,
      [id]
    ),
  ]);

  if (!opts?.internal) {
    // Public callers must not learn whether a hidden/inactive vendor exists.
    if (!isPublicVendorRow(v)) fail(404, "Vendor not found");
    return json(
      serializePublicVendorDetail(v, {
        categories: cats,
        materialMappings: matMappings,
        serviceMappings: svcMappings,
      })
    );
  }

  const latestVerif = await sqlOne<any>(
    `select id, status, document_type, reviewed_by, reviewed_at, reviewer_notes, rejection_reason, created_at
     from vendor_verifications where vendor_id = $1 order by created_at desc limit 1`,
    [id]
  ).catch(() => null);

  return json({
    id: v.id,
    org_id: v.org_id || null,
    name: v.name,
    phone: v.phone,
    contact_person: v.contact_person,
    address: v.address,
    town: v.town,
    pincode: v.pincode,
    district: v.district,
    state: v.state,
    gstin: v.gstin || null,
    products_summary: v.products_summary,
    description: v.description || null,
    logo_url: v.logo_url || null,
    whatsapp_number: v.whatsapp_number || null,
    source_url: v.source_url,
    is_verified: v.is_verified,
    business_verified: Boolean(v.is_verified) || v.verification_status === "verified",
    phone_confirmed_by_builder: phoneConfirm.phone_confirmed_by_builder,
    phone_confirmed_by_vendor: phoneConfirm.phone_confirmed_by_vendor,
    display_verified: Boolean(v.is_verified) || v.verification_status === "verified" || phoneConfirm.phone_confirmed_by_builder || phoneConfirm.phone_confirmed_by_vendor,
    verification_status: v.verification_status,
    whatsapp_opt_in: v.whatsapp_opt_in,
    is_active: v.is_active !== false,
    lead_origin: v.lead_origin || "legacy_directory",
    duplicate_review_status: v.duplicate_review_status || "clear",
    claimed_by_user_id: v.claimed_by_user_id || null,
    claimed_at: iso(v.claimed_at),
    latest_verification: latestVerif
      ? {
          id: latestVerif.id,
          status: latestVerif.status,
          document_type: latestVerif.document_type,
          reviewed_by: latestVerif.reviewed_by || null,
          reviewed_at: iso(latestVerif.reviewed_at),
          reviewer_notes: latestVerif.reviewer_notes || null,
          rejection_reason: latestVerif.rejection_reason || null,
          created_at: iso(latestVerif.created_at),
        }
      : null,
    categories: cats.map((c) => ({ category: c.category_name, subcategory: c.subcategory_name })),
    material_mappings: matMappings,
    service_mappings: svcMappings,
  });
}

const VENDOR_EDITABLE_COLUMNS: Record<string, string> = {
  name: "name",
  contact_person: "contact_person",
  phone: "phone",
  address: "address",
  town: "town",
  district: "district",
  state: "state",
  pincode: "pincode",
  gstin: "gstin",
  products_summary: "products_summary",
  description: "description",
  logo_url: "logo_url",
  whatsapp_number: "whatsapp_number",
};

const VENDOR_IDENTITY_FIELDS = ["name", "phone"];

const VENDOR_PROTECTED_FIELDS = [
  "is_verified",
  "verification_status",
  "trust_level",
  "org_id",
  "is_active",
  "is_public_directory",
  "claimed_by_user_id",
  "claimed_at",
  "lead_origin",
  "duplicate_review_status",
  "source_url",
];

function normalizeVendorField(key: string, raw: any): string | null {
  const value = String(raw ?? "").trim();
  if (["name", "phone", "town", "pincode"].includes(key) && !value) {
    fail(400, `${key} cannot be empty.`);
  }
  if (key === "phone" && !/^\+?[0-9][0-9\s\-]{5,18}$/.test(value)) {
    fail(400, "Enter a valid phone number (7 to 15 digits; spaces, + or - allowed).");
  }
  if (key === "whatsapp_number" && value) {
    const digits = value.replace(/\D/g, "");
    if (digits.length < 10 || digits.length > 15) {
      fail(400, "Enter a valid WhatsApp number (10-15 digits).");
    }
  }
  if (key === "name" && value.length > 255) fail(400, "name must be 255 characters or fewer.");
  if (key === "pincode" && value) {
    if (!/^\d{6}$/.test(value)) fail(400, "PIN code must be 6 digits.");
  }
  if (key === "gstin" && value) {
    const normalized = value.replace(/\s+/g, "").toUpperCase();
    if (!/^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z]{1}[1-9A-Z]{1}Z[0-9A-Z]{1}$/.test(normalized)) {
      fail(400, "Invalid GSTIN format.");
    }
    return normalized;
  }
  if (key === "logo_url" && value) {
    if (!(value.startsWith("http://") || value.startsWith("https://") || value.startsWith("data:image/"))) {
      fail(400, "Logo must be an http(s) URL or an uploaded image.");
    }
    if (value.length > 1500000) fail(400, "Logo image is too large; use an image under 1 MB.");
  }
  if (["district", "state", "gstin", "description", "logo_url", "whatsapp_number"].includes(key)) {
    return value || null;
  }
  return value;
}

/** Invalidate contact evidence and number-specific consent while holding the vendor row lock. */
async function invalidateVendorContactProofs(vendorId: string) {
  await sql(
    `update whatsapp_otps set delivery_status='invalidated', consumed_at=coalesce(consumed_at,now()), updated_at=now()
      where purpose = $1 and (delivery_status='verified' or consumed_at is null)`,
    [VENDOR_PHONE_OTP_PREFIX + vendorId]
  );
  await sql(
    `update vendor_phone_confirmations
        set status = 'reported_incorrect', invalidated_at = now(), invalidation_reason = 'vendor_phone_changed', updated_at = now()
      where vendor_id = $1 and status = 'confirmed' and invalidated_at is null`,
    [vendorId]
  );
  await sql(
    `update builder_vendor_favourites
        set phone_confirmed_status = 'invalid', updated_at = now()
      where vendor_id = $1 and phone_confirmed_status = 'confirmed'`,
    [vendorId]
  );
  // Explicit consent is tied to the previous contact. It cannot silently
  // revive if a supplier later changes from A to B and back to A.
  await sql(
    `update whatsapp_consents set status='revoked', revoked_at=now(), updated_at=now()
      where vendor_id=$1 and status='granted'`,
    [vendorId]
  );
}

async function updateVendor(user: SessionUser, id: string, body: any) {
  let rejectedAudit: (() => Promise<void>) | undefined;
  try {
    const response = await withSqlTransaction(async () => {
      const v = await sqlOne<any>(`select * from vendors where id = $1 for update`, [id]);
      if (!v) fail(404, "Vendor not found");
      const isAdmin = user.role === "admin";
      if (!isAdmin && (!v.org_id || v.org_id !== user.org_id)) {
        fail(403, "Not authorized to update this vendor profile");
      }

      const protectedAttempts = VENDOR_PROTECTED_FIELDS.filter((field) => body?.[field] !== undefined);
      if (protectedAttempts.length > 0) {
        rejectedAudit = () => audit("VENDOR_UPDATE_REJECTED", "vendor", id, {
          orgId: user.org_id,
          userId: user.id,
          details: { reason: "protected_field", fields: protectedAttempts, admin_intervention_required: false },
        });
        fail(403, "Verification status and internal vendor fields cannot be changed through this endpoint.");
      }

      const changedFields: string[] = [];
      const nextValues: Record<string, string | null> = {};
      for (const [key] of Object.entries(VENDOR_EDITABLE_COLUMNS)) {
        if (body?.[key] === undefined || body?.[key] === null) continue;
        const value = normalizeVendorField(key, body[key]);
        if ((value ?? "") !== String(v[key] ?? "")) {
          nextValues[key] = value;
          changedFields.push(key);
        }
      }

      const isVerified = Boolean(v.is_verified) || String(v.verification_status || "") === "verified";
      const identityChanges = VENDOR_IDENTITY_FIELDS.filter((field) => changedFields.includes(field));
      if (isVerified && identityChanges.length > 0) {
        rejectedAudit = () => audit("VENDOR_IDENTITY_CHANGE_REJECTED", "vendor", id, {
          orgId: user.org_id,
          userId: user.id,
          details: {
            reason: "verified_identity_locked",
            fields: identityChanges,
            rejected: true,
            admin_intervention_required: true,
          },
        });
        fail(
          409,
          "This supplier profile is verified. Name and phone changes require an administrative review and cannot be applied directly."
        );
      }

      const phoneChanged = changedFields.includes("phone");
      const consentRequested = body?.whatsapp_opt_in;
      let nextConsent: boolean | null = null;
      if (phoneChanged) {
        // Consent is recorded per phone number and must never follow a number change.
        nextConsent = false;
      } else if (typeof consentRequested === "boolean" && consentRequested !== Boolean(v.whatsapp_opt_in)) {
        nextConsent = consentRequested;
      }

      if (changedFields.length === 0 && nextConsent === null) {
        return null;
      }

      const params: any[] = [];
      const sets: string[] = [];
      for (const [key, value] of Object.entries(nextValues)) {
        params.push(value);
        sets.push(`${VENDOR_EDITABLE_COLUMNS[key]} = $${params.length}`);
      }
      if (nextConsent !== null) {
        params.push(nextConsent);
        sets.push(`whatsapp_opt_in = $${params.length}`);
      }
      sets.push(`updated_at = now()`);
      params.push(id);
      const updated = await sqlOne<any>(
        `update vendors set ${sets.join(", ")} where id = $${params.length} returning *`,
        params
      );

      if (!updated) fail(409, "Vendor profile changed. Reload and retry.");
      if (phoneChanged) await invalidateVendorContactProofs(id);

      await afterSqlCommit(() => audit("VENDOR_PROFILE_UPDATED", "vendor", id, {
        orgId: user.org_id,
        userId: user.id,
        details: {
          fields: changedFields,
          whatsapp_opt_in_changed: nextConsent !== null,
          consent_reset_for_phone_change: phoneChanged,
          rejected: false,
          admin_intervention_required: false,
        },
      }).catch(() => {}));

      return json({
        status: "success",
        message: "Vendor profile updated successfully",
        vendor: {
          id: updated.id,
          name: updated.name,
          contact_person: updated.contact_person,
          phone: updated.phone,
          address: updated.address,
          town: updated.town,
          district: updated.district,
          state: updated.state,
          pincode: updated.pincode,
          gstin: updated.gstin,
          products_summary: updated.products_summary,
          description: updated.description,
          logo_url: updated.logo_url,
          whatsapp_number: updated.whatsapp_number,
          whatsapp_opt_in: updated.whatsapp_opt_in,
          is_verified: updated.is_verified,
          verification_status: updated.verification_status,
        },
      });
    });
    return response ?? getVendor(id, { internal: true });
  } catch (error) {
    if (rejectedAudit) await rejectedAudit().catch(() => {});
    throw error;
  }
}

async function claimVendor(user: SessionUser, id: string, body: any) {
  const isAdmin = user.role === "admin";
  if (!isVendor(user) && !isAdmin) {
    fail(403, "Only authenticated supplier accounts may claim a vendor directory profile.");
  }

  return withSqlTransaction(async () => {
    const v = await sqlOne<any>(`select * from vendors where id = $1 for update`, [id]);
    if (!v) fail(404, "Vendor not found");

    if (v.org_id && v.org_id !== user.org_id && !isAdmin) {
      fail(403, "This vendor profile is already claimed by another organisation.");
    }

    if (!isAdmin && user.org_id) {
      const existingOrgVendor = await findLinkedVendorForUser(user);
      if (existingOrgVendor && existingOrgVendor.id !== id) {
        fail(409, "Your organisation already owns a supplier profile.");
      }
    }

    if (v.is_verified || v.verification_status === "pending" || v.verification_status === "verified") {
      fail(409, "This vendor already has a pending claim or is verified.");
    }

    const contactPerson = String(body.contact_person || "").trim();
    const phone = String(body.phone || "").trim();
    if (!contactPerson || !phone) {
      fail(400, "Contact person and phone are required to submit a claim.");
    }

    // Consent is never inferred from a claim: it requires an explicit opt-in from the claimant.
    const whatsappOptIn = body.whatsapp_opt_in === true;
    const targetOrgId = v.org_id || user.org_id;
    const updated = await sqlOne<any>(
      `update vendors
       set org_id = $1,
           contact_person = $2,
           phone = $3,
           whatsapp_opt_in = $4,
           verification_status = 'pending',
           claimed_by_user_id = $5,
           claimed_at = now(),
           updated_at = now()
       where id = $6
         and (org_id is null or org_id = $7)
         and is_verified = false
         and verification_status not in ('pending', 'verified')
       returning id, org_id, verification_status, whatsapp_opt_in`,
      [targetOrgId, contactPerson, phone, whatsappOptIn, user.id, id, user.org_id]
    );
    if (!updated) {
      fail(409, "Vendor claim conflict: profile was already claimed or is pending review.");
    }

    if (String(v.phone || "") !== phone) await invalidateVendorContactProofs(id);
    const verifId = newId("vvr");
    await sql(
      `insert into vendor_verifications (
         id, vendor_id, status, document_type, document_url, requested_by, reviewer_notes, created_at, updated_at
       ) values ($1, $2, 'pending', $3, $4, $5, $6, now(), now())`,
      [
        verifId,
        id,
        String(body.document_type || "profile_claim").trim(),
        body.document_url ? String(body.document_url).trim() : null,
        user.id,
        String(body.notes || "Directory profile ownership claim submitted.").trim(),
      ]
    );

    await audit("VENDOR_CLAIM_SUBMITTED", "vendor", id, {
      orgId: user.org_id,
      userId: user.id,
      details: { verification_id: verifId, whatsapp_opt_in: whatsappOptIn },
    });
    return json({
      status: "success",
      message: "Vendor claim submitted for administrative verification.",
      vendor_id: updated.id,
      verification_id: verifId,
      org_id: updated.org_id,
      verification_status: updated.verification_status,
      whatsapp_opt_in: updated.whatsapp_opt_in,
    });
  });
}

async function submitVendorVerification(user: SessionUser, vendorId: string, body: any) {
  const v = await sqlOne<any>(`select id, org_id from vendors where id = $1`, [vendorId]);
  if (!v) fail(404, "Vendor not found");
  const isAdmin = user.role === "admin";
  const isOwner = Boolean(v.org_id && v.org_id === user.org_id && isVendor(user));
  if (!isAdmin && !isOwner) {
    fail(403, "Only the owning supplier organisation or an administrator may submit verification documents.");
  }
  const docType = String(body.document_type || "").trim();
  const docUrl = String(body.document_url || "").trim();
  if (!docType || !docUrl) fail(400, "document_type and document_url are required");

  const verifId = newId("vvr");
  await sql(
    `insert into vendor_verifications (
       id, vendor_id, status, document_type, document_url, requested_by, reviewer_notes, created_at, updated_at
     ) values ($1, $2, 'pending', $3, $4, $5, $6, now(), now())`,
    [verifId, vendorId, docType, docUrl, user.id, body.notes ? String(body.notes).trim() : null]
  );
  await sql(`update vendors set verification_status = 'pending', updated_at = now() where id = $1`, [vendorId]);
  await audit("VENDOR_VERIFICATION_DOC_SUBMITTED", "vendor", vendorId, { orgId: user.org_id, userId: user.id });
  const submittedVerif = await sqlOne<any>(
    `select id, status, document_type, reviewer_notes, created_at from vendor_verifications where id = $1`,
    [verifId]
  ).catch(() => null);
  return json({
    status: "success",
    verification_id: verifId,
    verification_status: "pending",
    latest_verification: submittedVerif
      ? {
          id: submittedVerif.id,
          status: submittedVerif.status,
          document_type: submittedVerif.document_type,
          reviewer_notes: submittedVerif.reviewer_notes || null,
          created_at: iso(submittedVerif.created_at),
        }
      : null,
  });
}

/* --------------------- Vendor Self-Service Listings ---------------- */

const ALLOWED_LISTING_AVAILABILITY = new Set(["in_stock", "made_to_order", "limited", "out_of_stock"]);

function parseListingLocations(raw: any): string[] {
  if (!raw) return [];
  if (Array.isArray(raw)) return raw.map((x) => String(x || "").trim()).filter(Boolean);
  try {
    const parsed = JSON.parse(String(raw));
    if (Array.isArray(parsed)) return parsed.map((x) => String(x || "").trim()).filter(Boolean);
  } catch {}
  return String(raw)
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);
}

function serializeProductListing(r: any) {
  const paise = r.unit_price_paise !== null && r.unit_price_paise !== undefined ? num(r.unit_price_paise) : null;
  return {
    id: r.id,
    vendor_id: r.vendor_id,
    vendor_name: r.vendor_name || null,
    vendor_town: r.vendor_town || null,
    vendor_is_verified: r.vendor_is_verified !== undefined ? Boolean(r.vendor_is_verified) : null,
    material_id: r.material_id || null,
    material_code: r.material_code || null,
    material_name: r.material_name || null,
    product_name: r.product_name,
    brand: r.brand || null,
    specification: r.specification || null,
    unit: r.unit,
    unit_price_paise: paise,
    unit_price_inr: paise !== null ? money(paise) : null,
    gst_rate_bps: r.gst_rate_bps !== null && r.gst_rate_bps !== undefined ? num(r.gst_rate_bps) : null,
    gst_included: Boolean(r.gst_included),
    availability_status: r.availability_status,
    min_order_qty: r.min_order_qty !== null && r.min_order_qty !== undefined ? num(r.min_order_qty) : null,
    delivery_locations: parseListingLocations(r.delivery_locations),
    listing_status: r.listing_status,
    is_active: Boolean(r.is_active),
    reviewed_by: r.reviewed_by || null,
    reviewed_at: iso(r.reviewed_at),
    review_notes: r.review_notes || null,
    import_batch_id: r.import_batch_id || null,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}

async function listMyProductListings(req: NextRequest, user: SessionUser) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can manage product listings");
  const vendor = await resolveVendorForUser(user);
  const url = new URL(req.url);
  const activeOnly = url.searchParams.get("active_only") === "true";
  const statusFilter = (url.searchParams.get("status") || "").trim();
  const params: any[] = [vendor.id];
  const where = ["vpl.vendor_id = $1"];
  if (activeOnly) where.push("vpl.is_active = true");
  if (["pending_review", "approved", "rejected"].includes(statusFilter)) {
    params.push(statusFilter);
    where.push(`vpl.listing_status = $${params.length}`);
  }
  const rows = await sql<any>(
    `select vpl.*, m.name as material_name, m.material_code, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified
     from vendor_product_listings vpl
     left join materials m on m.id = vpl.material_id
     left join vendors v on v.id = vpl.vendor_id
     where ${where.join(" and ")}
     order by vpl.updated_at desc, vpl.created_at desc`,
    params
  );
  return json(rows.map(serializeProductListing));
}

async function createMyProductListing(user: SessionUser, body: any) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can add product listings");
  const vendor = await resolveVendorForUser(user);
  const productName = String(body.product_name || "").trim();
  if (!productName) fail(400, "product_name is required");
  const unit = String(body.unit || "Unit").trim() || "Unit";
  const avail = String(body.availability_status || "in_stock").trim().toLowerCase();
  if (!ALLOWED_LISTING_AVAILABILITY.has(avail)) {
    fail(400, "Invalid availability_status");
  }
  const minQty = body.min_order_qty !== undefined && body.min_order_qty !== null ? Number(body.min_order_qty) : null;
  if (minQty !== null && (!Number.isFinite(minQty) || minQty < 1)) fail(400, "min_order_qty must be at least 1");

  let pricePaise: number | null = null;
  if (body.unit_price_paise !== undefined && body.unit_price_paise !== null) {
    pricePaise = Math.round(Number(body.unit_price_paise));
    if (!Number.isFinite(pricePaise) || pricePaise < 0) fail(400, "unit_price_paise cannot be negative");
  } else if (body.unit_price_inr !== undefined && body.unit_price_inr !== null && body.unit_price_inr !== "") {
    pricePaise = Math.round(Number(body.unit_price_inr) * 100);
    if (!Number.isFinite(pricePaise) || pricePaise < 0) fail(400, "unit_price_inr cannot be negative");
  }

  let gstBps: number | null = null;
  if (body.gst_rate_bps !== undefined && body.gst_rate_bps !== null && body.gst_rate_bps !== "") {
    gstBps = Math.round(Number(body.gst_rate_bps));
    if (!Number.isFinite(gstBps) || gstBps < 0 || gstBps > 2800) fail(400, "gst_rate_bps must be between 0 and 2800");
  }

  let mat: any = null;
  if (body.material_id && String(body.material_id).trim()) {
    const mid = String(body.material_id).trim();
    mat = await sqlOne<any>(`select id, name, material_code from materials where id = $1 or material_code = $1`, [mid]);
    if (!mat) fail(400, "Referenced material_id was not found in platform catalogue");
  }

  const locs = parseListingLocations(body.delivery_locations);
  const id = newId("vpl");
  const inserted = await sqlOne<any>(
    `insert into vendor_product_listings (
       id, vendor_id, material_id, product_name, brand, specification, unit,
       unit_price_paise, gst_rate_bps, gst_included, availability_status,
       min_order_qty, delivery_locations, listing_status, is_active, created_at, updated_at
     ) values (
       $1, $2, $3, $4, $5, $6, $7,
       $8, $9, $10, $11,
       $12, $13, 'pending_review', true, now(), now()
     ) returning *`,
    [
      id,
      vendor.id,
      mat ? mat.id : null,
      productName,
      body.brand ? String(body.brand).trim() || null : null,
      body.specification ? String(body.specification).trim() || null : null,
      unit,
      pricePaise,
      gstBps,
      Boolean(body.gst_included),
      avail,
      minQty,
      locs.length > 0 ? JSON.stringify(locs) : null,
    ]
  );

  await audit("VENDOR_LISTING_CREATED", "vendor_product_listing", id, { orgId: user.org_id, userId: user.id, details: { vendor_id: vendor.id } });
  return json(
    serializeProductListing({
      ...inserted,
      material_name: mat?.name || null,
      material_code: mat?.material_code || null,
      vendor_name: vendor.name,
      vendor_town: vendor.town,
      vendor_is_verified: vendor.is_verified,
    })
  );
}

async function updateMyProductListing(user: SessionUser, listingId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can edit product listings");
  const vendor = await resolveVendorForUser(user);
  const existing = await sqlOne<any>(`select * from vendor_product_listings where id = $1`, [listingId]);
  if (!existing) fail(404, "Product listing not found");
  if (existing.vendor_id !== vendor.id && user.role !== "admin") {
    fail(403, "Not authorized to edit another vendor's listing");
  }

  let materialId = existing.material_id;
  let coreChanged = false;
  if (body.material_id !== undefined) {
    const mid = String(body.material_id || "").trim();
    if (mid) {
      const mat = await sqlOne<any>(`select id from materials where id = $1 or material_code = $1`, [mid]);
      if (!mat) fail(400, "Referenced material_id was not found");
      if (materialId !== mat.id) coreChanged = true;
      materialId = mat.id;
    } else {
      if (materialId !== null) coreChanged = true;
      materialId = null;
    }
  }

  const productName = body.product_name !== undefined ? String(body.product_name || "").trim() : existing.product_name;
  if (!productName) fail(400, "product_name cannot be empty");
  if (productName !== existing.product_name) coreChanged = true;

  const brand = body.brand !== undefined ? (String(body.brand || "").trim() || null) : existing.brand;
  if (brand !== existing.brand) coreChanged = true;

  const specification = body.specification !== undefined ? (String(body.specification || "").trim() || null) : existing.specification;
  if (specification !== existing.specification) coreChanged = true;

  const unit = body.unit !== undefined && String(body.unit || "").trim() ? String(body.unit).trim() : existing.unit;
  if (unit !== existing.unit) coreChanged = true;

  let pricePaise = existing.unit_price_paise;
  if (body.unit_price_paise !== undefined && body.unit_price_paise !== null) {
    pricePaise = Math.round(Number(body.unit_price_paise));
    if (!Number.isFinite(pricePaise) || pricePaise < 0) fail(400, "unit_price_paise cannot be negative");
    if (pricePaise !== existing.unit_price_paise) coreChanged = true;
  } else if (body.unit_price_inr !== undefined && body.unit_price_inr !== null && body.unit_price_inr !== "") {
    pricePaise = Math.round(Number(body.unit_price_inr) * 100);
    if (!Number.isFinite(pricePaise) || pricePaise < 0) fail(400, "unit_price_inr cannot be negative");
    if (pricePaise !== existing.unit_price_paise) coreChanged = true;
  }

  let gstBps = existing.gst_rate_bps;
  if (body.gst_rate_bps !== undefined) {
    gstBps = body.gst_rate_bps === null || body.gst_rate_bps === "" ? null : Math.round(Number(body.gst_rate_bps));
    if (gstBps !== null && (!Number.isFinite(gstBps) || gstBps < 0 || gstBps > 2800)) fail(400, "gst_rate_bps must be between 0 and 2800");
  }

  const gstIncluded = body.gst_included !== undefined ? Boolean(body.gst_included) : Boolean(existing.gst_included);
  const avail = body.availability_status !== undefined ? String(body.availability_status || "").trim().toLowerCase() : existing.availability_status;
  if (!ALLOWED_LISTING_AVAILABILITY.has(avail)) fail(400, "Invalid availability_status");

  const minQty = body.min_order_qty !== undefined
    ? (body.min_order_qty === null || body.min_order_qty === "" ? null : Number(body.min_order_qty))
    : existing.min_order_qty;
  if (minQty !== null && (!Number.isFinite(minQty) || minQty < 1)) fail(400, "min_order_qty must be at least 1");

  const deliveryLocations = body.delivery_locations !== undefined
    ? (parseListingLocations(body.delivery_locations).length > 0 ? JSON.stringify(parseListingLocations(body.delivery_locations)) : null)
    : existing.delivery_locations;

  const isActive = body.is_active !== undefined ? Boolean(body.is_active) : Boolean(existing.is_active);
  const nextStatus = coreChanged && existing.listing_status === "approved" ? "pending_review" : existing.listing_status;

  await sql(
    `update vendor_product_listings
     set material_id = $1, product_name = $2, brand = $3, specification = $4, unit = $5,
         unit_price_paise = $6, gst_rate_bps = $7, gst_included = $8, availability_status = $9,
         min_order_qty = $10, delivery_locations = $11, is_active = $12, listing_status = $13, updated_at = now()
     where id = $14`,
    [materialId, productName, brand, specification, unit, pricePaise, gstBps, gstIncluded, avail, minQty, deliveryLocations, isActive, nextStatus, listingId]
  );

  const row = await sqlOne<any>(
    `select vpl.*, m.name as material_name, m.material_code, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified
     from vendor_product_listings vpl
     left join materials m on m.id = vpl.material_id
     left join vendors v on v.id = vpl.vendor_id
     where vpl.id = $1`,
    [listingId]
  );
  await audit("VENDOR_LISTING_UPDATED", "vendor_product_listing", listingId, { orgId: user.org_id, userId: user.id });
  return json(serializeProductListing(row));
}

async function setMyProductListingActive(user: SessionUser, listingId: string, active: boolean) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can update product listings");
  const vendor = await resolveVendorForUser(user);
  const existing = await sqlOne<any>(`select id, vendor_id from vendor_product_listings where id = $1`, [listingId]);
  if (!existing) fail(404, "Product listing not found");
  if (existing.vendor_id !== vendor.id && user.role !== "admin") {
    fail(403, "Not authorized to modify another vendor's listing");
  }
  await sql(`update vendor_product_listings set is_active = $1, updated_at = now() where id = $2`, [active, listingId]);
  await audit(active ? "VENDOR_LISTING_ACTIVATED" : "VENDOR_LISTING_DEACTIVATED", "vendor_product_listing", listingId, { orgId: user.org_id, userId: user.id });
  return json({ status: "success", id: listingId, is_active: active });
}

async function listMyServiceListings(user: SessionUser) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can manage service listings");
  const vendor = await resolveVendorForUser(user);
  const rows = await sql<any>(
    `select vsm.*, s.name as service_name, s.service_code, s.pricing_unit
     from vendor_services vsm
     join services s on s.id = vsm.service_id
     where vsm.vendor_id = $1
     order by vsm.created_at desc`,
    [vendor.id]
  );
  return json(rows.map(serializeVendorService));
}

function serializeVendorService(row: any) {
  return {
    id: row.id,
    vendor_id: row.vendor_id,
    service_id: row.service_id,
    service_code: row.service_code || null,
    service_name: row.service_name || null,
    pricing_unit: row.service_unit || row.pricing_unit || null,
    service_area: row.service_area || null,
    mapping_status: row.mapping_status,
    mapping_source: row.mapping_source || null,
    is_active: !!row.is_active,
    notes: row.notes || null,
    created_at: iso(row.created_at),
    updated_at: iso(row.updated_at),
  };
}

async function createMyServiceListing(user: SessionUser, body: any) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can add service listings");
  const vendor = await resolveVendorForUser(user);
  const serviceId = String(body?.service_id || "").trim();
  if (!serviceId) fail(400, "service_id is required");
  const svc = await sqlOne<any>(`select * from services where id = $1`, [serviceId]);
  if (!svc) fail(400, "Referenced service_id was not found in the platform catalogue");
  const existing = await sqlOne<any>(
    `select * from vendor_services where vendor_id = $1 and service_id = $2`,
    [vendor.id, svc.id]
  );
  if (existing) {
    if (existing.is_active) fail(400, "This service is already listed");
    await sql(`update vendor_services set is_active = true, updated_at = now() where id = $1`, [existing.id]);
    return json(serializeVendorService({ ...existing, is_active: true, service_name: svc.name, service_code: svc.service_code, pricing_unit: svc.pricing_unit }));
  }
  const row = await sqlOne<any>(
    `insert into vendor_services (
       id, vendor_id, service_id, mapping_status, mapping_source, service_unit,
       service_area, is_active, notes, created_at, updated_at
     ) values ($1, $2, $3, 'candidate', 'vendor_declared', $4, $5, true, $6, now(), now())
     returning *`,
    [
      newId("vsm"),
      vendor.id,
      svc.id,
      body?.service_unit ? String(body.service_unit) : svc.pricing_unit,
      body?.service_area ? String(body.service_area) : null,
      body?.notes ? String(body.notes) : null,
    ]
  );
  await audit("VENDOR_SERVICE_LISTING_CREATED", "vendor_service_mapping", row.id, {
    orgId: user.org_id,
    userId: user.id,
    details: { vendor_id: vendor.id, service_id: svc.id },
  });
  return json(serializeVendorService({ ...row, service_name: svc.name, service_code: svc.service_code, pricing_unit: svc.pricing_unit }));
}

async function updateMyServiceListing(user: SessionUser, mappingId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can edit service listings");
  const vendor = await resolveVendorForUser(user);
  const existing = await sqlOne<any>(`select * from vendor_services where id = $1`, [mappingId]);
  if (!existing) fail(404, "Service listing not found");
  if (existing.vendor_id !== vendor.id && user.role !== "admin") {
    fail(403, "Not authorized to edit another vendor's service listing");
  }
  const sets: string[] = [];
  const params: any[] = [];
  const setField = (col: string, value: any) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (body?.service_unit !== undefined) setField("service_unit", String(body.service_unit || "").trim() || null);
  if (body?.service_area !== undefined) setField("service_area", String(body.service_area || "").trim() || null);
  if (body?.notes !== undefined) setField("notes", String(body.notes || "").trim() || null);
  if (body?.is_active !== undefined) setField("is_active", !!body.is_active);
  if (sets.length === 0) fail(400, "No supported fields supplied");
  params.push(mappingId);
  const row = await sqlOne<any>(
    `update vendor_services set ${sets.join(", ")}, updated_at = now() where id = $${params.length} returning *`,
    params
  );
  await audit("VENDOR_SERVICE_LISTING_UPDATED", "vendor_service_mapping", mappingId, {
    orgId: user.org_id,
    userId: user.id,
  });
  const svc = await sqlOne<any>(`select * from services where id = $1`, [row.service_id]);
  return json(serializeVendorService({ ...row, service_name: svc?.name, service_code: svc?.service_code, pricing_unit: svc?.pricing_unit }));
}

async function setMyServiceListingActive(user: SessionUser, mappingId: string, active: boolean) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can update service listings");
  const vendor = await resolveVendorForUser(user);
  const existing = await sqlOne<any>(`select id, vendor_id from vendor_services where id = $1`, [mappingId]);
  if (!existing) fail(404, "Service listing not found");
  if (existing.vendor_id !== vendor.id && user.role !== "admin") {
    fail(403, "Not authorized to modify another vendor's service listing");
  }
  await sql(`update vendor_services set is_active = $1, updated_at = now() where id = $2`, [active, mappingId]);
  await audit(
    active ? "VENDOR_SERVICE_LISTING_ACTIVATED" : "VENDOR_SERVICE_LISTING_DEACTIVATED",
    "vendor_service_mapping",
    mappingId,
    { orgId: user.org_id, userId: user.id }
  );
  return json({ status: "success", id: mappingId, is_active: active });
}

async function listPublicVendorListings(vendorId: string) {
  const v = await sqlOne<any>(`select id, is_verified, is_active, is_public_directory from vendors where id = $1`, [vendorId]);
  if (!v || !v.is_active || !v.is_public_directory) fail(404, "Vendor not found");
  if (!v.is_verified) return json([]);
  const rows = await sql<any>(
    `select vpl.*, m.name as material_name, m.material_code, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified
     from vendor_product_listings vpl
     left join materials m on m.id = vpl.material_id
     join vendors v on v.id = vpl.vendor_id
     where vpl.vendor_id = $1 and vpl.is_active = true and vpl.listing_status = 'approved'
     order by vpl.updated_at desc`,
    [vendorId]
  );
  return json(rows.map(serializePublicProductListing));
}

/* ------------------ Batch 3: Catalogue File Imports ---------------- */

function serializeImportRow(r: any) {
  let errs: string[] = [];
  if (r.validation_errors) {
    try {
      const parsed = JSON.parse(String(r.validation_errors));
      if (Array.isArray(parsed)) errs = parsed;
    } catch {
      errs = [String(r.validation_errors)];
    }
  }
  const paise = r.unit_price_paise !== null && r.unit_price_paise !== undefined ? num(r.unit_price_paise) : null;
  return {
    id: r.id,
    batch_id: r.batch_id,
    row_number: num(r.row_number),
    product_name: r.product_name || null,
    brand: r.brand || null,
    specification: r.specification || null,
    unit: r.unit || null,
    unit_price_paise: paise,
    unit_price_inr: paise !== null ? money(paise) : null,
    gst_rate_bps: r.gst_rate_bps !== null && r.gst_rate_bps !== undefined ? num(r.gst_rate_bps) : null,
    gst_included: Boolean(r.gst_included),
    availability_status: r.availability_status,
    min_order_qty: r.min_order_qty !== null && r.min_order_qty !== undefined ? num(r.min_order_qty) : null,
    delivery_locations: parseListingLocations(r.delivery_locations),
    suggested_material_id: r.suggested_material_id || null,
    suggested_material_name: r.suggested_material_name || null,
    match_confidence: r.match_confidence || "unmatched",
    duplicate_flag: Boolean(r.duplicate_flag),
    duplicate_reason: r.duplicate_reason || null,
    validation_errors: errs,
    row_status: r.row_status,
  };
}

function serializeImportBatch(b: any, rows?: any[]) {
  const out: any = {
    id: b.id,
    vendor_id: b.vendor_id,
    filename: b.filename,
    file_type: b.file_type,
    file_size_bytes: num(b.file_size_bytes),
    status: b.status,
    total_rows: num(b.total_rows),
    valid_rows: num(b.valid_rows),
    invalid_rows: num(b.invalid_rows),
    confirmed_rows: num(b.confirmed_rows),
    confirmed_at: iso(b.confirmed_at),
    error_summary: b.error_summary || null,
    created_at: iso(b.created_at),
    updated_at: iso(b.updated_at),
  };
  if (rows !== undefined) out.rows = rows.map(serializeImportRow);
  return out;
}

async function suggestImportMaterialMatch(productName: string, materialRef: string | null) {
  if (materialRef) {
    const exactRef = await sqlOne<any>(
      `select id, name from materials where id = $1 or material_code = $1 or lower(name) = lower($1) limit 1`,
      [materialRef]
    );
    if (exactRef) return { id: exactRef.id, name: exactRef.name, confidence: "exact" };
  }
  const pname = (productName || "").trim();
  if (!pname) return { id: null, name: null, confidence: "unmatched" };
  const exact = await sqlOne<any>(`select id, name from materials where lower(name) = lower($1) limit 1`, [pname]);
  if (exact) return { id: exact.id, name: exact.name, confidence: "exact" };
  const alias = await sqlOne<any>(
    `select m.id, m.name from material_aliases ma join materials m on m.id = ma.material_id where ma.alias_name ilike $1 limit 1`,
    [`%${pname.slice(0, 40)}%`]
  );
  if (alias) return { id: alias.id, name: alias.name, confidence: "fuzzy" };
  const tokens = pname.split(/\s+/).filter((w) => w.length >= 4);
  for (const tok of tokens.slice(0, 2)) {
    const fz = await sqlOne<any>(`select id, name from materials where name ilike $1 limit 1`, [`%${tok}%`]);
    if (fz) return { id: fz.id, name: fz.name, confidence: "fuzzy" };
  }
  return { id: null, name: null, confidence: "unmatched" };
}

async function recomputeImportBatchCounts(batchId: string) {
  const rows = await sql<any>(`select row_status from vendor_import_rows where batch_id = $1`, [batchId]);
  const total = rows.length;
  const valid = rows.filter((r) => r.row_status === "ready" || r.row_status === "published").length;
  const invalid = rows.filter((r) => r.row_status === "error").length;
  await sql(`update vendor_import_batches set total_rows = $1, valid_rows = $2, invalid_rows = $3, updated_at = now() where id = $4`, [total, valid, invalid, batchId]);
}

async function uploadMyCatalogImport(req: NextRequest, user: SessionUser) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can import catalogues");
  const vendor = await resolveVendorForUser(user);
  const ctype = (req.headers.get("content-type") || "").toLowerCase();
  let filename = "";
  let fileBuf: Buffer = Buffer.alloc(0);

  if (ctype.includes("multipart/form-data")) {
    const fd = await req.formData();
    const f = fd.get("file");
    if (!f || typeof (f as any).arrayBuffer !== "function") {
      fail(400, "Multipart 'file' upload field is required");
    }
    const fileObj = f as File;
    filename = fileObj.name || "";
    if (fileObj.size > MAX_IMPORT_BYTES) fail(413, `File exceeds maximum allowed size of ${MAX_IMPORT_BYTES / (1024 * 1024)} MB.`);
    fileBuf = Buffer.from(await fileObj.arrayBuffer());
  } else {
    const body = await req.json().catch(() => ({} as any));
    filename = String(body.filename || "").trim();
    const b64 = String(body.content_base64 || "").trim();
    if (!filename || !b64) fail(400, "Provide multipart file or JSON {filename, content_base64}");
    if (b64.length > Math.ceil((MAX_IMPORT_BYTES * 4) / 3) + 16) {
      fail(413, `File exceeds maximum allowed size of ${MAX_IMPORT_BYTES / (1024 * 1024)} MB.`);
    }
    fileBuf = Buffer.from(b64, "base64");
  }

  let ext = "";
  let rawRows: Record<string, string>[] = [];
  try {
    const parsed = parseUploadedCatalogFile(filename, fileBuf);
    ext = parsed.ext;
    rawRows = parsed.rows;
  } catch (err: any) {
    if (err instanceof CatalogImportError) fail(err.statusCode, err.message);
    throw err;
  }

  const existingListings = await sql<any>(
    `select product_name, brand from vendor_product_listings where vendor_id = $1 and is_active = true`,
    [vendor.id]
  );
  const existingKeys = new Set(existingListings.map((x) => `${String(x.product_name || "").trim().toLowerCase()}::${String(x.brand || "").trim().toLowerCase()}`));
  const seenFile = new Set<string>();

  const batchId = newId("vib");
  await sql(
    `insert into vendor_import_batches (
       id, vendor_id, uploaded_by_user_id, filename, file_type, file_size_bytes, status, total_rows, valid_rows, invalid_rows, confirmed_rows, created_at, updated_at
     ) values ($1, $2, $3, $4, $5, $6, 'preview', $7, 0, 0, 0, now(), now())`,
    [batchId, vendor.id, user.id, filename.slice(0, 255), ext, fileBuf.length, rawRows.length]
  );

  let validCnt = 0;
  let invalidCnt = 0;
  const savedRows: any[] = [];
  for (let i = 0; i < rawRows.length; i++) {
    const raw = rawRows[i];
    const { normalized, errors } = validateAndNormalizeImportRow(raw);
    const sug = await suggestImportMaterialMatch(normalized.product_name, normalized.material_ref);
    const key = `${normalized.product_name.toLowerCase()}::${(normalized.brand || "").toLowerCase()}`;
    let dupFlag = false;
    let dupReason: string | null = null;
    if (normalized.product_name) {
      if (existingKeys.has(key)) {
        dupFlag = true;
        dupReason = "Matches an existing active listing in your catalogue";
      } else if (seenFile.has(key)) {
        dupFlag = true;
        dupReason = "Duplicate row within this uploaded file";
      }
      seenFile.add(key);
    }

    const rowStatus = errors.length > 0 ? "error" : "ready";
    if (errors.length > 0) invalidCnt++;
    else validCnt++;

    const rowId = newId("vir");
    const row = await sqlOne<any>(
      `insert into vendor_import_rows (
         id, batch_id, row_number, raw_json, product_name, brand, specification, unit,
         unit_price_paise, gst_rate_bps, gst_included, availability_status, min_order_qty,
         delivery_locations, suggested_material_id, suggested_material_name, match_confidence,
         duplicate_flag, duplicate_reason, validation_errors, row_status, created_at, updated_at
       ) values (
         $1, $2, $3, $4, $5, $6, $7, $8,
         $9, $10, $11, $12, $13,
         $14, $15, $16, $17,
         $18, $19, $20, $21, now(), now()
       ) returning *`,
      [
        rowId, batchId, i + 1, JSON.stringify(raw), normalized.product_name || null, normalized.brand, normalized.specification, normalized.unit,
        normalized.unit_price_paise, normalized.gst_rate_bps, normalized.gst_included, normalized.availability_status, normalized.min_order_qty,
        normalized.delivery_locations, sug.id, sug.name, sug.confidence,
        dupFlag, dupReason, errors.length > 0 ? JSON.stringify(errors) : null, rowStatus,
      ]
    );
    savedRows.push(row);
  }

  const batch = await sqlOne<any>(
    `update vendor_import_batches set valid_rows = $1, invalid_rows = $2, updated_at = now() where id = $3 returning *`,
    [validCnt, invalidCnt, batchId]
  );
  await audit("VENDOR_CATALOG_IMPORT_PREVIEWED", "vendor_import_batch", batchId, { orgId: user.org_id, userId: user.id, details: { file_type: ext, total_rows: rawRows.length } });
  return json(serializeImportBatch(batch, savedRows));
}

async function listMyCatalogImports(user: SessionUser) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can view imports");
  const vendor = await resolveVendorForUser(user);
  const rows = await sql<any>(`select * from vendor_import_batches where vendor_id = $1 order by created_at desc`, [vendor.id]);
  return json(rows.map((b) => serializeImportBatch(b)));
}

async function getMyCatalogImportDetail(user: SessionUser, batchId: string) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can view import detail");
  const vendor = await resolveVendorForUser(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && user.role !== "admin") fail(403, "Not authorized to access another vendor's import batch");
  const rows = await sql<any>(`select * from vendor_import_rows where batch_id = $1 order by row_number asc`, [batchId]);
  return json(serializeImportBatch(batch, rows));
}

async function editMyCatalogImportRow(user: SessionUser, batchId: string, rowId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can edit import rows");
  const vendor = await resolveVendorForUser(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && user.role !== "admin") fail(403, "Not authorized");
  if (batch.status === "confirmed") fail(409, "Import batch is already confirmed");

  const row = await sqlOne<any>(`select * from vendor_import_rows where id = $1 and batch_id = $2`, [rowId, batchId]);
  if (!row) fail(404, "Import row not found");

  if (body.row_status === "rejected") {
    const rej = await sqlOne<any>(`update vendor_import_rows set row_status = 'rejected', updated_at = now() where id = $1 returning *`, [rowId]);
    await recomputeImportBatchCounts(batchId);
    return json(serializeImportRow(rej));
  }

  const mergedRaw = {
    product_name: body.product_name !== undefined ? body.product_name : (row.product_name || ""),
    brand: body.brand !== undefined ? body.brand : (row.brand || ""),
    specification: body.specification !== undefined ? body.specification : (row.specification || ""),
    unit: body.unit !== undefined ? body.unit : (row.unit || "Unit"),
    unit_price_inr: body.unit_price_inr !== undefined ? body.unit_price_inr : (body.unit_price_paise !== undefined ? Number(body.unit_price_paise) / 100 : (row.unit_price_paise != null ? num(row.unit_price_paise) / 100 : "")),
    gst_rate_bps: body.gst_rate_bps !== undefined ? body.gst_rate_bps : (row.gst_rate_bps != null ? num(row.gst_rate_bps) : ""),
    gst_included: body.gst_included !== undefined ? body.gst_included : Boolean(row.gst_included),
    availability_status: body.availability_status !== undefined ? body.availability_status : row.availability_status,
    min_order_qty: body.min_order_qty !== undefined ? body.min_order_qty : (row.min_order_qty != null ? num(row.min_order_qty) : ""),
    delivery_locations: body.delivery_locations !== undefined ? body.delivery_locations : parseListingLocations(row.delivery_locations),
  };
  const { normalized, errors } = validateAndNormalizeImportRow(mergedRaw);
  let sugId = row.suggested_material_id;
  let sugName = row.suggested_material_name;
  let conf = row.match_confidence;
  if (body.suggested_material_id !== undefined) {
    const mid = String(body.suggested_material_id || "").trim();
    if (mid) {
      const mat = await sqlOne<any>(`select id, name from materials where id = $1 or material_code = $1`, [mid]);
      if (!mat) fail(400, "Referenced suggested_material_id not found");
      sugId = mat.id;
      sugName = mat.name;
      conf = "exact";
    } else {
      sugId = null;
      sugName = null;
      conf = "unmatched";
    }
  }
  const rowStatus = errors.length > 0 ? "error" : "ready";
  const updated = await sqlOne<any>(
    `update vendor_import_rows
     set product_name = $1, brand = $2, specification = $3, unit = $4,
         unit_price_paise = $5, gst_rate_bps = $6, gst_included = $7,
         availability_status = $8, min_order_qty = $9, delivery_locations = $10,
         suggested_material_id = $11, suggested_material_name = $12, match_confidence = $13,
         validation_errors = $14, row_status = $15, updated_at = now()
     where id = $16 returning *`,
    [
      normalized.product_name || null, normalized.brand, normalized.specification, normalized.unit,
      normalized.unit_price_paise, normalized.gst_rate_bps, normalized.gst_included,
      normalized.availability_status, normalized.min_order_qty, normalized.delivery_locations,
      sugId, sugName, conf,
      errors.length > 0 ? JSON.stringify(errors) : null, rowStatus, rowId,
    ]
  );
  await recomputeImportBatchCounts(batchId);
  return json(serializeImportRow(updated));
}

async function confirmMyCatalogImport(user: SessionUser, batchId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin") fail(403, "Only supplier accounts can confirm imports");
  const vendor = await resolveVendorForUser(user);
  const batch = await sqlOne<any>(`select * from vendor_import_batches where id = $1`, [batchId]);
  if (!batch) fail(404, "Import batch not found");
  if (batch.vendor_id !== vendor.id && user.role !== "admin") fail(403, "Not authorized");
  if (batch.status === "confirmed") fail(409, "Import batch has already been confirmed");

  const allRows = await sql<any>(`select * from vendor_import_rows where batch_id = $1 order by row_number asc`, [batchId]);
  const selectedIds: string[] | null = Array.isArray(body?.selected_row_ids) ? body.selected_row_ids : null;
  const chosen = selectedIds !== null
    ? allRows.filter((r) => selectedIds.includes(r.id) && r.row_status !== "rejected")
    : allRows.filter((r) => r.row_status === "ready");

  const bad = chosen.filter((r) => r.row_status === "error" || !r.product_name);
  if (bad.length > 0) {
    fail(400, `Row(s) ${bad.map((b) => b.row_number).join(", ")} have validation errors. Fix or reject them before confirming.`);
  }
  if (chosen.length === 0) fail(400, "No valid rows selected for confirmation.");

  const createdIds: string[] = [];
  for (const r of chosen) {
    const lid = newId("vpl");
    await sql(
      `insert into vendor_product_listings (
         id, vendor_id, material_id, product_name, brand, specification, unit,
         unit_price_paise, gst_rate_bps, gst_included, availability_status, min_order_qty,
         delivery_locations, listing_status, is_active, import_batch_id, created_at, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, 'pending_review', true, $14, now(), now())`,
      [
        lid, vendor.id, r.suggested_material_id || null, r.product_name, r.brand || null,
        r.specification || null, r.unit || "Unit", r.unit_price_paise, r.gst_rate_bps,
        Boolean(r.gst_included), r.availability_status || "in_stock", r.min_order_qty,
        r.delivery_locations || null, batchId,
      ]
    );
    createdIds.push(lid);
    await sql(`update vendor_import_rows set row_status = 'published', updated_at = now() where id = $1`, [r.id]);
  }
  await sql(`update vendor_import_batches set status = 'confirmed', confirmed_rows = $1, confirmed_at = now(), updated_at = now() where id = $2`, [createdIds.length, batchId]);
  await recomputeImportBatchCounts(batchId);
  await audit("VENDOR_CATALOG_IMPORT_CONFIRMED", "vendor_import_batch", batchId, { orgId: user.org_id, userId: user.id, details: { confirmed_rows: createdIds.length } });
  return json({
    status: "success",
    batch_id: batchId,
    confirmed_rows: createdIds.length,
    created_listing_ids: createdIds,
    listing_status: "pending_review",
  });
}

/* ---------------------------- Catalogue ---------------------------- */

async function materialDetail(id: string) {
  const m = await sqlOne<any>(
    `select m.id, m.material_code, m.name, m.spec, m.grade_variant, m.unit,
            c.id as category_id, c.name as category_name,
            s.id as subcategory_id, s.name as subcategory_name
     from materials m
     left join material_categories c on c.id = m.category_id
     left join material_subcategories s on s.id = m.subcategory_id
     where m.id = $1 or m.material_code = $1`,
    [id]
  );
  if (!m) fail(404, "Material not found");
  const aliasRows = await sql<any>(`select alias_name, locale from material_aliases where material_id = $1 order by alias_name asc`, [m.id]);
  return json({
    id: m.id,
    material_code: m.material_code,
    name: m.name,
    spec: m.spec,
    grade_variant: m.grade_variant,
    unit: m.unit,
    aliases: aliasRows.map((a) => a.alias_name),
    category: { id: m.category_id, name: m.category_name },
    subcategory: { id: m.subcategory_id, name: m.subcategory_name },
    subcategory_name: m.subcategory_name,
  });
}

async function materialVendors(req: NextRequest, id: string) {
  const verifiedOnly = new URL(req.url).searchParams.get("verified_only") === "true";
  const m = await sqlOne<any>(
    `select m.id, m.name, m.spec,
            s.name as subcategory_name
     from materials m
     left join material_subcategories s on s.id = m.subcategory_id
     where m.id = $1 or m.material_code = $1`,
    [id]
  );
  if (!m) fail(404, "Material not found");

  const subcategory = String(m.subcategory_name || "").trim();
  const keywords = Array.from(
    new Set(
      (String(m.name || "").match(/[a-zA-Z0-9]+/g) || [])
        .map((w) => w.toLowerCase())
        .filter((w) => w.length >= 4 && !["unit", "standard", "grade", "with", "from", "size", "type"].includes(w))
    )
  ).slice(0, 5);

  const matched = new Map<string, { vendor: any; types: string[]; explanations: string[] }>();

  function addVendor(vendor: any, type: string, explanation: string) {
    if (!vendor || !vendor.is_active || !vendor.is_public_directory) return;
    const existing = matched.get(vendor.id);
    if (!existing) {
      matched.set(vendor.id, { vendor, types: [type], explanations: [explanation] });
    } else {
      if (!existing.types.includes(type)) existing.types.push(type);
      if (!existing.explanations.includes(explanation)) existing.explanations.push(explanation);
    }
  }

  const directRows = await sql<any>(
    `select v.*, vm.mapping_status from vendors v
     join vendor_materials vm on vm.vendor_id = v.id
     where vm.material_id = $1 and vm.is_active = true and vm.mapping_status <> 'rejected'
       and v.is_active = true and v.is_public_directory = true`,
    [m.id]
  );
  for (const v of directRows) addVendor(v, "material_match", "Direct material mapping");

  if (subcategory && subcategory !== "General") {
    const rows = await sql<any>(
      `select v.* from vendors v
       join vendor_categories vc on vc.vendor_id = v.id
       where v.is_active = true and v.is_public_directory = true and lower(vc.subcategory_name) = lower($1)`,
      [subcategory]
    );
    for (const v of rows) addVendor(v, "subcategory_match", `Matches catalogue subcategory '${subcategory}'`);

    const aliasRows = await sql<any>(
      `select v.* from vendors v
       join vendor_aliases a on a.vendor_id = v.id
       where v.is_active = true and v.is_public_directory = true
         and (lower(a.subcategory_name) = lower($1) or lower(a.alias_target) like lower($2))`,
      [subcategory, `%${subcategory}%`]
    );
    for (const v of aliasRows) addVendor(v, "alias_match", `Cross-referenced via catalog alias`);
  }

  if (keywords.length > 0) {
    const params: any[] = [];
    const conditions = keywords.map((kw) => {
      params.push(`%${kw}%`);
      return `v.products_summary ilike $${params.length}`;
    });
    const rows = await sql<any>(
      `select v.* from vendors v where v.is_active = true and v.is_public_directory = true and (${conditions.join(" or ")})`,
      params
    );
    for (const v of rows) {
      const hits = keywords.filter((kw) => String(v.products_summary || "").toLowerCase().includes(kw));
      if (hits.length > 0) {
        addVendor(v, "keyword_candidate", `Products summary mentions: ${hits.join(", ")}`);
      }
    }
  }

  function score(item: { vendor: any; types: string[] }) {
    let s = 0;
    if (item.types.includes("material_match")) s += 15;
    if (item.types.includes("subcategory_match")) s += 10;
    if (item.types.includes("alias_match")) s += 5;
    if (item.types.includes("keyword_candidate")) s += 2;
    if (item.vendor.is_verified) s += 1;
    return -s;
  }

  if (matched.size) {
    const proofs = await loadVendorContactProofs(Array.from(matched.keys()));
    for (const proof of proofs) {
      const item = matched.get(proof.id);
      if (item) Object.assign(item.vendor, proof);
    }
  }
  const vendors = Array.from(matched.values())
    .sort((a, b) => score(a) - score(b))
    .map((item) => ({
      ...serializePublicVendorMatch(item.vendor),
      match_type: item.types[0],
      match_types: item.types,
      match_explanation: item.explanations.join("; "),
    })).filter(v => !verifiedOnly || v.display_verified);

  const approvedListingsRows = await sql<any>(
    `select vpl.*, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified,
            m.name as material_name, m.material_code
     from vendor_product_listings vpl
     join vendors v on v.id = vpl.vendor_id
     left join materials m on m.id = vpl.material_id
     where vpl.material_id = $1
       and vpl.is_active = true
       and vpl.listing_status = 'approved'
       and v.is_active = true
       and v.is_verified = true
       and v.is_public_directory = true
     order by vpl.updated_at desc`,
    [m.id]
  ).catch(() => []);

  const verifiedCount = vendors.filter((v) => v.display_verified).length;
  return json({
    material_id: m.id,
    material_name: m.name,
    subcategory_name: subcategory,
    total_matched: vendors.length,
    verified_count: verifiedCount,
    candidate_count: vendors.length - verifiedCount,
    approved_listings: approvedListingsRows.map(serializePublicProductListing),
    vendors,
  });
}

async function materialApprovedListings(req: NextRequest, id: string) {
  const m = await sqlOne<any>(`select id, material_code, name from materials where id = $1 or material_code = $1`, [id]);
  if (!m) fail(404, "Material not found");
  const town = (new URL(req.url).searchParams.get("town") || "").trim().toLowerCase();
  const rows = await sql<any>(
    `select vpl.*, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified,
            m.name as material_name, m.material_code
     from vendor_product_listings vpl
     join vendors v on v.id = vpl.vendor_id
     left join materials m on m.id = vpl.material_id
     where vpl.material_id = $1
       and vpl.is_active = true
       and vpl.listing_status = 'approved'
       and v.is_active = true
       and v.is_verified = true
       and v.is_public_directory = true
     order by vpl.updated_at desc`,
    [m.id]
  );
  const filtered = rows
    .map(serializePublicProductListing)
    .filter((item) => !town || (item.vendor_town || "").toLowerCase().includes(town) || item.delivery_locations.some((loc) => loc.toLowerCase().includes(town)));
  return json({
    material_id: m.id,
    material_code: m.material_code,
    material_name: m.name,
    total: filtered.length,
    listings: filtered,
  });
}

/* ----------------------------- Projects ---------------------------- */

async function listProjects(user: SessionUser) {
  const isAdmin = user.role === "admin";
  const params: any[] = isAdmin ? [] : [user.org_id];
  const whereSql = isAdmin ? "" : "where p.org_id = $1";
  const rows = await sql<any>(
    `select p.*, o.name as org_name,
            (select count(*)::int from requirements r where r.project_id = p.id) as requirements_count,
            (select count(*)::int from purchase_orders po where po.project_id = p.id) as pos_count
     from projects p
     left join organizations o on o.id = p.org_id
     ${whereSql}
     order by p.created_at desc`,
    params
  );
  return json(
    rows.map((p) => ({
      id: p.id,
      name: p.name,
      project_code: p.project_code,
      org_name: p.org_name || null,
      site_address: p.site_address,
      town: p.town,
      pincode: p.pincode,
      budget_paise: num(p.budget_paise),
      budget_inr: money(p.budget_paise),
      status: p.status,
      requirements_count: num(p.requirements_count),
      pos_count: num(p.pos_count),
      created_at: iso(p.created_at),
    }))
  );
}

async function nextProjectCode(): Promise<string> {
  const prefix = yearPrefix("NB");
  const rows = await sql<any>(
    `select project_code from projects where project_code like $1`,
    [`${prefix}%`]
  );
  let max = 0;
  for (const row of rows) {
    const n = parseInt(String(row.project_code).split("-").pop() || "0", 10);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

async function createProject(user: SessionUser, body: any) {
  const name = String(body.name || "").trim();
  const siteAddress = String(body.site_address || "").trim();
  if (!name || !siteAddress) fail(400, "Project name and site address are required.");

  let budgetPaise = 0;
  if (body.budget_paise !== undefined && body.budget_paise !== null && body.budget_paise !== "") {
    budgetPaise = Math.round(num(body.budget_paise));
  } else if (body.budget_inr !== undefined && body.budget_inr !== null && body.budget_inr !== "") {
    budgetPaise = Math.round(num(body.budget_inr) * 100);
  }

  const providedCode = body.project_code ? String(body.project_code).trim() : "";
  let created: any = null;

  for (let attempt = 0; attempt < 5; attempt++) {
    const code = providedCode && attempt === 0 ? providedCode : await nextProjectCode();
    try {
      created = await sqlOne<any>(
        `insert into projects (id, org_id, name, project_code, site_address, town, pincode, budget_paise, status, created_at, updated_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8, 'active', now(), now())
         returning *`,
        [
          newId("prj"),
          user.org_id,
          name,
          code,
          siteAddress,
          String(body.town || "Nagercoil").trim(),
          String(body.pincode || "629001").trim(),
          budgetPaise,
        ]
      );
      break;
    } catch (error: any) {
      if (providedCode) fail(400, "Project code already exists");
      if (attempt === 4) throw error;
    }
  }

  await audit("PROJECT_CREATED", "project", created.id, { orgId: user.org_id, userId: user.id });
  return json({
    id: created.id,
    name: created.name,
    project_code: created.project_code,
    town: created.town,
    pincode: created.pincode,
    status: created.status,
  });
}

async function projectDetail(user: SessionUser, id: string) {
  const isAdmin = user.role === "admin";
  const p = isAdmin
    ? await sqlOne<any>(`select * from projects where id = $1`, [id])
    : await sqlOne<any>(`select * from projects where id = $1 and org_id = $2`, [id, user.org_id]);
  if (!p) fail(404, "Project not found or not accessible");

  const requirements = await sql<any>(
    `select r.id, r.title, r.status, r.source, r.delivery_date,
            (select count(*)::int from requirement_line_items rli where rli.requirement_id = r.id) as items_count
     from requirements r where r.project_id = $1 order by r.created_at desc`,
    [p.id]
  );
  const pos = await sql<any>(
    `select po.id, po.po_number, po.total_paise, po.status, v.name as vendor_name
     from purchase_orders po left join vendors v on v.id = po.vendor_id
     where po.project_id = $1`,
    [p.id]
  );

  return json({
    id: p.id,
    name: p.name,
    project_code: p.project_code,
    site_address: p.site_address,
    town: p.town,
    pincode: p.pincode,
    budget_paise: num(p.budget_paise),
    budget_inr: money(p.budget_paise),
    status: p.status,
    created_at: iso(p.created_at),
    requirements: requirements.map((r) => ({
      id: r.id,
      title: r.title,
      status: r.status,
      source: r.source,
      delivery_date: iso(r.delivery_date),
      items_count: num(r.items_count),
    })),
    rfqs: [],
    purchase_orders: pos.map((po) => ({
      id: po.id,
      po_number: po.po_number,
      total_inr: money(po.total_paise),
      status: po.status,
      vendor_name: po.vendor_name || "Supplier",
    })),
  });
}

async function updateProject(user: SessionUser, id: string, body: any) {
  const p = await sqlOne<any>(
    `select * from projects where id = $1 and org_id = $2`,
    [id, user.org_id]
  );
  if (!p) fail(404, "Project not found or not accessible");

  const params: any[] = [];
  const sets: string[] = [];
  for (const key of ["name", "site_address", "town", "pincode", "status"]) {
    if (body[key] !== undefined && body[key] !== null) {
      params.push(String(body[key]).trim());
      sets.push(`${key} = $${params.length}`);
    }
  }
  if (body.budget_inr !== undefined && body.budget_inr !== null) {
    params.push(Math.round(num(body.budget_inr) * 100));
    sets.push(`budget_paise = $${params.length}`);
  } else if (body.budget_paise !== undefined && body.budget_paise !== null) {
    params.push(Math.round(num(body.budget_paise)));
    sets.push(`budget_paise = $${params.length}`);
  }
  if (sets.length === 0) return json({ id: p.id, name: p.name, project_code: p.project_code, status: p.status });
  sets.push("updated_at = now()");
  params.push(id);
  const updated = await sqlOne<any>(
    `update projects set ${sets.join(", ")} where id = $${params.length} returning *`,
    params
  );
  await audit("PROJECT_UPDATED", "project", id, { orgId: user.org_id, userId: user.id });
  return json({
    id: updated.id,
    name: updated.name,
    project_code: updated.project_code,
    status: updated.status,
    budget_paise: num(updated.budget_paise),
    budget_inr: money(updated.budget_paise),
  });
}

/* --------------------------- Requirements -------------------------- */

async function resolveProject(user: SessionUser, projectId: string | undefined, deliveryAddress: string) {
  if (projectId && projectId.trim()) {
    const project =
      user.role === "admin"
        ? await sqlOne<any>(`select id from projects where id = $1`, [projectId.trim()])
        : await sqlOne<any>(`select id from projects where id = $1 and org_id = $2`, [projectId.trim(), user.org_id]);
    if (!project) fail(404, "Project not found or owned by your organization");
    return project.id;
  }

  let direct = await sqlOne<any>(
    `select id from projects where org_id = $1 and project_code like 'PRJ-DIRECT%' limit 1`,
    [user.org_id]
  );
  if (!direct) {
    const id = newId("prj");
    const suffix = user.org_id.replace(/[^a-zA-Z0-9]/g, "").slice(-8).toUpperCase() || "ORG";
    const directCode = `PRJ-DIRECT-${suffix}`;
    direct = await sqlOne<any>(
      `insert into projects (id, org_id, name, project_code, site_address, town, pincode, budget_paise, status, created_at, updated_at)
       values ($1, $2, 'Direct Requisitions (No Project)', $3, $4, 'Nagercoil', '629001', 0, 'active', now(), now())
       returning id`,
      [id, user.org_id, directCode, deliveryAddress || "India"]
    );
  }
  return direct.id;
}

async function ensureRfqForRequirement(
  requirement: any,
  lineItems: any[],
  opts?: { eligibilityMode?: string; eligibilityLocation?: string | null; submissionDeadline?: string | null; submissionTiming?: string }
) {
  const existingRfq = await sqlOne<any>(
    `select * from rfqs where requirement_id = $1 order by created_at desc limit 1`,
    [requirement.id]
  );
  if (existingRfq) return existingRfq;

  if (!lineItems || lineItems.length === 0) return null;

  const title =
    lineItems.length > 1
      ? `RFQ: ${requirement.title} (${lineItems.length} items)`
      : `RFQ: ${requirement.title || lineItems[0].material_name}`;
  const eligibilityMode = opts?.eligibilityMode === "all_eligible" ? "all_eligible" : "invite_only";
  const eligibilityLocation = opts?.eligibilityLocation || null;

  let rfq: any = null;
  for (let attempt = 0; attempt < 5; attempt++) {
    const rfqNumber = await nextSequential(yearPrefix("RFQ-NGL"), "rfqs", "rfq_number");
    try {
      rfq = await sqlOne<any>(
        `insert into rfqs (id, org_id, requirement_id, rfq_number, title, status, submission_deadline, delivery_address, instructions, eligibility_mode, eligibility_location, created_at, updated_at, submission_closes_at)
         values ($1, $2, $3, $4, $5, 'open', $6, $7, $8, $9, $10, now(), now(),
           case when $11::text = '48' then now() + interval '48 hours' else nullif($11::text, '')::timestamptz end)
         returning *`,
        [
          newId("rfq"),
          requirement.org_id,
          requirement.id,
          rfqNumber,
          title,
          opts?.submissionDeadline || null,
          requirement.delivery_address || null,
          requirement.instructions || "Please submit your unit rate, GST %, delivery charges, and expected delivery timeline.",
          eligibilityMode,
          eligibilityLocation,
          opts?.submissionTiming || "",
        ]
      );
      break;
    } catch (error: any) {
      if (isUniqueViolation(error, ["rfq_number", "ix_rfqs_rfq_number"]) && attempt < 4) {
        continue;
      }
      throw error;
    }
  }

  for (let offset = 0; offset < lineItems.length; offset += 250) {
    const batch = lineItems.slice(offset, offset + 250);
    const itemArgs: any[] = [];
    const itemValues = batch.map(item => `(${inClause([newId("rli"), rfq.id, item.id], itemArgs)})`);
    await sql(
      `insert into rfq_line_items (id, rfq_id, requirement_line_item_id) values ${itemValues.join(", ")} on conflict do nothing`, itemArgs
    );
    const claimArgs: any[] = [];
    const claimValues = batch.map(item => `(${inClause([item.id, rfq.id], claimArgs)}, now())`);
    await sql(
      `insert into active_rfq_line_item_claims (requirement_line_item_id, rfq_id, created_at) values ${claimValues.join(", ")} on conflict do nothing`, claimArgs
    );
  }

  await sql(
    `update requirements set status = 'rfq_created', updated_at = now() where id = $1 and status in ('draft', 'submitted')`,
    [requirement.id]
  );

  return rfq;
}

function validatedSubmissionTiming(body: any, deliveryDate: unknown): string {
  try {
    const exact = resolveRfqSubmissionClosesAt(body, deliveryDate);
    return body?.submission_closes_at ? exact : body?.submission_hours === 48 ? "48" : "";
  } catch (err: any) {
    return fail(400, err.message || "Invalid RFQ submission deadline.");
  }
}

async function createRequirement(user: SessionUser, body: any) {
  const title = String(body.title || "").trim();
  const deliveryAddress = String(body.delivery_address || "").trim();
  const items = Array.isArray(body.items) ? body.items : [];
  if (!title) fail(400, "Requirement title is required");
  if (!deliveryAddress) fail(400, "Delivery address is required");
  if (items.length === 0) fail(400, "Requirement must contain at least one material line item");

  const deliveryDate = body.delivery_date ? String(body.delivery_date) : null;
  const submissionTiming = validatedSubmissionTiming(body, deliveryDate);
  const projectId = await resolveProject(user, body.project_id, deliveryAddress);

  const eligibilityMode = body.eligibility_mode === "all_eligible" ? "all_eligible" : "invite_only";
  const eligibilityLocation = body.eligibility_location ? String(body.eligibility_location).trim() : null;
  const instructions = body.instructions ? String(body.instructions).trim() : null;

  const processed: any[] = [];
  const lookupCache = new Map<string, Promise<any>>();
  const lookup = <T,>(key: string, load: () => Promise<T>): Promise<T> => {
    let result = lookupCache.get(key);
    if (!result) { result = load(); lookupCache.set(key, result); }
    return result;
  };
  const processItem = async (item: any, i: number) => {
    const quantity = Number(item.quantity);
    const unit = String(item.unit || "").trim();
    if (!Number.isSafeInteger(quantity) || quantity <= 0) fail(400, `Line item #${i + 1} quantity must be greater than zero`);
    if (!unit) fail(400, `Line item #${i + 1} unit is required`);

    let materialName = String(item.material_name || "").trim();
    let subcategoryName = String(item.subcategory_name || "General").trim() || "General";
    let materialId = item.material_id ? String(item.material_id).trim() || null : null;
    let serviceId = item.service_id ? String(item.service_id).trim() || null : null;
    let serviceCategoryId = item.service_category_id ? String(item.service_category_id).trim() || null : null;
    let defaultKind = serviceCategoryId ? "service" : "material";

    let categoryId = item.category_id || null;
    let subcategoryId = item.subcategory_id || null;
    if (subcategoryId) {
      const sub = await lookup(`subcategory:${subcategoryId}`, () => sqlOne<any>("select category_id, name from material_subcategories where id = $1", [subcategoryId]));
      if (!sub || (categoryId && categoryId !== sub.category_id)) fail(400, "Check the selected subcategory.");
      categoryId = sub.category_id;
      subcategoryName = sub.name;
    } else if (categoryId && !await lookup(`category:${categoryId}`, () => sqlOne("select id from material_categories where id = $1", [categoryId]))) {
      fail(400, "Invalid material category.");
    }
    if (materialId && serviceId) fail(400, "Choose either a material or a service.");
    if (item.brand_id || item.product_id || item.product_variant_id || item.orderable_variant_id) {
      if (!materialId || (item.product_variant_id && !item.product_id) || (item.orderable_variant_id && !item.product_variant_id)) {
        fail(400, "Select a complete product path.");
      }
      const selectedMaterialId = materialId;
      const paths = await lookup(`products:${selectedMaterialId}`, () => verifiedProductPaths(selectedMaterialId));
      const path = paths.find(row => (!item.brand_id || row.brand_id === item.brand_id)
        && (!item.product_id || row.product_id === item.product_id)
        && (!item.product_variant_id || row.variant_id === item.product_variant_id)
        && (!item.orderable_variant_id || row.orderable_id === item.orderable_variant_id));
      if (!path) fail(400, "This product selection is unavailable for the material.");
      item.selected_product_label = item.product_id ? path.product_name : null;
      item.selected_variant_label = item.product_variant_id ? path.variant_name : null;
    }
    if (materialId) {
      const mat = await lookup(`material:${materialId}`, () => sqlOne<any>(
        `select m.id, m.name, m.category_id, m.subcategory_id, s.name as subcategory_name from materials m
         left join material_subcategories s on s.id = m.subcategory_id
         where m.id = $1 and m.is_active`,
        [materialId]
      ));
      if (!mat) fail(400, `Invalid material ID: '${materialId}' not found in catalogue`);
      if ((categoryId && categoryId !== mat.category_id) || (subcategoryId && subcategoryId !== mat.subcategory_id))
        fail(400, "Material does not match the selected category.");
      categoryId = mat.category_id;
      subcategoryId = mat.subcategory_id;
      if (!materialName) materialName = mat.name;
      if (subcategoryName === "General" && mat.subcategory_name) subcategoryName = mat.subcategory_name;
    }
    if (serviceId) {
      const svc = await lookup(`service:${serviceId}`, () => sqlOne<any>(
        `select s.id, s.name, s.service_category_id, s.provider_type, sc.name as category_name from services s
         left join service_categories sc on sc.id = s.service_category_id
         where s.id = $1 or s.service_code = $1`,
        [serviceId]
      ));
      if (!svc) fail(400, `Invalid service ID: '${serviceId}' not found in service catalogue`);
      serviceId = svc.id;
      if (!serviceCategoryId) serviceCategoryId = svc.service_category_id;
      defaultKind = svc.provider_type === "equipment_rental" ? "equipment" : "service";
      if (!materialName) materialName = svc.name;
      if (subcategoryName === "General" && svc.category_name) subcategoryName = svc.category_name;
    }

    const reqKind = ["material", "equipment_purchase", "spare_part", "service", "equipment", "labour"].includes(String(item.requirement_kind || "").toLowerCase())
      ? String(item.requirement_kind).toLowerCase()
      : defaultKind;

    if (!materialName) fail(400, `Line item #${i + 1} material or service name is required`);

    return {
      material_id: materialId, category_id: categoryId, subcategory_id: subcategoryId,
      service_id: serviceId,
      service_category_id: serviceCategoryId,
      requirement_kind: reqKind,
      material_name: materialName,
      subcategory_name: subcategoryName,
      quantity,
      unit,
      duration_text: item.duration_text ? String(item.duration_text).trim() : null,
      capacity_or_workers: item.capacity_or_workers ? String(item.capacity_or_workers).trim() : null,
      target_price_paise: item.target_price_paise ?? null,
      spec_notes: item.spec_notes ? String(item.spec_notes).trim() : null,
      brand_id: item.brand_id ? String(item.brand_id).trim() || null : null,
      product_id: item.product_id ? String(item.product_id).trim() || null : null,
      product_variant_id: item.product_variant_id ? String(item.product_variant_id).trim() || null : null,
      orderable_variant_id: item.orderable_variant_id ? String(item.orderable_variant_id).trim() || null : null,
      selected_product_label: item.selected_product_label ? String(item.selected_product_label).trim() || null : null,
      selected_variant_label: item.selected_variant_label ? String(item.selected_variant_label).trim() || null : null,
    };
  };
  for (let offset = 0; offset < items.length; offset += 6) {
    processed.push(...await Promise.all(items.slice(offset, offset + 6).map((item: any, i: number) => processItem(item, offset + i))));
  }

  const hasService = processed.some((p) => p.service_id || ["service", "labour", "equipment"].includes(p.requirement_kind));
  const hasMaterial = processed.some((p) => ["material", "equipment_purchase", "spare_part"].includes(p.requirement_kind));
  const reqType = body.requirement_type || (hasService && hasMaterial ? "mixed" : hasService ? "service" : "material");

  const contactName = builderBlankToNone(body.contact_name);
  if (contactName && contactName.length > 255) {
    fail(400, "Builder name is too long (max 255 characters).");
  }
  const contactPhone = builderBlankToNone(body.contact_phone);
  if (contactPhone) {
    const phoneDigits = contactPhone.replace(/\D/g, "");
    if (phoneDigits.length < 10 || phoneDigits.length > 15) {
      fail(400, "Enter a valid builder phone number.");
    }
  }

  // Commit requirement, all line items, RFQ, claims and audit as one unit.
  return withSqlTransaction(async () => {
    let requirement: any = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      const code = await nextSequential3(todayCode("REQ"), "requirements", "requirement_code");
      try {
        requirement = await sqlOne<any>(
          `insert into requirements
            (id, requirement_code, org_id, project_id, title, requirement_type, source, external_id, status, delivery_address, delivery_date, instructions, contact_name, contact_phone, created_by, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, 'portal', null, 'rfq_created', $7, $8, $9, $10, $11, $12, now(), now())
           returning *`,
          [newId("req"), code, user.org_id, projectId, title, reqType, deliveryAddress, deliveryDate, instructions, contactName, contactPhone, user.id]
        );
        break;
      } catch (error: any) {
        if (isUniqueViolation(error, ["requirement_code", "ix_requirements_requirement_code"]) && attempt < 4) {
          continue;
        }
        throw error;
      }
    }

    const insertedItems = processed.map(item => ({ id: newId("rli"), ...item }));
    for (let offset = 0; offset < insertedItems.length; offset += 250) {
      const args: any[] = [];
      const values = insertedItems.slice(offset, offset + 250).map(item => `(${inClause(
        [
          item.id,
          requirement.id,
          item.material_id,
          item.service_id,
          item.service_category_id,
          item.requirement_kind,
          item.material_name,
          item.subcategory_name,
          item.quantity,
          item.unit,
          item.duration_text,
          item.capacity_or_workers,
          item.target_price_paise,
          item.spec_notes,
          item.brand_id,
          item.product_id,
          item.product_variant_id,
          item.orderable_variant_id,
          item.selected_product_label,
          item.selected_variant_label,
          item.category_id, item.subcategory_id,
        ], args)})`);
      await sql(
        `insert into requirement_line_items
          (id, requirement_id, material_id, service_id, service_category_id, requirement_kind, material_name, subcategory_name, quantity, unit, duration_text, capacity_or_workers, target_price_paise, spec_notes, brand_id, product_id, product_variant_id, orderable_variant_id, selected_product_label, selected_variant_label, category_id, subcategory_id)
         values ${values.join(", ")}`, args
      );
    }

    // Automatically create RFQ & shareable vendor form link right on requirement submission
    const rfq = await ensureRfqForRequirement(requirement, insertedItems, {
      eligibilityMode, eligibilityLocation, submissionDeadline: body.submission_deadline || null, submissionTiming
    });

    await audit("REQUIREMENT_CREATED", "requirement", requirement.id, {
      orgId: user.org_id,
      userId: user.id,
      details: {
        requirement_code: requirement.requirement_code,
        items_count: processed.length,
        project_id: projectId,
        rfq_number: rfq?.rfq_number || null,
      },
    });

    return json({
      status: "success",
      id: requirement.id,
      requirement_id: requirement.id,
      requirement_code: requirement.requirement_code,
      requirement_type: requirement.requirement_type || reqType,
      eligibility_mode: rfq?.eligibility_mode || eligibilityMode,
      eligibility_location: rfq?.eligibility_location ?? eligibilityLocation,
      title: requirement.title,
      items_count: processed.length,
      rfq_id: rfq?.id || null,
      rfq_number: rfq?.rfq_number || null,
      ...collectionFields(rfq),
      vendor_form_path: rfq ? `/quote/${rfq.id}` : `/quote/${requirement.id}`,
    });
  });
}

async function listRequirements(user: SessionUser, projectId: string | null) {
  const isAdmin = user.role === "admin";
  const params: any[] = [];
  const where: string[] = [];
  if (!isAdmin) {
    params.push(user.org_id);
    where.push(`r.org_id = $${params.length}`);
  }
  if (projectId) {
    params.push(projectId);
    where.push(`r.project_id = $${params.length}`);
  }
  const whereSql = where.length ? `where ${where.join(" and ")}` : "";
  const rows = await sql<any>(
    `select r.*, p.name as project_name, p.project_code, o.name as org_name,
            (select count(*)::int from requirement_line_items rli where rli.requirement_id = r.id) as items_count,
            (select rfq.id from rfqs rfq where rfq.requirement_id = r.id order by rfq.created_at desc limit 1) as rfq_id,
            (select rfq.rfq_number from rfqs rfq where rfq.requirement_id = r.id order by rfq.created_at desc limit 1) as rfq_number,
            (select count(*)::int from quotes q join rfqs rfq on rfq.id = q.rfq_id where rfq.requirement_id = r.id) as quotes_count
     from requirements r
     left join projects p on p.id = r.project_id
     left join organizations o on o.id = r.org_id
     ${whereSql}
     order by r.created_at desc`,
    params
  );
  return json(
    rows.map((r) => ({
      id: r.id,
      requirement_code: r.requirement_code || r.id,
      project_id: r.project_id,
      project_name: r.project_name || "Unassigned Project",
      project_code: r.project_code || "",
      org_name: r.org_name || null,
      title: r.title,
      source: r.source,
      status: r.status,
      items_count: num(r.items_count),
      rfq_id: r.rfq_id || null,
      rfq_number: r.rfq_number || null,
      quotes_count: num(r.quotes_count),
      vendor_form_path: r.rfq_id ? `/quote/${r.rfq_id}` : `/quote/${r.id}`,
      delivery_address: r.delivery_address,
      contact_name: r.contact_name ?? null,
      contact_phone: r.contact_phone ?? null,
      delivery_date: iso(r.delivery_date),
      created_at: iso(r.created_at),
    }))
  );
}

async function requirementDetail(user: SessionUser, id: string) {
  if (isVendor(user)) fail(403, "Access denied");
  const isAdmin = user.role === "admin";
  let r = isAdmin
    ? await sqlOne<any>(
        `select r.*, p.name as project_name, p.project_code
         from requirements r left join projects p on p.id = r.project_id
         where r.id = $1`,
        [id]
      )
    : await sqlOne<any>(
        `select r.*, p.name as project_name, p.project_code
         from requirements r left join projects p on p.id = r.project_id
         where r.id = $1 and r.org_id = $2`,
        [id, user.org_id]
      );
  if (!r) {
    r = isAdmin
      ? await sqlOne<any>(
          `select r.*, p.name as project_name, p.project_code
           from requirements r left join projects p on p.id = r.project_id
           where r.requirement_code = $1`,
          [id]
        )
      : await sqlOne<any>(
          `select r.*, p.name as project_name, p.project_code
           from requirements r left join projects p on p.id = r.project_id
           where r.requirement_code = $1 and r.org_id = $2`,
          [id, user.org_id]
        );
  }
  if (!r) fail(404, "Requirement not found or not accessible");

  const items = await sql<any>(
    `select rli.*, rfq.id as active_rfq_id, rfq.rfq_number as active_rfq_number, rfq.title as active_rfq_title
     from requirement_line_items rli
     left join rfq_line_items rfi on rfi.requirement_line_item_id = rli.id
     left join rfqs rfq on rfq.id = rfi.rfq_id
     where rli.requirement_id = $1
     order by rli.id`,
    [r.id]
  );

  const rfq = await sqlOne<any>(
    `select id, rfq_number, status, created_at, collection_deadline, collection_original_deadline, submission_deadline, submission_closes_at
     from rfqs where requirement_id = $1 order by created_at desc limit 1`,
    [r.id]
  );
  const quotesCountRow = rfq
    ? await sqlOne<any>(`select count(*)::int as c from quotes where rfq_id = $1`, [rfq.id])
    : null;
  const invitations = rfq ? await fetchRfqInvitations(rfq.id) : [];

  return json({
    id: r.id,
    requirement_code: r.requirement_code || r.id,
    title: r.title,
    source: r.source,
    external_id: r.external_id,
    status: rfq && r.status === "submitted" ? "rfq_created" : r.status,
    project_id: r.project_id,
    project_name: r.project_name || "Unassigned Project",
    project_code: r.project_code || "",
    delivery_address: r.delivery_address,
    contact_name: r.contact_name ?? null,
    contact_phone: r.contact_phone ?? null,
    delivery_date: iso(r.delivery_date),
    created_at: iso(r.created_at),
    rfq_id: rfq?.id || null,
    rfq_number: rfq?.rfq_number || null,
    rfq_status: rfq?.status || null,
    ...collectionFields(rfq),
    quotes_count: num(quotesCountRow?.c),
    vendor_form_path: rfq ? `/quote/${rfq.id}` : `/quote/${r.id}`,
    invited_vendors: invitations,
    items: items.map((it) => ({
      id: it.id,
      material_id: it.material_id,
      service_id: it.service_id || null,
      service_category_id: it.service_category_id || null,
      requirement_kind: it.requirement_kind || "material",
      category_id: it.category_id, subcategory_id: it.subcategory_id,
      material_name: it.material_name,
      subcategory_name: it.subcategory_name,
      quantity: num(it.quantity),
      unit: it.unit,
      duration_text: it.duration_text || null,
      capacity_or_workers: it.capacity_or_workers || null,
      target_price_paise: it.target_price_paise === null ? null : num(it.target_price_paise),
      spec_notes: it.spec_notes,
      brand_id: it.brand_id || null,
      product_id: it.product_id || null,
      product_variant_id: it.product_variant_id || null,
      orderable_variant_id: it.orderable_variant_id || null,
      selected_product_label: it.selected_product_label || null,
      selected_variant_label: it.selected_variant_label || null,
      active_rfq_id: it.active_rfq_id || rfq?.id || null,
      active_rfq_number: it.active_rfq_number || rfq?.rfq_number || null,
      active_rfq_title: it.active_rfq_title || null,
      is_in_active_rfq: Boolean(it.active_rfq_id || rfq?.id),
    })),
  });
}

async function matchVendors(user: SessionUser, requirementId: string, body: any) {
  let requirement = await sqlOne<any>(
    `select id from requirements where id = $1 and org_id = $2`,
    [requirementId, user.org_id]
  );
  if (!requirement) {
    requirement = await sqlOne<any>(
      `select id from requirements where requirement_code = $1 and org_id = $2`,
      [requirementId, user.org_id]
    );
  }
  if (!requirement) fail(404, "Requirement not found or access denied");

  const lineItemIds: string[] = Array.isArray(body.line_item_ids) ? body.line_item_ids : [];
  if (lineItemIds.length === 0) fail(400, "At least one line item ID must be provided for matching");

  const params: any[] = [requirement.id];
  const placeholders = inClause(lineItemIds, params);
  const items = await sql<any>(
    `select * from requirement_line_items where requirement_id = $1 and id in (${placeholders})`,
    params
  );
  if (items.length !== lineItemIds.length) fail(400, "One or more line items were not found in this requirement");

  const subcats = new Set<string>();
  const keywords = new Set<string>();
  for (const item of items) {
    if (item.subcategory_name && item.subcategory_name !== "General") subcats.add(String(item.subcategory_name).trim());
    for (const w of String(item.material_name || "").match(/[a-zA-Z0-9]+/g) || []) {
      if (w.length >= 4 && !["unit", "standard", "grade", "with", "from", "size", "type"].includes(w.toLowerCase())) {
        keywords.add(w.toLowerCase());
      }
    }
  }

  const matched = new Map<string, { vendor: any; types: string[]; explanations: string[] }>();
  const add = (vendor: any, type: string, explanation: string) => {
    if (!vendor || !vendor.is_active || !vendor.is_public_directory) return;
    const existing = matched.get(vendor.id);
    if (!existing) matched.set(vendor.id, { vendor, types: [type], explanations: [explanation] });
    else {
      if (!existing.types.includes(type)) existing.types.push(type);
      if (!existing.explanations.includes(explanation)) existing.explanations.push(explanation);
    }
  };

  for (const item of items) {
    if (item.material_id) {
      const mRows = await sql<any>(
        `select v.*, vm.mapping_status from vendors v
         join vendor_materials vm on vm.vendor_id = v.id
         where vm.material_id = $1 and vm.is_active = true and vm.mapping_status <> 'rejected'
           and v.is_active = true and v.is_public_directory = true`,
        [item.material_id]
      );
      for (const v of mRows) add(v, "material_match", "Direct material mapping");
    }
    if (item.service_id) {
      const sRows = await sql<any>(
        `select v.*, vs.mapping_status from vendors v
         join vendor_services vs on vs.vendor_id = v.id
         where vs.service_id = $1 and vs.is_active = true and vs.mapping_status <> 'rejected'
           and v.is_active = true and v.is_public_directory = true`,
        [item.service_id]
      );
      for (const v of sRows) add(v, "service_match", "Direct service mapping");
    }
  }

  for (const subcat of subcats) {
    const rows = await sql<any>(
      `select v.* from vendors v join vendor_categories vc on vc.vendor_id = v.id
       where v.is_active = true and v.is_public_directory = true and lower(vc.subcategory_name) = lower($1)`,
      [subcat]
    );
    for (const v of rows) add(v, "subcategory_match", `Matches catalogue subcategory '${subcat}'`);

    const aliasRows = await sql<any>(
      `select v.* from vendors v join vendor_aliases a on a.vendor_id = v.id
       where v.is_active = true and v.is_public_directory = true
         and (lower(a.subcategory_name) = lower($1) or lower(a.alias_target) like lower($2))`,
      [subcat, `%${subcat}%`]
    );
    for (const v of aliasRows) add(v, "alias_match", `Cross-referenced via alias '${subcat}'`);
  }

  const kwList = Array.from(keywords).slice(0, 5);
  if (kwList.length > 0) {
    const params2: any[] = [];
    const conditions = kwList.map((kw) => {
      params2.push(`%${kw}%`);
      return `v.products_summary ilike $${params2.length}`;
    });
    const rows = await sql<any>(
      `select v.* from vendors v where v.is_active = true and v.is_public_directory = true and (${conditions.join(" or ")})`,
      params2
    );
    for (const v of rows) {
      const hits = kwList.filter((kw) => String(v.products_summary || "").toLowerCase().includes(kw));
      if (hits.length > 0) add(v, "keyword_candidate", `Products summary mentions: ${hits.join(", ")}`);
    }
  }

  const rank = (item: { vendor: any; types: string[] }) => {
    let s = 0;
    if (item.types.includes("material_match") || item.types.includes("service_match")) s += 12;
    if (item.types.includes("subcategory_match")) s += 10;
    if (item.types.includes("alias_match")) s += 5;
    if (item.types.includes("keyword_candidate")) s += 2;
    if (item.vendor.is_verified) s += 1;
    return -s;
  };

  for (const proof of await loadVendorContactProofs(Array.from(matched.keys()))) {
    const item = matched.get(proof.id);
    if (item) Object.assign(item.vendor, proof);
  }
  const vendors = Array.from(matched.values())
    .sort((a, b) => rank(a) - rank(b))
    .map((item) => ({
      ...serializePublicVendorMatch(item.vendor),
      match_type: item.types[0],
      match_types: item.types,
      match_explanation: item.explanations.join("; "),
    }));

  return json({
    requirement_id: requirement.id,
    line_item_ids: lineItemIds,
    matched_count: vendors.length,
    vendors,
  });
}

/* ------------------------------- RFQs ------------------------------ */

function vendorMatchesRfqLocation(vendor: any, targetLocation?: string | null, extraLocations: string[] = []): boolean {
  const loc = String(targetLocation || "").trim().toLowerCase();
  if (!loc) return true;
  const haystacks = [
    String(vendor?.town || "").trim().toLowerCase(),
    String(vendor?.district || "").trim().toLowerCase(),
    String(vendor?.address || "").trim().toLowerCase(),
    ...extraLocations.map((x) => String(x || "").trim().toLowerCase()),
  ].filter(Boolean);
  return haystacks.some((h) => h.includes(loc));
}

async function checkVendorEligibilityForRfq(rfqId: string, eligibilityLocation: string | null, vendor: any): Promise<{ ok: boolean; reason: string }> {
  if (!vendor || !vendor.is_active) {
    return { ok: false, reason: "Vendor profile is inactive." };
  }
  if (!vendor.is_verified) {
    return { ok: false, reason: "Your vendor account must be verified before quoting on eligible RFQs." };
  }
  const lineTargets = await sql<any>(
    `select rli.material_id, rli.service_id
     from rfq_line_items rfi
     join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1`,
    [rfqId]
  );
  const matIds = Array.from(new Set(lineTargets.map((x) => x.material_id).filter(Boolean)));
  const svcIds = Array.from(new Set(lineTargets.map((x) => x.service_id).filter(Boolean)));
  if (matIds.length === 0 && svcIds.length === 0) {
    return { ok: false, reason: "This RFQ contains custom items with no catalogue material/service match; explicit invitation is required." };
  }

  const matchedSources: string[] = [];
  const extraLocs: string[] = [];

  if (matIds.length > 0) {
    const p1: any[] = [vendor.id];
    const in1 = inClause(matIds, p1);
    const vmm = await sql<any>(
      `select id from vendor_materials where vendor_id = $1 and material_id in (${in1}) and is_active = true and mapping_status = 'verified'`,
      p1
    );
    if (vmm.length > 0) matchedSources.push("verified_material_mapping");

    const p2: any[] = [vendor.id];
    const in2 = inClause(matIds, p2);
    const vpl = await sql<any>(
      `select id, delivery_locations from vendor_product_listings where vendor_id = $1 and material_id in (${in2}) and is_active = true and listing_status = 'approved'`,
      p2
    );
    if (vpl.length > 0) {
      matchedSources.push("approved_product_listing");
      for (const pl of vpl) {
        let locs: any[] = [];
        if (Array.isArray(pl.delivery_locations)) {
          locs = pl.delivery_locations;
        } else if (typeof pl.delivery_locations === "string" && pl.delivery_locations.trim()) {
          try {
            const parsed = JSON.parse(pl.delivery_locations);
            if (Array.isArray(parsed)) locs = parsed;
          } catch {
            locs = pl.delivery_locations.split(",").map((x: string) => x.trim()).filter(Boolean);
          }
        }
        for (const l of locs) {
          if (l) extraLocs.push(String(l));
        }
      }
    }
  }

  if (svcIds.length > 0) {
    const p3: any[] = [vendor.id];
    const in3 = inClause(svcIds, p3);
    const vsm = await sql<any>(
      `select id, service_area from vendor_services where vendor_id = $1 and service_id in (${in3}) and is_active = true and mapping_status = 'verified'`,
      p3
    );
    if (vsm.length > 0) {
      matchedSources.push("verified_service_mapping");
      for (const sm of vsm) {
        if (sm.service_area) extraLocs.push(String(sm.service_area));
      }
    }
  }

  if (matchedSources.length === 0) {
    return {
      ok: false,
      reason: "Your vendor organisation has no approved product listing or verified material/service mapping matching this RFQ.",
    };
  }

  if (eligibilityLocation && !vendorMatchesRfqLocation(vendor, eligibilityLocation, extraLocs)) {
    return {
      ok: false,
      reason: `Your location/service coverage does not match this RFQ's location requirement (${eligibilityLocation}).`,
    };
  }

  return { ok: true, reason: matchedSources.join(",") };
}

async function listRfqs(user: SessionUser) {
  let rows: any[] = [];
  let myVendorId: string | null = null;
  const vendorCaller = isVendor(user);
  if (vendorCaller) {
    const myVendor = await findLinkedVendorForUser(user);
    if (!myVendor || myVendor.is_active === false || !myVendor.is_verified) {
      return json([]);
    }
    myVendorId = myVendor.id;
    const invitedRows = await sql<any>(
      `select r.*,
              req.requirement_code,
              p.name as project_name,
              inv.id as invitation_id,
              inv.status as my_invitation_status,
              inv.token_nonce as my_invite_nonce,
              inv.revoked_at as my_invite_revoked_at,
              inv.token_expires_at as my_invite_expires_at,
              'invited' as access_type,
              (select count(*)::int from rfq_line_items x where x.rfq_id = r.id) as line_items_count,
              1 as invites_count,
              (select count(*)::int from quotes x where x.rfq_id = r.id and x.vendor_id = $1) as quotes_count
       from rfqs r
       inner join rfq_vendor_invitations inv on inv.rfq_id = r.id and inv.vendor_id = $1
       left join requirements req on req.id = r.requirement_id
       left join projects p on p.id = req.project_id
       where r.status in ('issued','active','submitted','open')
         and coalesce(inv.status, 'invited') not in ('declined', 'revoked')
         and inv.revoked_at is null and (inv.token_expires_at is null or inv.token_expires_at > now())
       order by r.created_at desc`,
      [myVendorId]
    );
    const seenIds = new Set(invitedRows.map((x) => x.id));
    const broadcastRows = await sql<any>(
      `select r.*,
              req.requirement_code,
              p.name as project_name,
              'all_eligible' as access_type,
              (select count(*)::int from rfq_line_items x where x.rfq_id = r.id) as line_items_count,
              (select count(*)::int from rfq_vendor_invitations x where x.rfq_id = r.id) as invites_count,
              (select count(*)::int from quotes x where x.rfq_id = r.id and x.vendor_id = $1) as quotes_count
       from rfqs r
       left join requirements req on req.id = r.requirement_id
       left join projects p on p.id = req.project_id
       where r.status in ('issued','active','submitted','open')
         and coalesce(r.eligibility_mode, 'invite_only') = 'all_eligible'
       order by r.created_at desc`,
      [myVendorId]
    );
    rows = [...invitedRows];
    for (const br of broadcastRows) {
      if (seenIds.has(br.id)) continue;
      const decInv = await sqlOne<any>(
        `select id, status, revoked_at, token_expires_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2`,
        [br.id, myVendorId]
      );
      if (decInv && (decInv.revoked_at || (decInv.token_expires_at && Date.parse(decInv.token_expires_at) <= Date.now()) || ["declined", "revoked"].includes(String(decInv.status || "").toLowerCase()))) continue;
      const elig = await checkVendorEligibilityForRfq(br.id, br.eligibility_location || null, myVendor);
      if (elig.ok) {
        rows.push({ ...br, my_invitation_status: decInv?.status || "eligible" });
        seenIds.add(br.id);
      }
    }
  } else if (user.role === "admin") {
    rows = await sql<any>(
      `select r.*, req.requirement_code, p.name as project_name,
              (select count(*)::int from rfq_line_items x where x.rfq_id = r.id) as line_items_count,
              (select count(*)::int from rfq_vendor_invitations x where x.rfq_id = r.id) as invites_count,
              (select count(*)::int from quotes x where x.rfq_id = r.id) as quotes_count
       from rfqs r left join requirements req on req.id = r.requirement_id
       left join projects p on p.id = req.project_id
       order by r.created_at desc`
    );
  } else {
    rows = await sql<any>(
      `select r.*, req.requirement_code, p.name as project_name,
              (select count(*)::int from rfq_line_items x where x.rfq_id = r.id) as line_items_count,
              (select count(*)::int from rfq_vendor_invitations x where x.rfq_id = r.id) as invites_count,
              (select count(*)::int from quotes x where x.rfq_id = r.id) as quotes_count
       from rfqs r left join requirements req on req.id = r.requirement_id
       left join projects p on p.id = req.project_id
       where r.org_id = $1
       order by r.created_at desc`,
      [user.org_id]
    );
  }

  return json(
    rows.map((r) => ({
      id: r.id,
      rfq_number: r.rfq_number,
      title: r.title || `RFQ ${r.rfq_number}`,
      requirement_id: r.requirement_id,
      requirement_code: r.requirement_code || null,
      project_name: r.project_name || null,
      status: r.status,
      eligibility_mode: r.eligibility_mode || "invite_only",
      eligibility_location: r.eligibility_location || null,
      access_type: vendorCaller ? (r.access_type || "invited") : "owner",
      invitation_status: r.my_invitation_status || null,
      vendor_form_path:
        vendorCaller && myVendorId && (r.access_type || "invited") === "invited"
          ? invitationSignedPath(r.id, {
              vendor_id: myVendorId,
              invitation_id: r.invitation_id,
              token_nonce: r.my_invite_nonce,
              status: r.my_invitation_status,
              revoked_at: r.my_invite_revoked_at,
              token_expires_at: r.my_invite_expires_at,
            }) || `/quote/${r.id}`
          : `/quote/${r.id}`,
      line_items_count: num(r.line_items_count),
      invites_count: num(r.invites_count),
      quotes_count: num(r.quotes_count),
      ...collectionFields(r),
      submission_deadline: iso(r.submission_deadline),
      delivery_address: r.delivery_address,
      created_at: iso(r.created_at),
    }))
  );
}

async function rfqEligibleVendors(user: SessionUser, rfqId: string) {
  let rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [rfqId]);
  if (!rfq) rfq = await sqlOne<any>(`select * from rfqs where rfq_number = $1`, [rfqId]);
  if (!rfq) fail(404, "RFQ not found or access denied");
  if (user.role !== "admin" && rfq.org_id !== user.org_id) {
    fail(404, "RFQ not found or access denied");
  }

  const lineTargets = await sql<any>(
    `select rli.material_id, rli.service_id
     from rfq_line_items rfi
     join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1`,
    [rfq.id]
  );
  const matIds = Array.from(new Set(lineTargets.map((x) => x.material_id).filter(Boolean)));
  const svcIds = Array.from(new Set(lineTargets.map((x) => x.service_id).filter(Boolean)));
  const candidateIds = new Set<string>();

  if (matIds.length > 0) {
    const p1: any[] = [];
    const in1 = inClause(matIds, p1);
    const vmmRows = await sql<any>(
      `select distinct vendor_id from vendor_materials where material_id in (${in1}) and is_active = true and mapping_status = 'verified'`,
      p1
    );
    vmmRows.forEach((r) => candidateIds.add(r.vendor_id));
    const p2: any[] = [];
    const in2 = inClause(matIds, p2);
    const vplRows = await sql<any>(
      `select distinct vendor_id from vendor_product_listings where material_id in (${in2}) and is_active = true and listing_status = 'approved'`,
      p2
    );
    vplRows.forEach((r) => candidateIds.add(r.vendor_id));
  }
  if (svcIds.length > 0) {
    const p3: any[] = [];
    const in3 = inClause(svcIds, p3);
    const vsmRows = await sql<any>(
      `select distinct vendor_id from vendor_services where service_id in (${in3}) and is_active = true and mapping_status = 'verified'`,
      p3
    );
    vsmRows.forEach((r) => candidateIds.add(r.vendor_id));
  }

  const eligibleVendors: any[] = [];
  for (const vid of candidateIds) {
    const v = await sqlOne<any>(`select * from vendors where id = $1`, [vid]);
    if (!v || !v.is_active || !v.is_verified) continue;
    const chk = await checkVendorEligibilityForRfq(rfq.id, rfq.eligibility_location || null, v);
    if (chk.ok) {
      eligibleVendors.push({
        vendor_id: v.id,
        name: v.name,
        town: v.town,
        district: v.district,
        is_verified: Boolean(v.is_verified),
        match_source: chk.reason,
      });
    }
  }

  return json({
    rfq_id: rfq.id,
    rfq_number: rfq.rfq_number,
    eligibility_mode: rfq.eligibility_mode || "invite_only",
    eligibility_location: rfq.eligibility_location || null,
    eligible_count: eligibleVendors.length,
    eligible_vendors: eligibleVendors,
  });
}

async function rfqDetail(user: SessionUser, id: string) {
  let rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [id]);
  if (!rfq) rfq = await sqlOne<any>(`select * from rfqs where rfq_number = $1`, [id]);
  if (!rfq) fail(404, "RFQ not found or access denied");

  const vendorCaller = isVendor(user);
  let invitations: any[] = [];
  let quotesCountVal = 0;

  if (vendorCaller) {
    const myVendor = await findLinkedVendorForUser(user);
    if (!myVendor || myVendor.is_active === false || !myVendor.is_verified) {
      fail(403, "A verified vendor account is required to access RFQ details.");
    }
    const myInv = await sqlOne<any>(
      `select id, status, revoked_at, token_expires_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2`,
      [rfq.id, myVendor.id]
    );
    if (myInv && (myInv.revoked_at || String(myInv.status || "").toLowerCase() === "revoked")) {
      fail(403, "Access denied: your vendor invitation for this RFQ has been revoked.");
    }
    if (myInv && myInv.status === "declined") {
      fail(403, "Access denied: your vendor organisation declined this RFQ.");
    }
    if (myInv?.token_expires_at && new Date(myInv.token_expires_at).getTime() <= Date.now()) {
      fail(403, "Access denied: your vendor invitation for this RFQ has expired.");
    }
    if (!myInv) {
      const mode = String(rfq.eligibility_mode || "invite_only").toLowerCase();
      const openStatus = ["open", "issued", "active", "submitted"].includes(String(rfq.status || "").toLowerCase());
      if (mode !== "all_eligible" || !openStatus) {
        fail(403, "Access denied: your vendor organisation is not invited to this RFQ.");
      }
      const elig = await checkVendorEligibilityForRfq(rfq.id, rfq.eligibility_location || null, myVendor);
      if (!elig.ok) {
        fail(403, elig.reason);
      }
    }
    invitations = await fetchRfqInvitations(rfq.id, myVendor.id);
    const ownQuotes = await sqlOne<any>(
      `select count(*)::int as c from quotes where rfq_id = $1 and vendor_id = $2`,
      [rfq.id, myVendor.id]
    );
    quotesCountVal = num(ownQuotes?.c);
  } else {
    if (user.role !== "admin" && rfq.org_id !== user.org_id) {
      fail(404, "RFQ not found or access denied");
    }
    invitations = await fetchRfqInvitations(rfq.id);
    const allQuotes = await sqlOne<any>(`select count(*)::int as c from quotes where rfq_id = $1`, [rfq.id]);
    quotesCountVal = num(allQuotes?.c);
  }

  const req = await sqlOne<any>(
    `select r.*, p.name as project_name, p.project_code
     from requirements r left join projects p on p.id = r.project_id
     where r.id = $1`,
    [rfq.requirement_id]
  );

  const items = await sql<any>(
    `select rfi.id as rfq_line_item_id, rli.*
     from rfq_line_items rfi join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1`,
    [rfq.id]
  );

  const formatted = items.map((it) => ({
    rfq_line_item_id: it.rfq_line_item_id,
    requirement_line_item_id: it.id,
    material_id: it.material_id,
    service_id: it.service_id || null,
    service_category_id: it.service_category_id || null,
    requirement_kind: it.requirement_kind || (it.service_id ? "service" : "material"),
    duration_text: it.duration_text || null,
    capacity_or_workers: it.capacity_or_workers || null,
    material_name: it.material_name,
    subcategory_name: it.subcategory_name,
    quantity: num(it.quantity),
    unit: it.unit,
    target_price_paise: it.target_price_paise === null ? null : num(it.target_price_paise),
    spec_notes: it.spec_notes,
  }));

  return json({
    id: rfq.id,
    rfq_number: rfq.rfq_number,
    title: rfq.title || `RFQ ${rfq.rfq_number}`,
    status: rfq.status,
    eligibility_mode: rfq.eligibility_mode || "invite_only",
    eligibility_location: rfq.eligibility_location || null,
    requirement_id: rfq.requirement_id,
    requirement_code: req?.requirement_code || null,
    requirement_type: req?.requirement_type || "material",
    project_name: req?.project_name || null,
    project_code: req?.project_code || null,
    ...collectionFields(rfq),
    submission_deadline: iso(rfq.submission_deadline),
    delivery_address: rfq.delivery_address || req?.delivery_address || null,
    instructions: rfq.instructions,
    created_at: iso(rfq.created_at),
    line_items: formatted,
    items: formatted,
    invited_vendors: invitations,
    whatsapp_configured: !vendorCaller && getWhatsAppProvider().name === "meta",
    invites_count: invitations.length,
    line_items_count: formatted.length,
    quotes_count: quotesCountVal,
  });
}

async function createRfq(user: SessionUser, body: any) {
  let requirement = await sqlOne<any>(
    `select * from requirements where id = $1 and org_id = $2`,
    [String(body.requirement_id || ""), user.org_id]
  );
  if (!requirement) {
    requirement = await sqlOne<any>(
      `select * from requirements where requirement_code = $1 and org_id = $2`,
      [String(body.requirement_id || ""), user.org_id]
    );
  }
  if (!requirement) fail(404, "Requirement not found or access denied");

  let lineItems: any[] = [];
  if (Array.isArray(body.line_item_ids) && body.line_item_ids.length > 0) {
    const params: any[] = [requirement.id];
    const placeholders = inClause(body.line_item_ids, params);
    lineItems = await sql<any>(
      `select * from requirement_line_items where requirement_id = $1 and id in (${placeholders})`,
      params
    );
    if (lineItems.length !== body.line_item_ids.length) {
      fail(400, "One or more selected line items were not found in this requirement");
    }
  } else {
    lineItems = await sql<any>(
      `select * from requirement_line_items where requirement_id = $1`,
      [requirement.id]
    );
    if (lineItems.length === 0) fail(400, "Requirement contains no line items to create an RFQ");
  }

  const title =
    body.title && String(body.title).trim()
      ? String(body.title).trim()
      : lineItems.length > 1
      ? `RFQ for ${lineItems[0].material_name} (+${lineItems.length - 1} items)`
      : `RFQ for ${lineItems[0].material_name}`;
  const deliveryAddress =
    body.delivery_address && String(body.delivery_address).trim()
      ? String(body.delivery_address).trim()
      : requirement.delivery_address;
  const deadline = body.submission_deadline ? String(body.submission_deadline).trim() || null : null;
  const submissionTiming = validatedSubmissionTiming(body, requirement.delivery_date);
  const instructions = body.instructions ? String(body.instructions).trim() : null;
  const eligibilityMode = String(body.eligibility_mode || "").trim().toLowerCase() === "all_eligible" ? "all_eligible" : "invite_only";
  const eligibilityLocation = body.eligibility_location ? String(body.eligibility_location).trim() || null : null;
  const rfqPrefix = yearPrefix("RFQ-NGL");

  const linePayload = lineItems.map((it) => ({
    rfq_line_item_id: newId("rli"),
    requirement_line_item_id: it.id,
  }));
  const invitedIds: string[] = Array.isArray(body.vendor_ids)
    ? Array.from(new Set(body.vendor_ids.map((id: any) => String(id).trim()).filter(Boolean)))
    : [];
  const invitePayload = invitedIds.map((vendorId) => ({
    inv_id: newId("rvi"),
    vendor_id: vendorId,
  }));

  const executeAtomicCreateRfq = async (useCounters: boolean, fallbackRfqNumber: string) => {
    const seqSql = useCounters
      ? `seq_next as (
           insert into document_counters (counter_key, last_value, created_at, updated_at)
           select $12::text,
                  coalesce((
                    select max(
                      case
                        when substring(rfq_number from (length($12) + 1)) ~ '^[0-9]+$'
                        then substring(rfq_number from (length($12) + 1))::bigint
                      end
                    )
                    from rfqs
                    where rfq_number like $4
                  ), 0) + 1,
                  now(), now()
           from eligible
           on conflict (counter_key) do update
           set last_value = greatest(
                 document_counters.last_value,
                 coalesce((
                   select max(
                     case
                       when substring(rfq_number from (length($12) + 1)) ~ '^[0-9]+$'
                       then substring(rfq_number from (length($12) + 1))::bigint
                     end
                   )
                   from rfqs
                   where rfq_number like $4
                 ), 0)
               ) + 1,
               updated_at = now()
           returning last_value
         ),
         ins_rfq as (
           insert into rfqs (
             id, org_id, requirement_id, rfq_number, title, status,
             submission_deadline, delivery_address, instructions, eligibility_mode, eligibility_location, created_at, updated_at, submission_closes_at
           )
           select $3, e.org_id, e.requirement_id,
                  $12 || case
                    when length(s.last_value::text) >= 4 then s.last_value::text
                    else lpad(s.last_value::text, 4, '0')
                  end,
                  $5, 'open', nullif($6, '')::date, $7, $8, $13, $14, now(), now(),
                  case when $15::text = '48' then now() + interval '48 hours' else nullif($15::text, '')::timestamptz end
           from eligible e
           cross join seq_next s
           returning *
         )`
      : `ins_rfq as (
           insert into rfqs (
             id, org_id, requirement_id, rfq_number, title, status,
             submission_deadline, delivery_address, instructions, eligibility_mode, eligibility_location, created_at, updated_at, submission_closes_at
           )
           select $3, e.org_id, e.requirement_id, $4,
                  $5, 'open', nullif($6, '')::date, $7, $8, $12, $13, now(), now(),
                  case when $14::text = '48' then now() + interval '48 hours' else nullif($14::text, '')::timestamptz end
           from eligible e
           returning *
         )`;

    const params: any[] = [
      requirement.id, // $1
      user.org_id, // $2
      newId("rfq"), // $3
      useCounters ? `${rfqPrefix}%` : fallbackRfqNumber, // $4
      title, // $5
      deadline || "", // $6
      deliveryAddress, // $7
      instructions, // $8
      JSON.stringify(linePayload), // $9
      JSON.stringify(invitePayload), // $10
      linePayload.length, // $11
    ];
    if (useCounters) {
      params.push(rfqPrefix, eligibilityMode, eligibilityLocation, submissionTiming); // $12–$15
    } else {
      params.push(eligibilityMode, eligibilityLocation, submissionTiming); // $12–$14
    }

    return sqlOne<any>(
      `with locked_req as (
         select id, org_id, status
         from requirements
         where id = $1 and org_id = $2
         for update
       ),
       locked_items as (
         select rli.id
         from requirement_line_items rli
         where rli.requirement_id in (select id from locked_req)
           and rli.id in (
             select x.requirement_line_item_id
             from jsonb_to_recordset($9::jsonb) as x(rfq_line_item_id text, requirement_line_item_id text)
           )
         order by rli.id
         for update of rli
       ),
       existing_claims as (
         select c.requirement_line_item_id, r.rfq_number
         from active_rfq_line_item_claims c
         join rfqs r on r.id = c.rfq_id
         join locked_items li on li.id = c.requirement_line_item_id
       ),
       eligible as (
         select req.id as requirement_id, req.org_id
         from locked_req req
         where (select count(*)::int from locked_items) = $11
           and not exists (select 1 from existing_claims)
       ),
       ${seqSql},
       ins_rfq_items as (
         insert into rfq_line_items (id, rfq_id, requirement_line_item_id)
         select x.rfq_line_item_id, ir.id, x.requirement_line_item_id
         from ins_rfq ir
         cross join jsonb_to_recordset($9::jsonb) as x(rfq_line_item_id text, requirement_line_item_id text)
         returning id
       ),
       ins_claims as (
         insert into active_rfq_line_item_claims (requirement_line_item_id, rfq_id, created_at)
         select x.requirement_line_item_id, ir.id, now()
         from ins_rfq ir
         cross join jsonb_to_recordset($9::jsonb) as x(rfq_line_item_id text, requirement_line_item_id text)
         returning requirement_line_item_id
       ),
       ins_invitations as (
         insert into rfq_vendor_invitations (id, rfq_id, vendor_id, status, created_at, updated_at)
         select x.inv_id, ir.id, v.id, 'invited', now(), now()
         from ins_rfq ir
         cross join jsonb_to_recordset($10::jsonb) as x(inv_id text, vendor_id text)
         join vendors v on v.id = x.vendor_id
         returning id
       ),
       upd_req as (
         update requirements
         set status = 'rfq_created', updated_at = now()
         from ins_rfq ir, locked_req lr
         where requirements.id = lr.id
           and lower(requirements.status) in ('draft', 'submitted', 'rfq_created')
         returning requirements.id
       )
       select req.id as found_req_id,
              (select count(*)::int from locked_items) as locked_items_count,
              ir.id as rfq_id,
              ir.rfq_number,
              ir.title,
              ir.submission_deadline,
              (select count(*)::int from ins_rfq_items) as inserted_items_count,
              (select count(*)::int from ins_invitations) as inserted_invitations_count,
              coalesce(
                (select json_agg(json_build_object(
                  'requirement_line_item_id', ec.requirement_line_item_id,
                  'rfq_number', ec.rfq_number
                )) from existing_claims ec),
                '[]'::json
              ) as conflicts_json
       from locked_req req
       left join ins_rfq ir on true`,
      params,
      { readOnly: false }
    );
  };

  let created: any = null;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const useCounters = await hasDocumentCountersTable();
    const fallbackRfqNumber = useCounters
      ? ""
      : await allocateSequential(rfqPrefix, "rfqs", "rfq_number", 4);
    try {
      created = await executeAtomicCreateRfq(useCounters, fallbackRfqNumber);
      break;
    } catch (error: any) {
      if (useCounters && String(error?.message || "").toLowerCase().includes("document_counters")) {
        resetDocumentCountersCache();
        if (attempt < maxAttempts - 1) continue;
      }
      if (isUniqueViolation(error, ["active_rfq_line_item_claims", "requirement_line_item_id"])) {
        fail(400, "Cannot create RFQ: One or more selected materials already have an active open RFQ");
      }
      if (isUniqueViolation(error, ["rfq_number", "ix_rfqs_rfq_number"]) && attempt < maxAttempts - 1) {
        continue;
      }
      throw error;
    }
  }

  if (!created || !created.found_req_id) {
    fail(404, "Requirement not found or access denied");
  }
  if (!created.rfq_id) {
    let conflicts: Array<{ requirement_line_item_id: string; rfq_number: string }> = [];
    try {
      conflicts = Array.isArray(created.conflicts_json)
        ? created.conflicts_json
        : JSON.parse(String(created.conflicts_json || "[]"));
    } catch {
      conflicts = [];
    }
    if (conflicts.length > 0) {
      fail(
        400,
        `Cannot create RFQ: One or more selected materials already have an active open RFQ: ${conflicts
          .map((c) => `${c.requirement_line_item_id} in ${c.rfq_number}`)
          .join("; ")}`
      );
    }
    if (num(created.locked_items_count) !== linePayload.length) {
      fail(400, "One or more selected line items were not found in this requirement");
    }
    fail(400, "Unable to create RFQ due to concurrent state change");
  }

  const invitedCount = num(created.inserted_invitations_count);
  await audit("RFQ_CREATED", "rfq", created.rfq_id, {
    orgId: user.org_id,
    userId: user.id,
    details: {
      rfq_number: created.rfq_number,
      line_items_count: lineItems.length,
      invited_vendors_count: invitedCount,
    },
  });

  const createdRfqRow = await sqlOne<any>(`select * from rfqs where id = $1`, [created.rfq_id]);
  const createdReqRow = createdRfqRow?.requirement_id
    ? await sqlOne<any>(`select * from requirements where id = $1`, [createdRfqRow.requirement_id])
    : null;
  if (createdRfqRow) {
    await emitIntegrationEventBestEffort({
      orgId: user.org_id,
      eventType: "rfq.created",
      entityType: "rfq",
      entityId: createdRfqRow.id,
      rfq: createdRfqRow,
      reqRow: createdReqRow,
    });
  }

  return json({
    status: "success",
    rfq_id: created.rfq_id,
    rfq_number: created.rfq_number,
    title: created.title,
    line_items_count: lineItems.length,
    invited_vendors_count: invitedCount,
    ...collectionFields(createdRfqRow),
    submission_deadline: iso(created.submission_deadline),
  });
}

async function inviteVendorsForRfq(user: SessionUser, rfqId: string, body: any) {
  let rfq = await sqlOne<any>(`select * from rfqs where id = $1 or rfq_number = $1`, [rfqId]);
  if (!rfq) {
    const reqRow = await sqlOne<any>(`select * from requirements where id = $1 or requirement_code = $1`, [rfqId]);
    if (reqRow) {
      if (user.role !== "admin" && reqRow.org_id !== user.org_id) fail(403, "Access denied");
      const reqItems = await sql<any>(`select * from requirement_line_items where requirement_id = $1`, [reqRow.id]);
      rfq = await ensureRfqForRequirement(reqRow, reqItems);
    }
  }
  if (!rfq) fail(404, "RFQ not found");
  if (user.role !== "admin" && rfq.org_id !== user.org_id) {
    fail(403, "Access denied to invite vendors for this RFQ");
  }
  const inviteReason = getRfqSubmissionRejectionReason(rfq);
  if (inviteReason) fail(409, inviteReason);

  let vendorIds: string[] = Array.isArray(body.vendor_ids)
    ? Array.from(new Set(body.vendor_ids.map((x: any) => String(x).trim()).filter(Boolean)))
    : [];
  const explicitVendorIds = new Set(vendorIds);

  if (vendorIds.length === 0 && body.auto_match === true) {
    const lineItems = await sql<any>(
      `select rli.material_id, rli.service_id, rli.subcategory_name, rli.material_name
       from rfq_line_items rfi
       join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
       where rfi.rfq_id = $1`,
      [rfq.id]
    );
    const matIds = lineItems.map((it) => it.material_id).filter(Boolean);
    const svcIds = lineItems.map((it) => it.service_id).filter(Boolean);
    const subcats = lineItems.map((it) => String(it.subcategory_name || "").trim()).filter((s) => s && s !== "General");
    const collected: string[] = [];

    if (matIds.length > 0) {
      const p: any[] = [];
      const ph = inClause(matIds, p);
      const mRows = await sql<any>(
        `select distinct v.id, v.is_verified from vendors v
         join vendor_materials vm on vm.vendor_id = v.id
         where vm.material_id in (${ph}) and vm.is_active = true and vm.mapping_status <> 'rejected'
           and v.is_active = true and v.is_public_directory = true
         order by v.is_verified desc, v.id asc limit 8`,
        p
      );
      collected.push(...mRows.map((v) => v.id));
    }
    if (svcIds.length > 0 && collected.length < 8) {
      const p: any[] = [];
      const ph = inClause(svcIds, p);
      const sRows = await sql<any>(
        `select distinct v.id, v.is_verified from vendors v
         join vendor_services vs on vs.vendor_id = v.id
         where vs.service_id in (${ph}) and vs.is_active = true and vs.mapping_status <> 'rejected'
           and v.is_active = true and v.is_public_directory = true
         order by v.is_verified desc, v.id asc limit 8`,
        p
      );
      collected.push(...sRows.map((v) => v.id));
    }
    if (subcats.length > 0 && collected.length < 8) {
      const p: any[] = [];
      const ph = inClause(subcats.map((s) => s.toLowerCase()), p);
      const matched = await sql<any>(
        `select distinct v.id, v.is_verified from vendors v
         join vendor_categories vc on vc.vendor_id = v.id
         where v.is_active = true and v.is_public_directory = true and lower(vc.subcategory_name) in (${ph})
         order by v.is_verified desc, v.id asc limit 8`,
        p
      );
      collected.push(...matched.map((v) => v.id));
    }
    vendorIds = Array.from(new Set(collected)).slice(0, 8);
  }

  const vendorEligibility = new Map<string, boolean>();
  if (vendorIds.length === 1) {
    const vid = vendorIds[0];
    const exists = await sqlOne<any>(
      `select id from vendors where id = $1 and is_active = true
         and (is_public_directory = true or exists (
           select 1 from external_vendor_references evr
           where evr.shadow_vendor_id = vendors.id and evr.org_id = $2
         ))`, [vid, rfq.org_id]
    );
    vendorEligibility.set(vid, Boolean(exists));
  } else for (let offset = 0; offset < vendorIds.length; offset += 500) {
    const batch = vendorIds.slice(offset, offset + 500);
    const params: any[] = [rfq.org_id];
    const placeholders = inClause(batch, params);
    const eligible = await sql<any>(
      `select id from vendors where id in (${placeholders}) and is_active = true
         and (is_public_directory = true or exists (
           select 1 from external_vendor_references evr
           where evr.shadow_vendor_id = vendors.id and evr.org_id = $1
         ))`, params
    );
    const eligibleIds = new Set(eligible.map(v => String(v.id)));
    for (const vid of batch) vendorEligibility.set(vid, eligibleIds.has(vid));
  }

  const hasInvalidExplicitVendor = vendorIds.some(
    (vid) => explicitVendorIds.has(vid) && !vendorEligibility.get(vid)
  );
  if (hasInvalidExplicitVendor) {
    fail(400, "One or more selected vendors could not be invited.");
  }

  const eligibleIds = vendorIds.filter(vid => vendorEligibility.get(vid));
  for (let offset = 0; offset < eligibleIds.length; offset += 500) {
    const args: any[] = [];
    const values = eligibleIds.slice(offset, offset + 500).map(vid => {
      const i = args.length;
      args.push(newId("rvi"), rfq.id, vid, crypto.randomBytes(24).toString("hex"));
      return `($${i+1},$${i+2},$${i+3},'invited',$${i+4},now(),now())`;
    });
    await sql(
      `insert into rfq_vendor_invitations (id, rfq_id, vendor_id, status, token_nonce, created_at, updated_at)
       values ${values.join(", ")} on conflict (rfq_id, vendor_id) do nothing`,
      args
    );
  }

  const invitedVendors = await fetchRfqInvitations(rfq.id);

  await audit("RFQ_VENDOR_LINKS_GENERATED", "rfq", rfq.id, {
    orgId: rfq.org_id,
    userId: user.id,
    details: { invited_count: invitedVendors.length },
  });

  return json({
    rfq_id: rfq.id,
    rfq_number: rfq.rfq_number,
    invited_vendors: invitedVendors,
  });
}

async function notifyInvitation(user: SessionUser, rfqId: string, invitationId: string) {
  const rfq = await sqlOne<any>("select * from rfqs where id = $1 and org_id = $2", [rfqId, user.org_id]);
  if (!rfq) fail(404, "RFQ not found");
  if (getRfqSubmissionRejectionReason(rfq)) fail(409, "This RFQ is closed.");
  const invitation = (await fetchRfqInvitations(rfq.id)).find(i => i.invitation_id === invitationId);
  if (!invitation?.signed_path || !["invited", "viewed"].includes(invitation.status)) {
    fail(409, "Invitation is no longer available.");
  }
  const provider = getWhatsAppProvider();
  if (provider.name !== "meta") fail(409, "WhatsApp is not configured. Share the signed invitation manually.");
  const base = getPublicBaseUrl();
  if (!base.startsWith("https://")) fail(409, "Configure the public HTTPS address first.");
  const claim = await sqlOne<any>(
    `update rfq_vendor_invitations i set notify_status = 'sending', notify_attempts = notify_attempts + 1,
       updated_at = now() from vendors v
     where i.id = $1 and i.rfq_id = $2 and i.vendor_id = v.id and v.is_active and v.whatsapp_opt_in
       and i.status in ('invited','viewed') and i.revoked_at is null and i.token_expires_at > now()
       and (i.notify_status is null or i.notify_status in ('failed','skipped'))
     returning v.phone, v.name, v.id`, [invitationId, rfqId], { readOnly: false });
  if (!claim) fail(409, "Check opt-in, invitation expiry and previous attempts before retrying.");
  let state = "unknown";
  let messageId: string | null = null;
  try {
    const result = await sendTemplateMessage({
      vendorId: claim.id, recipient: claim.phone, templateName: "vendor_rfq_invite",
      requireConsent: true, purpose: "rfq_invitation",
      parameters: { vendor_name: claim.name, builder_name: user.org_name || "Builder", rfq_title: rfq.title, quote_link: base + invitation.signed_path },
    });
    state = result.status === "failed" ? "failed" : result.provider === "meta" && result.provider_message_id ? "sent" : "unknown";
    messageId = result.message_id;
  } catch (error) {
    // An uncertain remote outcome needs reconciliation before another send.
    if (error instanceof WhatsAppError) state = "failed";
  }
  await sql(
    `update rfq_vendor_invitations set notify_status = $2, notify_message_id = $3,
       notified_at = case when $2 = 'sent' then now() else notified_at end, updated_at = now()
     where id = $1 and notify_status = 'sending'`, [invitationId, state, messageId], { readOnly: false });
  await audit("RFQ_INVITATION_NOTIFICATION", "rfq_invitation", invitationId,
    { orgId: user.org_id, userId: user.id, details: { status: state } });
  return json({ status: state });
}

async function revokeVendorInvitation(user: SessionUser, rfqId: string, vendorRef: string) {
  const ref = String(vendorRef || "").trim();
  if (!ref) fail(400, "Vendor or invitation reference is required.");
  let rfq = await sqlOne<any>(`select id, org_id, rfq_number, status from rfqs where id = $1 or rfq_number = $1`, [rfqId]);
  if (!rfq) fail(404, "RFQ not found");
  if (user.role !== "admin" && rfq.org_id !== user.org_id) {
    fail(403, "Access denied to revoke invitations for this RFQ");
  }
  const inv = await sqlOne<any>(
    `select id, rfq_id, vendor_id, status, revoked_at from rfq_vendor_invitations where rfq_id = $1 and (id = $2 or vendor_id = $2)`,
    [rfq.id, ref]
  );
  if (!inv) fail(404, "Invitation not found for this RFQ");
  const updated = await sqlOne<any>(
    `update rfq_vendor_invitations
     set status = 'revoked', revoked_at = coalesce(revoked_at, now()), updated_at = now()
     where id = $1 and rfq_id = $2
     returning id, rfq_id, vendor_id, status, revoked_at`,
    [inv.id, rfq.id],
    { readOnly: false }
  );
  if (!updated) fail(404, "Invitation not found for this RFQ");
  await audit("RFQ_INVITATION_REVOKED", "rfq_invitation", updated.id, {
    orgId: rfq.org_id,
    userId: user.id,
    details: { rfq_id: rfq.id, vendor_id: updated.vendor_id },
  });
  return json({
    status: "revoked",
    invitation_id: updated.id,
    vendor_id: updated.vendor_id,
    rfq_id: rfq.id,
    revoked_at: iso(updated.revoked_at),
  });
}

async function closeRfq(user: SessionUser, rfqId: string) {
  requireRole(user, ["buyer", "admin"]);
  const isAdmin = user.role === "admin";
  const result = await sqlOne<any>(
    `with target_rfq as (
       select id, org_id, rfq_number, status
       from rfqs
       where id = $1 or rfq_number = $1
       for update
     ),
     closed_rfq as (
       update rfqs r
       set status = 'closed', updated_at = now()
       from target_rfq t
       where r.id = t.id
         and ($2::boolean = true or t.org_id = $3)
         and lower(t.status) not in ('awarded', 'cancelled')
       returning r.id, r.rfq_number, r.org_id, r.requirement_id, r.revision
     ),
     deleted_claims as (
       delete from active_rfq_line_item_claims c
       using closed_rfq cr
       where c.rfq_id = cr.id
       returning c.requirement_line_item_id
     )
     select t.id as found_id,
            t.org_id as found_org_id,
            t.rfq_number as found_rfq_number,
            t.status as found_status,
            cr.id as closed_id,
            (select count(*)::int from deleted_claims) as released_claims_count
     from target_rfq t
     left join closed_rfq cr on cr.id = t.id`,
    [rfqId, isAdmin, user.org_id],
    { readOnly: false }
  );

  if (!result || !result.found_id) {
    fail(404, "RFQ not found");
  }
  if (!isAdmin && result.found_org_id !== user.org_id) {
    fail(403, "Access denied");
  }
  if (!result.closed_id) {
    const st = String(result.found_status || "").toLowerCase();
    if (st === "awarded") {
      fail(400, "Cannot close an RFQ that has already been awarded.");
    }
    fail(400, `Cannot close RFQ in status '${result.found_status}'.`);
  }

  const released = num(result.released_claims_count);
  await audit("RFQ_CLOSED", "rfq", result.closed_id, {
    orgId: result.found_org_id,
    userId: user.id,
    details: { rfq_number: result.found_rfq_number, released_claims: released },
  });

  const closedRfqRow = await sqlOne<any>(`select * from rfqs where id = $1`, [result.closed_id]);
  const closedReqRow = closedRfqRow?.requirement_id
    ? await sqlOne<any>(`select * from requirements where id = $1`, [closedRfqRow.requirement_id])
    : null;
  if (closedRfqRow) {
    await emitIntegrationEventBestEffort({
      orgId: result.found_org_id,
      eventType: "rfq.completed",
      entityType: "rfq",
      entityId: closedRfqRow.id,
      rfq: closedRfqRow,
      reqRow: closedReqRow,
    });
  }

  const scheduledJobs = closedRfqRow
    ? await scheduleComparisonWindowIfConfigured(result.found_org_id, closedRfqRow, { startNow: true })
    : [];
  if (closedRfqRow && scheduledJobs.length === 0) {
    await emitIntegrationEventBestEffort({
      orgId: result.found_org_id,
      eventType: "rfq.comparison_ready",
      entityType: "rfq",
      entityId: closedRfqRow.id,
      rfq: closedRfqRow,
      reqRow: closedReqRow,
    });
  }

  return json({
    status: "success",
    message: `RFQ ${result.found_rfq_number} closed successfully`,
    released_claims_count: released,
    comparison_notification: scheduledJobs.length > 0 ? "scheduled" : "immediate",
    scheduled_jobs: scheduledJobs,
  });
}

/* ------------------------------ Quotes ----------------------------- */



async function cancelRfq(user: SessionUser, rfqId: string) {
  requireRole(user, ["buyer", "admin"]);
  const isAdmin = user.role === "admin";
  const existing = await sqlOne<any>(
    `select id, org_id, rfq_number, status, requirement_id from rfqs where id = $1 or rfq_number = $1`,
    [rfqId]
  );
  if (!existing) fail(404, "RFQ not found");
  if (!isAdmin && existing.org_id !== user.org_id) fail(403, "Access denied");

  const currentStatus = String(existing.status || "").toLowerCase();
  if (currentStatus === "cancelled") {
    return json({ status: "cancelled", rfq_id: existing.id, rfq_number: existing.rfq_number, idempotent: true });
  }
  if (currentStatus === "awarded") {
    fail(400, "Cannot cancel an awarded RFQ.");
  }
  const awardedQuote = await sqlOne<any>(
    `select q.id from quotes q where q.rfq_id = $1 and q.status = 'awarded' limit 1`,
    [existing.id]
  );
  if (awardedQuote) fail(400, "Cannot cancel an RFQ with an awarded quotation.");

  const result = await sqlOne<any>(
    `with target_rfq as (
       select id, org_id, rfq_number, status, requirement_id
       from rfqs
       where id = $1 or rfq_number = $1
       for update
     ),
     cancelled_rfq as (
       update rfqs r
       set status = 'cancelled', updated_at = now()
       from target_rfq t
       where r.id = t.id
         and ($2::boolean = true or t.org_id = $3)
         and lower(t.status) in ('open', 'issued', 'active', 'submitted')
       returning r.id, r.rfq_number, r.org_id, r.requirement_id, r.revision, t.status as prior_status
     ),
     deleted_claims as (
       delete from active_rfq_line_item_claims c
       using cancelled_rfq cr
       where c.rfq_id = cr.id
       returning c.requirement_line_item_id
     ),
     closed_requirement as (
       update requirements req
       set status = 'closed', updated_at = now()
       from cancelled_rfq cr
       where req.id = cr.requirement_id
         and lower(coalesce(req.status, '')) in ('submitted', 'rfq_created', 'quoted')
         and not exists (
           select 1 from rfqs other
           where other.requirement_id = cr.requirement_id
             and other.id <> cr.id
             and lower(other.status) in ('open', 'issued', 'active', 'submitted', 'awarded')
         )
       returning req.id as requirement_id
     )
     select t.id as found_id,
            t.org_id as found_org_id,
            t.rfq_number as found_rfq_number,
            t.status as found_status,
            cr.id as cancelled_id,
            cr.requirement_id as requirement_id,
            cr.prior_status,
            (select count(*)::int from deleted_claims) as released_claims_count,
            (select count(*)::int from closed_requirement) as closed_requirement_count
     from target_rfq t
     left join cancelled_rfq cr on cr.id = t.id`,
    [rfqId, isAdmin, user.org_id],
    { readOnly: false }
  );

  if (!result?.found_id) fail(404, "RFQ not found");
  if (!isAdmin && result.found_org_id !== user.org_id) fail(403, "Access denied");
  if (!result.cancelled_id) {
    const status = String(result.found_status || "").toLowerCase();
    if (status === "awarded") fail(400, "Cannot cancel an awarded RFQ.");
    fail(400, `Cannot cancel RFQ in status '${result.found_status}'.`);
  }

  await audit("RFQ_CANCELLED", "rfq", result.cancelled_id, {
    orgId: result.found_org_id,
    userId: user.id,
    details: {
      rfq_number: result.found_rfq_number,
      prior_status: result.prior_status,
      released_claims: num(result.released_claims_count),
      requirement_closed: num(result.closed_requirement_count) > 0,
    },
  });

  return json({
    status: "cancelled",
    rfq_id: result.cancelled_id,
    rfq_number: result.found_rfq_number,
    requirement_id: result.requirement_id || null,
    released_claims_count: num(result.released_claims_count),
    requirement_closed: num(result.closed_requirement_count) > 0,
  });
}

async function expireRfq(user: SessionUser, rfqId: string) {
  requireRole(user, ["buyer", "admin"]);
  const isAdmin = user.role === "admin";
  const existing = await sqlOne<any>(
    `select id, org_id, rfq_number, status, submission_deadline, requirement_id, created_at, submission_closes_at from rfqs where id = $1 or rfq_number = $1`,
    [rfqId]
  );
  if (!existing) fail(404, "RFQ not found");
  if (!isAdmin && existing.org_id !== user.org_id) fail(403, "Access denied");

  const status = String(existing.status || "").toLowerCase();
  if (status === "expired") {
    return json({ status: "expired", rfq_id: existing.id, rfq_number: existing.rfq_number, idempotent: true });
  }
  if (["awarded", "cancelled", "closed"].includes(status)) {
    fail(400, `Cannot expire RFQ in status '${existing.status}'.`);
  }
  if (!OPEN_RFQ_STATUSES.has(status)) {
    fail(400, `Cannot expire RFQ in status '${existing.status}'.`);
  }

  const cutoff = rfqSubmissionClosesAt(existing);
  if (!cutoff || Date.parse(cutoff) > Date.now()) {
    fail(400, "RFQ is not past its submission deadline.");
  }

  const result = await sqlOne<any>(
    `with target_rfq as (
       select id, org_id, rfq_number, status, requirement_id, submission_deadline, created_at, submission_closes_at
       from rfqs
       where id = $1 or rfq_number = $1
       for update
     ),
     expired_rfq as (
       update rfqs r
       set status = 'expired', updated_at = now()
       from target_rfq t
       where r.id = t.id
         and ($2::boolean = true or t.org_id = $3)
         and lower(t.status) in ('open', 'issued', 'active', 'submitted')
         and ${RFQ_SUBMISSION_CUTOFF_SQL("t")} <= clock_timestamp()
       returning r.id, r.rfq_number, r.org_id, r.requirement_id, t.status as prior_status
     ),
     deleted_claims as (
       delete from active_rfq_line_item_claims c
       using expired_rfq er
       where c.rfq_id = er.id
       returning c.requirement_line_item_id
     )
     select t.id as found_id,
            t.org_id as found_org_id,
            t.rfq_number as found_rfq_number,
            t.status as found_status,
            er.id as expired_id,
            er.requirement_id as requirement_id,
            er.prior_status,
            (select count(*)::int from deleted_claims) as released_claims_count
     from target_rfq t
     left join expired_rfq er on er.id = t.id`,
    [rfqId, isAdmin, user.org_id],
    { readOnly: false }
  );

  if (!result?.found_id) fail(404, "RFQ not found");
  if (!isAdmin && result.found_org_id !== user.org_id) fail(403, "Access denied");
  if (!result.expired_id) fail(400, "RFQ could not be marked expired.");

  await audit("RFQ_EXPIRED", "rfq", result.expired_id, {
    orgId: result.found_org_id,
    userId: user.id,
    details: { rfq_number: result.found_rfq_number, prior_status: result.prior_status },
  });

  return json({
    status: "expired",
    rfq_id: result.expired_id,
    rfq_number: result.found_rfq_number,
    requirement_id: result.requirement_id || null,
    released_claims_count: num(result.released_claims_count),
  });
}

const RFQ_EXPIRY_BATCH_SIZE = 100;
const RFQ_EXPIRY_MAX_BATCHES = 5;

async function expireDueRfqs() {
  const summary = {
    checked: 0,
    expired: 0,
    skipped: 0,
    failed: 0,
    batches: 0,
  };
  const attemptedIds = new Set<string>();

  for (let batchIndex = 0; batchIndex < RFQ_EXPIRY_MAX_BATCHES; batchIndex += 1) {
    const queryParams: any[] = [];
    let exclusionSql = "";

    if (attemptedIds.size > 0) {
      const placeholders = inClause(Array.from(attemptedIds), queryParams);
      exclusionSql = ` and id not in (${placeholders})`;
    }

    queryParams.push(RFQ_EXPIRY_BATCH_SIZE);
    const limitPlaceholder = `$${queryParams.length}`;

    const dueRfqs = await sql<any>(
      `select id
       from rfqs
       where lower(coalesce(status, '')) in ('open', 'issued', 'active', 'submitted')
         and ${RFQ_SUBMISSION_CUTOFF_SQL("rfqs")} <= clock_timestamp()
         and not exists (
           select 1 from quotes q
           where q.rfq_id = rfqs.id
         )
         ${exclusionSql}
       order by ${RFQ_SUBMISSION_CUTOFF_SQL("rfqs")} asc
       limit ${limitPlaceholder}`,
      queryParams
    );

    summary.batches += 1;
    if (!dueRfqs.length) break;

    summary.checked += dueRfqs.length;

    for (const row of dueRfqs) {
      const rfqId = String(row?.id || "");
      if (!rfqId) {
        summary.skipped += 1;
        continue;
      }

      attemptedIds.add(rfqId);

      try {
        const result = await withSqlTransaction(async () => {
          await sqlOne<any>("select id from rfqs where id = $1 for update", [rfqId], { readOnly: false });
          return sqlOne<any>(
          `with target_rfq as (
             select id, org_id, rfq_number, status, requirement_id, submission_deadline, created_at, submission_closes_at
             from rfqs
             where id = $1
             for update
           ),
           expired_rfq as (
             update rfqs r
             set status = 'expired', updated_at = now()
             from target_rfq t
             where r.id = t.id
               and $2::boolean = true
               and lower(t.status) in ('open', 'issued', 'active', 'submitted')
               and ${RFQ_SUBMISSION_CUTOFF_SQL("t")} <= clock_timestamp()
               and not exists (
                 select 1 from quotes q
                 where q.rfq_id = r.id
               )
             returning r.id, r.rfq_number, r.org_id, r.requirement_id, t.status as prior_status
           ),
           deleted_claims as (
             delete from active_rfq_line_item_claims c
             using expired_rfq er
             where c.rfq_id = er.id
             returning c.requirement_line_item_id
           )
           select t.id as found_id,
                  er.id as expired_id,
                  er.requirement_id as requirement_id,
                  er.prior_status,
                  (select count(*)::int from deleted_claims) as released_claims_count
           from target_rfq t
           left join expired_rfq er on er.id = t.id`,
          [rfqId, true, null],
          { readOnly: false }
          );
        });

        if (result?.expired_id) {
          summary.expired += 1;
        } else {
          summary.skipped += 1;
        }
      } catch (error: any) {
        summary.failed += 1;
        console.error("[cron] rfq expiry item failed", {
          rfqId,
          error: error?.message || String(error),
        });
      }
    }

    if (dueRfqs.length < RFQ_EXPIRY_BATCH_SIZE) break;
  }

  console.log("[cron] rfq expiry summary", JSON.stringify(summary));
  return summary;
}

async function runScheduledCron(req: NextRequest) {
  const response = await handleCronDispatch(req);
  if (response.status === 200) {
    try {
      await expireDueRfqs();
    } catch (error: any) {
      console.error("[cron] rfq expiry batch failed", error?.message || String(error));
    }
  }
  return response;
}

async function declineVendorInvitation(req: NextRequest, rfqId: string, body: any) {
  const rfq = await sqlOne<any>(`select * from rfqs where id = $1 or rfq_number = $1`, [rfqId]);
  if (!rfq) fail(404, "RFQ not found");

  const rawToken = String(body?.invite_token || body?.token || "").trim();
  const user = await getAuthUser(req);
  let vendor: any = null;
  let invitation: any = null;

  if (rawToken) {
    const verified = verifyVendorInviteToken(rawToken, rfq.id);
    if (!verified) fail(403, "Invalid or expired vendor invitation signature.");

    const ctx = await loadSignedInvitationContext(rfq, verified);
    if (!ctx.ok) {
      if (ctx.kind === "declined") {
        return json({ status: "declined", rfq_id: rfq.id, idempotent: true });
      }
      fail(ctx.status || 403, ctx.message || "Vendor invitation is not eligible for decline.");
    }

    vendor = ctx.vendor;
    invitation = await sqlOne<any>(
      `select * from rfq_vendor_invitations where id = $1 and rfq_id = $2 and vendor_id = $3`,
      [verified.invitation_id, rfq.id, verified.vendor_id]
    );
  } else {
    if (!user || !isVendor(user)) {
      fail(403, "Vendor sign-in or a valid signed invitation token is required.");
    }
    vendor = await findLinkedVendorForUser(user);
    if (!vendor) fail(403, "No authorized vendor profile is linked to this account.");
    invitation = await sqlOne<any>(
      `select * from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2`,
      [rfq.id, vendor.id]
    );
  }

  if (!vendor?.id) fail(403, "Only the invited vendor can decline this invitation.");
  if (!invitation) fail(403, "Only the invited vendor can decline this invitation.");

  const invitationStatus = String(invitation.status || "invited").toLowerCase();
  if (invitation.revoked_at || invitationStatus === "revoked") {
    fail(403, "This vendor invitation has been revoked.");
  }
  if (invitationStatus === "declined") {
    return json({
      status: "declined",
      invitation_id: invitation.id,
      vendor_id: vendor.id,
      rfq_id: rfq.id,
      idempotent: true,
    });
  }
  if (invitationStatus === "quoted") {
    fail(400, "This invitation already has a quotation and cannot be declined.");
  }

  const updated = await sqlOne<any>(
    `update rfq_vendor_invitations
     set status = 'declined',
         updated_at = now(),
         first_responded_at = coalesce(first_responded_at, now())
     where id = $1 and rfq_id = $2 and vendor_id = $3
       and lower(coalesce(status, 'invited')) not in ('quoted', 'revoked')
     returning id, rfq_id, vendor_id, status, updated_at, first_responded_at`,
    [invitation.id, rfq.id, vendor.id],
    { readOnly: false }
  );

  if (!updated) fail(400, "Invitation could not be declined.");

  await audit("RFQ_INVITATION_DECLINED", "rfq_invitation", updated.id, {
    orgId: rfq.org_id,
    userId: user?.id || null,
    details: { rfq_id: rfq.id, vendor_id: vendor.id },
  });

  return json({
    status: "declined",
    invitation_id: updated.id,
    vendor_id: updated.vendor_id,
    rfq_id: rfq.id,
    declined_at: iso(updated.updated_at),
  });
}

// Legacy DATE is an inclusive UTC day; exact submission cutoff is independent
// from the comparison checkpoint. Keep the same fallback in app and SQL.
const RFQ_SUBMISSION_CUTOFF_SQL = (alias: string) => `coalesce(${alias}.submission_closes_at,
  (${alias}.submission_deadline + 1)::timestamp at time zone 'UTC',
  (${alias}.created_at at time zone 'UTC') + interval '24 hours')`;

function getRfqSubmissionRejectionReason(rfq: any, reqRow?: any): string | null {
  const rfqStatus = String(rfq?.status || "").trim().toLowerCase();
  if (rfqStatus === "awarded") {
    return "This RFQ has already been awarded and is no longer accepting quotations.";
  }
  if (rfqStatus === "closed") {
    return "This RFQ is closed and no longer accepting quotations.";
  }
  if (rfqStatus === "cancelled") {
    return "This RFQ has been cancelled and cannot accept quotations.";
  }
  if (rfqStatus === "expired") {
    return "This RFQ has expired and cannot accept quotations.";
  }
  if (!OPEN_RFQ_STATUSES.has(rfqStatus)) {
    return `This RFQ (${rfqStatus || "inactive"}) is not open for quotations.`;
  }

  const cutoff = rfqSubmissionClosesAt(rfq);
  if (cutoff && Date.parse(cutoff) <= Date.now()) {
    return "This RFQ submission deadline has passed. Quotations are no longer accepted.";
  }

  if (reqRow) {
    const reqStatus = String(reqRow.status || "").trim().toLowerCase();
    if (reqStatus === "awarded") {
      return "The linked requirement has already been awarded and cannot accept new quotations.";
    }
    if (reqStatus === "closed") {
      return "The linked requirement is closed and cannot accept new quotations.";
    }
    if (reqStatus === "cancelled") {
      return "The linked requirement has been cancelled and cannot accept new quotations.";
    }
    if (reqStatus === "draft") {
      return "The linked requirement is still in draft and not open for quotations.";
    }
    if (reqStatus && !["submitted", "rfq_created", "quoted"].includes(reqStatus)) {
      return `The linked requirement (${reqStatus}) is not eligible for quotations.`;
    }
  }
  return null;
}

type SignedInvitationContext = {
  ok: boolean;
  status?: number;
  message?: string;
  kind?: "invalid" | "expired" | "revoked" | "declined";
  invitation?: any;
  vendor?: any;
  externalRef?: any | null;
};

async function loadSignedInvitationContext(rfq: any, verified: any): Promise<SignedInvitationContext> {
  if (!verified?.invitation_id || !verified?.nonce || String(verified.rfq_id || "") !== String(rfq.id || "")) {
    return { ok: false, status: 403, message: "Invalid or expired vendor invitation signature.", kind: "invalid" };
  }
  const inv = await sqlOne<any>(
    `select id, rfq_id, vendor_id, status, token_nonce, revoked_at, token_expires_at
     from rfq_vendor_invitations
     where id = $1 and rfq_id = $2 and vendor_id = $3`,
    [verified.invitation_id, rfq.id, verified.vendor_id]
  );
  if (
    !inv ||
    String(inv.rfq_id || "") !== String(rfq.id || "") ||
    String(inv.vendor_id || "") !== String(verified.vendor_id || "") ||
    String(inv.token_nonce || "") !== String(verified.nonce || "")
  ) {
    return { ok: false, status: 403, message: "Invalid vendor invitation token or invitation binding mismatch.", kind: "invalid" };
  }
  if (inv.revoked_at || String(inv.status || "").toLowerCase() === "revoked") {
    return { ok: false, status: 403, message: "This vendor invitation has been revoked.", kind: "revoked" };
  }
  if (String(inv.status || "").toLowerCase() === "declined") {
    return { ok: false, status: 403, message: "This vendor invitation was declined.", kind: "declined" };
  }
  if (inv.token_expires_at) {
    const expMs = new Date(inv.token_expires_at).getTime();
    if (Number.isFinite(expMs) && expMs <= Date.now()) {
      return { ok: false, status: 403, message: "This vendor invitation link has expired.", kind: "expired" };
    }
  }
  const vendor = await sqlOne<any>(`select * from vendors where id = $1`, [verified.vendor_id]);
  if (!vendor || vendor.is_active === false) {
    return { ok: false, status: 403, message: "Invited supplier record was not found or is inactive.", kind: "invalid" };
  }
  const reqRow = rfq.requirement_id
    ? await sqlOne<any>(`select id, org_id from requirements where id = $1`, [rfq.requirement_id])
    : null;
  if (!reqRow || !rfq.org_id || String(reqRow.org_id || "") !== String(rfq.org_id || "")) {
    return { ok: false, status: 403, message: "Invitation RFQ and requirement relationship is invalid.", kind: "invalid" };
  }
  const extRef = await sqlOne<any>(
    `select external_vendor_ref from external_vendor_references where org_id = $1 and shadow_vendor_id = $2 limit 1`,
    [rfq.org_id, vendor.id]
  );
  if (!extRef && vendor.is_public_directory === false) {
    return { ok: false, status: 403, message: "Vendor is not eligible for this organisation's RFQ.", kind: "invalid" };
  }
  return { ok: true, invitation: inv, vendor, externalRef: extRef || null };
}

// Only the owning builder can create a reusable external guest RFQ link.
async function createRfqShareLink(user: SessionUser, rfqId: string) {
  const rfq = await sqlOne<any>("select * from rfqs where id=$1 and org_id=$2", [rfqId,user.org_id]);
  if (!rfq) fail(404,"RFQ not found");
  const requirement = await sqlOne<any>("select * from requirements where id=$1 and org_id=$2", [rfq.requirement_id,user.org_id]);
  if (!requirement) fail(404,"RFQ not found");
  const reason = getRfqSubmissionRejectionReason(rfq,requirement);
  if (reason) fail(400,reason);
  const sharePath = await ensureRfqShortSharePath(rfq);
  if (!sharePath) fail(409,"This RFQ is no longer open for sharing.");
  await audit("RFQ_SHARE_LINK_CREATED","rfq",rfq.id,{orgId:user.org_id,userId:user.id});
  return json({share_path:sharePath});
}

// Each browser creates its own private guest invitation using a random secret.
// A shared token alone can never retrieve or revise another supplier's quotation.
async function claimRfqShareLink(rfqId: string, body: any) {
  const key = String(body?.claim_key || "");
  if (!/^[a-f0-9]{64}$/.test(key)) fail(400,"Invalid private quotation session.");
  const rfq = await sqlOne<any>("select * from rfqs where id=$1", [rfqId]);
  if (!rfq) fail(404,"RFQ not found");
  const suppliedShareCode = String(body?.share_token || "");
  const compactExpiry = Date.parse(rfqSubmissionClosesAt(rfq) || "");
  const share = isRfqShareCode(suppliedShareCode)
    ? matchesRfqShareCode(suppliedShareCode, rfq) && Number.isFinite(compactExpiry) && compactExpiry > Date.now()
      ? {exp: Math.ceil(compactExpiry / 1000)} : null
    : verifyRfqShareToken(String(body?.share_token || ""),rfq.id,rfq.org_id);
  if (!share) fail(403,"This shared RFQ link is invalid or expired.");
  const requirement = await sqlOne<any>("select * from requirements where id=$1 and org_id=$2",[rfq.requirement_id,rfq.org_id]);
  if (!requirement) fail(404,"RFQ not found");
  const reason = getRfqSubmissionRejectionReason(rfq,requirement);
  if (reason) fail(400,reason);
  // Scope the private identity to this RFQ and a 256-bit browser secret.
  const digest = crypto.createHash("sha256").update(`rfq-share:${rfq.org_id}:${rfq.id}:${key}`).digest("hex");
  const vendorId = "vnd_" + digest.slice(0,28);
  const extId = "evr_" + digest.slice(0,28);
  const invitationId = "rvi_" + digest.slice(0,28);
  const prefix = "share:" + rfq.id + ":";
  const reference = prefix + digest.slice(0,32);
  const expires = new Date(share.exp*1000).toISOString();
  // One atomic statement creates isolated, non-directory, unverified supplier records.
  // Existing sessions are replayed without overwriting their identity, quote or nonce.
  const created = await sql<any>(`
    with existing as (
      select 1 from rfq_vendor_invitations where rfq_id=$1 and vendor_id=$3
    ), allowed as (
      select id from rfqs where id=$1 and org_id=$2
        and status in ('open','issued','active','submitted')
        and ${RFQ_SUBMISSION_CUTOFF_SQL("rfqs")} > clock_timestamp()
        and exists (select 1 from requirements req where req.id=rfqs.requirement_id
          and req.org_id=rfqs.org_id and req.status in ('submitted','rfq_created','quoted'))
        and (exists (select 1 from existing) or
          (select count(*) from external_vendor_references where org_id=$2
            and left(external_vendor_ref,length($4::text))=$4::text) < 100)
      for update
    ), v as (
      insert into vendors (id, name, phone, town, pincode, district, state, verification_status,
        is_verified, whatsapp_opt_in, is_active, is_public_directory, lead_origin, created_at, updated_at)
      select $3,'External supplier','0000000000','','','Kanyakumari','Tamil Nadu','unverified',
        false,false,true,false,'rfq_share',now(),now() from allowed
      on conflict (id) do update set id=excluded.id returning id
    ), e as (
      insert into external_vendor_references (id,org_id,external_vendor_ref,vendor_name,shadow_vendor_id,created_at,updated_at)
      select $5,$2,$6,'External supplier',v.id,now(),now() from v
      on conflict (org_id,external_vendor_ref) do update set id=external_vendor_references.id returning shadow_vendor_id
    )
    insert into rfq_vendor_invitations (id,rfq_id,vendor_id,status,token_nonce,token_expires_at,created_at,updated_at)
    select $7,$1,e.shadow_vendor_id,'invited',$8,$9::timestamptz,now(),now() from e
    on conflict (rfq_id,vendor_id) do update set id=rfq_vendor_invitations.id returning id
  `,[rfq.id,rfq.org_id,vendorId,prefix,extId,reference,invitationId,crypto.randomBytes(24).toString("hex"),expires],{readOnly:false});
  if (!created.length) fail(429,"This RFQ is no longer accepting new guest sessions. Ask the builder for an invitation.");
  const inv = await sqlOne<any>("select id as invitation_id,vendor_id,token_nonce,revoked_at,status,token_expires_at from rfq_vendor_invitations where rfq_id=$1 and vendor_id=$2",[rfq.id,vendorId]);
  const path = invitationSignedPath(rfq.id,inv);
  if (!path) fail(403,"This private quotation invitation has expired or been revoked.");
  return json({invite_token:new URL(path,"https://example.invalid").searchParams.get("t")});
}

async function publicQuoteForm(id: string, req: NextRequest) {
  let rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [id]);
  if (!rfq) rfq = await sqlOne<any>(`select * from rfqs where rfq_number = $1`, [id]);

  let reqRow: any = null;
  if (!rfq) {
    reqRow = await sqlOne<any>(`select * from requirements where id = $1`, [id]);
    if (!reqRow) reqRow = await sqlOne<any>(`select * from requirements where requirement_code = $1`, [id]);
    if (!reqRow) fail(404, "Vendor quote form not found");
    const reqStatus = String(reqRow.status || "").trim().toLowerCase();
    if (["awarded", "closed", "cancelled", "draft"].includes(reqStatus)) {
      fail(400, `This requirement (${reqStatus}) is not open for quotations.`);
    }
    rfq = await sqlOne<any>(
      `select * from rfqs where requirement_id = $1 order by revision desc limit 1`,
      [reqRow.id]
    );
    if (!rfq) fail(404, "No RFQ exists for this requirement yet.");
  } else {
    reqRow = await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id]);
  }

  let invitedVendor: any = null;
  let tokenError: string | null = null;
  let canSubmit = false;
  let submissionMode: "signed_link" | "authenticated_vendor" | "eligible_vendor" | "read_only" = "read_only";
  let signedExternalRef: any | null = null;

  const authUser = await getAuthUser(req);
  const tokenParam = new URL(req.url).searchParams.get("t");
  const eligibilityError = getRfqSubmissionRejectionReason(rfq, reqRow);

  if (tokenParam) {
    const verified = verifyVendorInviteToken(tokenParam, rfq.id);
    if (!verified || !verified.invitation_id || !verified.nonce) {
      tokenError = "Vendor invitation link signature is invalid or expired. Read-only preview mode enabled; quotation submission is disabled.";
    } else {
      const ctx = await loadSignedInvitationContext(rfq, verified);
      if (!ctx.ok) {
        tokenError = `${ctx.message} Submission is disabled.`;
      } else if (authUser) {
        const authVendor = isVendor(authUser) ? await findLinkedVendorForUser(authUser) : null;
        if (!authVendor || authVendor.id !== ctx.vendor.id || (ctx.vendor.org_id && ctx.vendor.org_id !== authUser.org_id)) {
          tokenError = "Signed-in account does not match the signed invitation link. Sign out or use the linked supplier account. Submission is disabled.";
        }
      }
      if (!tokenError && eligibilityError) {
        tokenError = eligibilityError;
      } else if (!tokenError) {
        const vRow = ctx.vendor;
        signedExternalRef = ctx.externalRef;
        invitedVendor = {
          id: vRow.id,
          name: vRow.name,
          town: vRow.town,
          phone: vRow.phone,
          contact_person: vRow.contact_person || vRow.name,
          is_verified: Boolean(vRow.is_verified),
          locked: true,
        };
        canSubmit = true;
        submissionMode = "signed_link";
      }
    }
  } else if (authUser && isVendor(authUser)) {
    const vRow = await findLinkedVendorForUser(authUser);
    if (!vRow || vRow.is_active === false) {
      tokenError = "No active supplier profile is linked to your vendor organisation. Quotation submission is disabled.";
    } else if (!vRow.is_verified) {
      tokenError = "Your vendor account must be verified before quoting directly on RFQs.";
    } else {
      const invRow = await sqlOne<any>(
        `select id, status, revoked_at, token_nonce, token_expires_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2`,
        [rfq.id, vRow.id]
      );
      const invStatus = String(invRow?.status || "").toLowerCase();
      if (invRow && (invRow.revoked_at || invStatus === "revoked")) {
        tokenError = "Your vendor organisation's invitation for this RFQ has been revoked.";
      } else if (invRow && invStatus === "declined") {
        tokenError = "Your vendor organisation declined this RFQ invitation.";
      } else if (invRow?.token_expires_at && new Date(invRow.token_expires_at).getTime() <= Date.now()) {
        tokenError = "Your vendor invitation for this RFQ has expired.";
      } else if (!invRow) {
        if ((rfq.eligibility_mode || "invite_only") !== "all_eligible") {
          tokenError = "Your vendor organisation has not been invited to quote on this RFQ.";
        } else {
          const elig = await checkVendorEligibilityForRfq(rfq.id, rfq.eligibility_location || null, vRow);
          if (!elig.ok) {
            tokenError = elig.reason;
          } else if (eligibilityError) {
            tokenError = eligibilityError;
          } else {
            invitedVendor = {
              id: vRow.id,
              name: vRow.name,
              town: vRow.town,
              phone: vRow.phone,
              contact_person: vRow.contact_person || vRow.name,
              is_verified: Boolean(vRow.is_verified),
              locked: true,
            };
            canSubmit = true;
            submissionMode = "eligible_vendor";
          }
        }
      } else if (eligibilityError) {
        tokenError = eligibilityError;
      } else {
        invitedVendor = {
          id: vRow.id,
          name: vRow.name,
          town: vRow.town,
          phone: vRow.phone,
          contact_person: vRow.contact_person || vRow.name,
          is_verified: Boolean(vRow.is_verified),
          locked: true,
        };
        canSubmit = true;
        submissionMode = "authenticated_vendor";
      }
    }
  } else if (eligibilityError) {
    tokenError = eligibilityError;
  } else if (authUser) {
    tokenError = "Read-only preview mode. Sign in with an invited, verified vendor account or open your supplier-specific signed invitation link to submit a quotation.";
  } else {
    tokenError = "Read-only RFQ preview. A valid supplier-specific signed invitation link or verified invited vendor sign-in is required to submit a quotation.";
  }

  if (!canSubmit) {
    return json({
      is_preview: true,
      status: rfq.status,
      can_submit: false,
      submission_mode: "read_only",
      invited_vendor: null,
      token_warning: tokenError,
      line_items: [],
      vendors: [],
    });
  }

  if (invitedVendor?.id) {
    const extRow =
      signedExternalRef ||
      (await sqlOne<any>(
        `select external_vendor_ref from external_vendor_references where shadow_vendor_id = $1 limit 1`,
        [invitedVendor.id]
      ));
    invitedVendor = {
      ...invitedVendor,
      vendor_source: extRow ? "external" : "nanjilbuilds",
      external_vendor_ref: extRow?.external_vendor_ref || null,
    };
  }

  const project = reqRow?.project_id
    ? await sqlOne<any>(`select id, name, project_code, town from projects where id = $1`, [reqRow.project_id])
    : null;
  const org = rfq.org_id
    ? await sqlOne<any>(`select name from organizations where id = $1`, [rfq.org_id])
    : null;

  const items = await sql<any>(
    `select rfi.id as rfq_line_item_id, rli.*
     from rfq_line_items rfi
     join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1
     order by rfi.issue_order, rli.id`,
    [rfq.id]
  );

  // Only reached after the supplier invitation or linked vendor has been verified.
  const history = await sql<any>(
    `select * from quotes where rfq_id = $1 and vendor_id = $2
     order by revision_number desc, created_at desc, id desc`, [rfq.id, invitedVendor.id]
  );
  const latest = history[0];
  const previous = latest ? await sql<any>("select * from quote_line_items where quote_id = $1", [latest.id]) : [];
  const saved = new Map(previous.map(line => [line.requirement_line_item_id, line]));
  return json({
    rfq_id: rfq.id,
    rfq_number: rfq.rfq_number,
    title: rfq.title || reqRow?.title || `RFQ ${rfq.rfq_number}`,
    status: rfq.status,
    eligibility_mode: rfq.eligibility_mode || "invite_only",
    eligibility_location: rfq.eligibility_location || null,
    requirement_type: reqRow?.requirement_type || "material",
    project_name: project?.name || "Direct Requirement",
    builder_org_name: org?.name || "Connect and Build Builder",
    submission_deadline: iso(rfq.submission_deadline),
    delivery_date: iso(reqRow?.delivery_date),
    delivery_address: rfq.delivery_address || reqRow?.delivery_address || "",
    instructions: rfq.instructions || "Please submit unit rates, GST %, and delivery timeline.",
    can_submit: true,
    submission_mode: submissionMode,
    invited_vendor: invitedVendor,
    token_warning: null,
    ...collectionFields(rfq),
    revisions: history.map(q => ({ quote_number:q.quote_number, revision_number:q.revision_number,
      total_paise:num(q.total_paise), created_at:iso(q.created_at), status:q.status })),
    last_payment_terms: latest?.payment_terms,
    last_delivery_inr: num(latest?.delivery_paise) / 100,
    last_other_charges: num(latest?.other_charges_paise),
    last_delivery_timeline: latest?.delivery_timeline,
    last_delivery_terms: latest?.delivery_terms,
    last_delivery_location: latest?.delivery_location,
    last_valid_until: latest?.valid_until,
    last_notes: latest?.notes,
    line_items: items.map((it) => {
      const prefill = saved.get(it.id);
      return {
        rfq_line_item_id: it.rfq_line_item_id,
        requirement_line_item_id: it.id,
        material_id: it.material_id,
        service_id: it.service_id || null,
        service_category_id: it.service_category_id || null,
        requirement_kind: it.requirement_kind || (it.service_id ? "service" : "material"),
        duration_text: it.duration_text || null,
        capacity_or_workers: it.capacity_or_workers || null,
        material_name: it.material_name,
        subcategory_name: it.subcategory_name || "General",
        quantity: num(it.quantity),
        unit: it.unit,
        spec_notes: it.spec_notes,
        prefill_unit_price_inr: prefill ? num(prefill.unit_price_paise) / 100 : null,
        prefill_brand: prefill?.brand, prefill_remarks: prefill?.remarks,
        selected_product_label: it.selected_product_label, selected_variant_label: it.selected_variant_label,
        prefill_tax_rate_bps: prefill?.tax_rate_bps ?? null,
        prefill_source_quote: latest?.quote_number ?? null,
      };
    }),
    vendors: [],
  });
}

async function submitQuote(req: NextRequest, body: any) {
  const ref = String(body.rfq_id || "").trim();
  let rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [ref]);
  if (!rfq) rfq = await sqlOne<any>(`select * from rfqs where rfq_number = $1`, [ref]);
  if (!rfq) {
    const reqLookup = await sqlOne<any>(`select * from requirements where id = $1 or requirement_code = $1`, [ref]);
    if (reqLookup) {
      rfq = await sqlOne<any>(
        `select * from rfqs where requirement_id = $1 order by revision desc limit 1`,
        [reqLookup.id]
      );
    }
  }
  if (!rfq) fail(404, "RFQ not found");

  const authUser = await getAuthUser(req);
  const rawInviteToken = body.invite_token !== undefined && body.invite_token !== null ? String(body.invite_token).trim() : "";
  const requestedVendorId = body.vendor_id !== undefined && body.vendor_id !== null ? String(body.vendor_id).trim() : "";

  let vendor: any = null;
  let authMode: "signed_link" | "authenticated_vendor" | "eligible_vendor" = "signed_link";
  let signedInvitation: any = null;
  let signedExternalRef: any = null;
  let invitationIdForLock = "";
  let invitationNonceForLock = "";

  if (rawInviteToken) {
    const verified = verifyVendorInviteToken(rawInviteToken, rfq.id);
    if (!verified || !verified.invitation_id || !verified.nonce) {
      fail(403, "Invalid or expired vendor invitation signature.");
    }
    const ctx = await loadSignedInvitationContext(rfq, verified);
    if (!ctx.ok) fail(ctx.status, ctx.message);
    vendor = ctx.vendor;
    signedInvitation = ctx.invitation;
    signedExternalRef = ctx.externalRef;
    invitationIdForLock = ctx.invitation.id;
    invitationNonceForLock = String(ctx.invitation.token_nonce || "");

    if (requestedVendorId && requestedVendorId !== vendor.id) {
      fail(403, "Signed vendor invitation token does not match the requested vendor identity.");
    }
    if (authUser) {
      const authVendor = isVendor(authUser) ? await findLinkedVendorForUser(authUser) : null;
      if (!authVendor || authVendor.id !== vendor.id || (vendor.org_id && vendor.org_id !== authUser.org_id)) {
        fail(403, "Signed-in account does not match the signed invitation link. Sign out or use the linked supplier account.");
      }
    }
    authMode = "signed_link";
  } else {
    if (!authUser) {
      fail(401, "Valid signed vendor invitation link or vendor sign-in is required to submit a quotation.");
    }
    if (!isVendor(authUser)) {
      fail(403, "Only authorized vendor accounts or invited suppliers with a signed link can submit quotations.");
    }
    vendor = await findLinkedVendorForUser(authUser);
    if (!vendor || vendor.is_active === false) {
      fail(403, "No active vendor profile is linked to this vendor organisation.");
    }
    if (!vendor.is_verified) {
      fail(403, "A verified vendor account is required to submit quotations without an invitation link.");
    }
    if (requestedVendorId && requestedVendorId !== vendor.id) {
      fail(403, "Authenticated vendor account is not authorized to submit a quotation for another vendor.");
    }
    const invRow = await sqlOne<any>(
      `select id, status, revoked_at, token_nonce, token_expires_at from rfq_vendor_invitations where rfq_id = $1 and vendor_id = $2`,
      [rfq.id, vendor.id]
    );
    const invStatus = String(invRow?.status || "").toLowerCase();
    if (invRow && (invRow.revoked_at || invStatus === "revoked")) {
      fail(403, "Your vendor organisation's invitation for this RFQ has been revoked.");
    }
    if (invRow && invStatus === "declined") {
      fail(403, "Your vendor organisation has declined the invitation to quote on this RFQ.");
    }
    if (invRow?.token_expires_at && new Date(invRow.token_expires_at).getTime() <= Date.now()) {
      fail(403, "Your vendor invitation for this RFQ has expired.");
    }
    if (!invRow) {
      if ((rfq.eligibility_mode || "invite_only") !== "all_eligible") {
        fail(403, "Your vendor organisation has not been invited to quote on this RFQ.");
      }
      const elig = await checkVendorEligibilityForRfq(rfq.id, rfq.eligibility_location || null, vendor);
      if (!elig.ok) {
        fail(403, elig.reason);
      }
      const reqCheck = rfq.requirement_id
        ? await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id])
        : null;
      const errReason = getRfqSubmissionRejectionReason(rfq, reqCheck);
      if (errReason) fail(400, errReason);
      authMode = "eligible_vendor";
    } else {
      authMode = "authenticated_vendor";
      invitationIdForLock = invRow.id;
    }
  }

  const extRefRow =
    signedExternalRef ||
    (await sqlOne<any>(
      `select external_vendor_ref from external_vendor_references where shadow_vendor_id = $1 limit 1`,
      [vendor.id]
    ));
  const isExternalVendor = Boolean(extRefRow);
  let submitterBusinessName = "";
  let submitterContactName = "";
  let submitterPhone = "";
  let submitterGstin = "";
  if (isExternalVendor) {
    submitterBusinessName = String(body.business_name || body.vendor_business_name || body.vendor_name || "").trim();
    submitterContactName = String(body.contact_person || body.submitter_name || body.contact_name || "").trim();
    submitterPhone = String(body.phone || body.contact_phone || body.vendor_phone || "").trim();
    if (!submitterBusinessName) {
      fail(400, "Business or shop name is required for external suppliers submitting a quotation.");
    }
    if (!submitterContactName) {
      fail(400, "Contact person name is required for external suppliers submitting a quotation.");
    }
    if (!submitterPhone) {
      fail(400, "Phone number is required for external suppliers submitting a quotation.");
    }
    if (submitterBusinessName.length > 255 || submitterContactName.length > 255) {
      fail(400, "Business name and contact person name must be 255 characters or fewer.");
    }
    const phoneDigits = submitterPhone.replace(/\D/g, "");
    if (!/^\+?[0-9][0-9\s\-]{5,18}$/.test(submitterPhone) || phoneDigits.length < 7 || phoneDigits.length > 15 || submitterPhone.length > 50) {
      fail(400, "Enter a valid phone number (7 to 15 digits; spaces, + or - allowed).");
    }
  } else {
    submitterBusinessName = String(body.business_name || body.vendor_business_name || body.vendor_name || "").trim();
    submitterContactName = String(body.contact_person || body.submitter_name || body.contact_name || "").trim();
    submitterPhone = String(body.phone || body.contact_phone || body.vendor_phone || "").trim();
  }
  if (body.gstin !== undefined && body.gstin !== null) {
    submitterGstin = String(body.gstin).trim().toUpperCase();
    if (submitterGstin && !/^[A-Z0-9]{15}$/.test(submitterGstin)) {
      fail(400, "Enter a valid 15-character GSTIN, or leave GST details blank.");
    }
  }

  const reqRow = rfq.requirement_id
    ? await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id])
    : null;
  if (!reqRow || !rfq.org_id || String(reqRow.org_id || "") !== String(rfq.org_id || "")) {
    fail(403, "RFQ is not linked to a valid requirement for this organisation.");
  }
  const eligibilityError = getRfqSubmissionRejectionReason(rfq, reqRow);
  if (eligibilityError) {
    fail(400, eligibilityError);
  }

  const lines = Array.isArray(body.items) ? body.items : [];
  if (lines.length === 0) fail(400, "At least one quote line item is required");

  const parseMoneyPaise = (paiseRaw: any, inrRaw: any, label: string): number => {
    let amount: number;
    if (paiseRaw !== undefined && paiseRaw !== null && String(paiseRaw).trim() !== "") {
      const parsed = Number(paiseRaw);
      if (!Number.isFinite(parsed)) fail(400, `${label} must be a finite monetary amount.`);
      if (parsed < 0) fail(400, `${label} cannot be negative.`);
      if (!Number.isInteger(parsed)) fail(400, `${label} must be a whole paise amount.`);
      amount = parsed;
    } else {
      const parsed = Number(inrRaw ?? 0);
      if (!Number.isFinite(parsed)) fail(400, `${label} must be a finite monetary amount.`);
      if (parsed < 0) fail(400, `${label} cannot be negative.`);
      amount = Math.round(parsed * 100);
    }
    if (!Number.isSafeInteger(amount)) fail(400, `${label} is outside the supported monetary range.`);
    return amount;
  };

  const delivery = parseMoneyPaise(body.delivery_paise, body.delivery_inr, "Delivery charges");
  const otherCharges = parseMoneyPaise(
    body.other_charges_paise,
    body.other_charges_inr !== undefined ? body.other_charges_inr : body.other_charges,
    "Other charges"
  );
  const deliveryLocation = body.delivery_location !== undefined && body.delivery_location !== null
    ? String(body.delivery_location).trim().slice(0, 255) || null
    : null;
  const deliveryTerms = body.delivery_terms !== undefined && body.delivery_terms !== null
    ? String(body.delivery_terms).trim() || null
    : null;

  let validUntil: string | null = null;
  if (body.valid_until !== undefined && body.valid_until !== null) {
    const rawValid = String(body.valid_until).trim();
    if (rawValid) {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(rawValid)) {
        fail(400, "valid_until must be a valid date in YYYY-MM-DD format.");
      }
      const parsedDate = new Date(`${rawValid}T00:00:00.000Z`);
      if (Number.isNaN(parsedDate.getTime()) || parsedDate.toISOString().slice(0, 10) !== rawValid) {
        fail(400, "valid_until must be a valid calendar date.");
      }
      const today = new Date().toISOString().slice(0, 10);
      if (rawValid < today) {
        fail(400, "valid_until cannot be in the past.");
      }
      validUntil = rawValid;
    }
  }

  const rfqRliRows = await sql<any>(
    `select rli.id, rli.material_name, rli.quantity, rli.unit
     from rfq_line_items rfi
     join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1`,
    [rfq.id]
  );
  if (!rfqRliRows || rfqRliRows.length === 0) {
    fail(400, "This RFQ has no quotation line items.");
  }
  const rliById = new Map<string, any>();
  const rliByName = new Map<string, any[]>();
  for (const rli of rfqRliRows) {
    rliById.set(rli.id, rli);
    const key = String(rli.material_name || "").trim().toLowerCase();
    const list = rliByName.get(key) || [];
    list.push(rli);
    rliByName.set(key, list);
  }

  let rliCatalogue = new Map<string, any>();
  try {
    const rliIds = Array.from(rliById.keys());
    if (rliIds.length > 0) {
      const catParams: any[] = [];
      const catIn = inClause(rliIds, catParams);
      const catRows = await sql<any>(
        `select rli.id as rli_id, rli.material_id as rli_material_id,
                rli.brand_id, rli.product_id, rli.product_variant_id,
                rli.orderable_variant_id, rli.selected_product_label, rli.selected_variant_label,
                coalesce(m.category_id, rli.category_id) category_id, coalesce(m.subcategory_id, rli.subcategory_id) subcategory_id, m.material_code, m.grade_variant
         from requirement_line_items rli
         left join materials m on m.id = rli.material_id
         where rli.id in (${catIn})`,
        catParams
      );
      for (const row of catRows || []) rliCatalogue.set(row.rli_id, row);
    }
  } catch {
    rliCatalogue = new Map<string, any>();
  }

  let subtotal = 0;
  let tax = 0;
  let pricedCount = 0;
  const seenRliIds = new Set<string>();
  const requestedLines = lines.map((item: any) => {
    const quantityRaw = Number(item?.quantity);
    if (!Number.isFinite(quantityRaw) || !Number.isInteger(quantityRaw) || quantityRaw <= 0) {
      fail(400, `Quantity for ${item?.material_name || "item"} must be a positive whole number.`);
    }
    const quantity = quantityRaw;
    const unitPrice = parseMoneyPaise(item.unit_price_paise, item.unit_price_inr, `Unit price for ${item?.material_name || "item"}`);
    if (unitPrice > 0) pricedCount++;
    const bpsRaw =
      item?.tax_rate_bps === undefined || item?.tax_rate_bps === null || String(item.tax_rate_bps).trim() === ""
        ? 0
        : Number(item.tax_rate_bps);
    if (!Number.isFinite(bpsRaw) || !Number.isInteger(bpsRaw) || bpsRaw < 0 || bpsRaw > 10000) {
      fail(400, `Tax rate for ${item?.material_name || "item"} must be a whole number between 0 and 10000 basis points.`);
    }
    const bps = bpsRaw;

    let matchedRli: any = null;
    if (item?.requirement_line_item_id !== undefined && item?.requirement_line_item_id !== null && String(item.requirement_line_item_id).trim() !== "") {
      matchedRli = rliById.get(String(item.requirement_line_item_id).trim());
      if (!matchedRli) {
        fail(400, `Line item '${item.requirement_line_item_id}' does not belong to this RFQ.`);
      }
    } else {
      const candidates = rliByName.get(String(item?.material_name || "").trim().toLowerCase()) || [];
      if (candidates.length === 0) {
        fail(400, `Material '${item?.material_name}' is not part of this RFQ.`);
      }
      if (candidates.length > 1) {
        fail(400, `Specify requirement_line_item_id for line item '${item?.material_name}'.`);
      }
      matchedRli = candidates[0];
    }
    if (seenRliIds.has(matchedRli.id)) {
      fail(400, `Duplicate quotation line item for '${matchedRli.material_name}'.`);
    }
    seenRliIds.add(matchedRli.id);
    const canonicalQty = Math.trunc(num(matchedRli.quantity));
    if (quantity !== canonicalQty) {
      fail(400, `Requested quantity for '${matchedRli.material_name}' is locked at ${matchedRli.quantity} ${matchedRli.unit}.`);
    }
    if (normalizeUnit(item?.unit) !== normalizeUnit(matchedRli.unit)) {
      fail(400, `Unit for '${matchedRli.material_name}' is locked as '${matchedRli.unit}'.`);
    }

    const lineSubtotal = canonicalQty * unitPrice;
    if (!Number.isSafeInteger(lineSubtotal)) {
      fail(400, `Line total for '${matchedRli.material_name}' is outside the supported monetary range.`);
    }
    const lineTax = Number(BigInt(lineSubtotal) * BigInt(bps) / BigInt(10000));
    if (!Number.isSafeInteger(lineTax)) {
      fail(400, `Tax amount for '${matchedRli.material_name}' is outside the supported monetary range.`);
    }
    subtotal += lineSubtotal;
    tax += lineTax;
    if (!Number.isSafeInteger(subtotal) || !Number.isSafeInteger(tax)) {
      fail(400, "Quotation totals are outside the supported monetary range.");
    }
    const cat = rliCatalogue.get(matchedRli.id);
    const materialId = cat?.rli_material_id || null;
    for (const field of ["material_id","brand_id","product_id","product_variant_id","orderable_variant_id"]) {
      const expected = field === "material_id" ? materialId : cat?.[field];
      if (item?.[field] && item[field] !== expected) fail(400, "Catalogue selections are locked to the requested item.");
    }
    const variant = item?.variant && String(item.variant).trim()
      ? String(item.variant).trim().slice(0, 255)
      : (cat?.grade_variant ? String(cat.grade_variant).slice(0, 255) : null);
    return {
      requirement_line_item_id: matchedRli.id,
      material_name: matchedRli.material_name,
      brand: item?.brand ? String(item.brand).trim() || null : null,
      manufacturer: item?.manufacturer ? String(item.manufacturer).trim().slice(0, 255) || null : null,
      variant,
      sku: item?.sku ? String(item.sku).trim().slice(0, 100) || null : null,
      remarks: item?.remarks ? String(item.remarks).trim() || null : null,
      material_id: materialId,
      category_id: cat?.category_id || null,
      subcategory_id: cat?.subcategory_id || null,
      material_code: cat?.material_code || null,
      brand_id: cat?.brand_id || matchedRli.brand_id || null,
      product_id: cat?.product_id || matchedRli.product_id || null,
      product_variant_id: cat?.product_variant_id || matchedRli.product_variant_id || null,
      orderable_variant_id: cat?.orderable_variant_id || matchedRli.orderable_variant_id || null,
      selected_product_label: cat?.selected_product_label || matchedRli.selected_product_label || null,
      selected_variant_label: cat?.selected_variant_label || matchedRli.selected_variant_label || null,
      quantity: canonicalQty,
      unit: matchedRli.unit,
      unit_price_paise: unitPrice,
      tax_rate_bps: bps,
      tax_basis_paise: lineSubtotal,
      tax_source: item?.tax_source ? String(item.tax_source).trim().slice(0, 100) || "vendor_declared" : "vendor_declared",
      tax_notes: item?.tax_notes ? String(item.tax_notes) : null,
      tax_paise: lineTax,
      total_paise: lineSubtotal + lineTax,
    };
  });
  if (seenRliIds.size !== rliById.size) {
    fail(400, "Every RFQ line item must be quoted exactly once; missing line items are not allowed.");
  }
  if (pricedCount === 0) fail(400, "Enter a unit rate greater than Rs. 0 for at least one material item.");

  const total = subtotal + tax + delivery + otherCharges;
  if (!Number.isSafeInteger(total)) {
    fail(400, "Quotation total is outside the supported monetary range.");
  }
  const quotePrefix = yearPrefix("QTE-NGL");
  const paymentTerms = body.payment_terms ? String(body.payment_terms).trim() || "30 days net" : "30 days net";
  const deliveryTimeline = body.delivery_timeline ? String(body.delivery_timeline).trim() || null : null;
  const quoteNotes = body.notes ? String(body.notes) : null;

  const lineKey = (l: any) =>
    [
      String(l.requirement_line_item_id || ""),
      String(l.material_name || ""),
      Math.trunc(num(l.quantity)),
      String(l.unit || ""),
      Math.trunc(num(l.unit_price_paise)),
      Math.trunc(num(l.tax_rate_bps)),
      String(l.tax_source || ""),
      String(l.tax_notes || ""),
      String(l.brand || ""),
      String(l.manufacturer || ""),
      String(l.variant || ""),
      String(l.sku || ""),
      String(l.remarks || ""),
      String(l.material_id || ""),
      String(l.category_id || ""),
      String(l.subcategory_id || ""),
      String(l.material_code || ""),
      String(l.brand_id || ""),
      String(l.product_id || ""),
      String(l.product_variant_id || ""),
      String(l.orderable_variant_id || ""),
      String(l.selected_product_label || ""),
      String(l.selected_variant_label || ""),
    ].join("|");
  const linesFingerprint = (rows: any[]) => rows.map(lineKey).sort().join("\n");
  const currentLineFingerprint = linesFingerprint(requestedLines);
  const submissionFingerprint = crypto
    .createHash("sha256")
    .update(
      JSON.stringify({
        rfq_id: rfq.id,
        vendor_id: vendor.id,
        subtotal_paise: subtotal,
        tax_paise: tax,
        delivery_paise: delivery,
        other_charges_paise: otherCharges,
        total_paise: total,
        valid_until: validUntil || "",
        payment_terms: paymentTerms,
        delivery_timeline: deliveryTimeline || "",
        delivery_location: deliveryLocation || "",
        delivery_terms: deliveryTerms || "",
        notes: quoteNotes || "",
        lines: currentLineFingerprint,
      }),
      "utf8"
    )
    .digest("hex");

  const dateOnly = (value: any) => {
    if (!value) return "";
    if (value instanceof Date) return value.toISOString().slice(0, 10);
    return String(value).slice(0, 10);
  };
  const isExactDuplicateOf = (priorRow: any, priorLineRows: any[]) => {
    const sameMoney =
      num(priorRow.subtotal_paise) === subtotal &&
      num(priorRow.tax_paise) === tax &&
      num(priorRow.delivery_paise) === delivery &&
      num(priorRow.other_charges_paise) === otherCharges &&
      num(priorRow.total_paise) === total;
    const sameTerms =
      dateOnly(priorRow.valid_until) === String(validUntil || "") &&
      String(priorRow.payment_terms || "") === String(paymentTerms || "") &&
      String(priorRow.delivery_timeline || "") === String(deliveryTimeline || "") &&
      String(priorRow.delivery_location || "") === String(deliveryLocation || "") &&
      String(priorRow.delivery_terms || "") === String(deliveryTerms || "") &&
      String(priorRow.notes || "") === String(quoteNotes || "");
    return sameMoney && sameTerms && linesFingerprint(priorLineRows) === currentLineFingerprint;
  };
  const respondUnchangedQuote = async (priorRow: any, priorLineRows: any[]) => {
    try {
      await sql(
        `update quotes set submission_outcome = 'unchanged', updated_at = now() where id = $1`,
        [priorRow.id],
        { readOnly: false }
      );
    } catch {
      // Outcome persistence is best-effort for legacy installations without the column.
    }
    await audit("QUOTE_SUBMISSION_UNCHANGED", "quote", priorRow.id, {
      orgId: rfq.org_id,
      userId: authUser?.id,
      details: {
        submission_outcome: "unchanged",
        vendor_id: vendor.id,
        auth_mode: authMode,
        quote_number: priorRow.quote_number || null,
      },
    });
    return json({
      status: "success",
      id: priorRow.id,
      quote_id: priorRow.id,
      quote_number: priorRow.quote_number,
      submission_outcome: "unchanged",
      unchanged: true,
      duplicate: true,
      message: "No changes detected. Your existing quotation remains active.",
      subtotal_paise: num(priorRow.subtotal_paise),
      tax_paise: num(priorRow.tax_paise),
      delivery_paise: num(priorRow.delivery_paise),
      other_charges_paise: num(priorRow.other_charges_paise),
      total_paise: num(priorRow.total_paise),
      total_inr: money(priorRow.total_paise),
      payment_terms: priorRow.payment_terms || paymentTerms,
      delivery_timeline: priorRow.delivery_timeline ?? deliveryTimeline,
      delivery_location: priorRow.delivery_location ?? deliveryLocation,
      delivery_terms: priorRow.delivery_terms ?? deliveryTerms,
      valid_until: dateOnly(priorRow.valid_until) || validUntil,
      revision_number: num(priorRow.revision_number) || 1,
      previous_quote_id: priorRow.previous_quote_id || null,
      line_items_count: priorLineRows.length,
    });
  };

  // Guest suppliers using a reusable RFQ link own only their private session.
  // Do not merge by phone or disclose an existing quote to another browser.
  if (String(extRefRow?.external_vendor_ref || "").startsWith("share:")) {
    const duplicateGuest = await sqlOne<any>(`
      select 1 from quotes q join vendors v on v.id=q.vendor_id
      join external_vendor_references e on e.shadow_vendor_id=v.id and e.org_id=$2
      where q.rfq_id=$1 and v.id<>$3 and left(e.external_vendor_ref,6)='share:'
        and regexp_replace(v.phone,'[^0-9]','','g')=$4
        and q.status not in ('cancelled','withdrawn','rejected') limit 1
    `,[rfq.id,rfq.org_id,vendor.id,submitterPhone.replace(/[^0-9]/g,"")]);
    if (duplicateGuest) fail(409,"A quotation for this contact already exists. Use your original private session or ask the builder for a supplier invitation.");
  }
  // Identity capture / update happens only after all line and money validation succeeds.
  // Contact edits from a quote use the same vendor row lock as favourite/profile
  // operations. No quote, PO or eligibility state transition is changed here.
  if (isExternalVendor || submitterBusinessName || submitterContactName || submitterPhone || submitterGstin) {
    let identityRejectedAudit: (() => Promise<void>) | undefined;
    try {
      vendor = await withSqlTransaction(async () => {
        const locked = await sqlOne<any>(`select * from vendors where id = $1 for update`, [vendor.id]);
        if (!locked) fail(404, "Vendor not found");
        const nextName = isExternalVendor ? submitterBusinessName : submitterBusinessName || locked.name;
        const nextContact = isExternalVendor ? submitterContactName : submitterContactName || locked.contact_person;
        const nextPhone = isExternalVendor ? submitterPhone : submitterPhone || locked.phone;
        const nextGstin = submitterGstin || locked.gstin || null;
        const nameChanged = nextName !== String(locked.name || "");
        const phoneChanged = nextPhone !== String(locked.phone || "");
        const contactChanged = nextContact !== locked.contact_person;
        const changedFields = [
          ...(nameChanged ? ["name"] : []),
          ...(phoneChanged ? ["phone"] : []),
          ...(contactChanged ? ["contact_person"] : []),
        ];
        const source = isExternalVendor ? "external_quote_submission" : "vendor_quote_submission";
        if ((nameChanged || phoneChanged) &&
            (Boolean(locked.is_verified) || String(locked.verification_status || "") === "verified")) {
          identityRejectedAudit = () => audit("VENDOR_IDENTITY_CHANGE_REJECTED", "vendor", locked.id, {
            orgId: rfq.org_id, userId: authUser?.id,
            details: { source, fields: changedFields, rejected: true, admin_intervention_required: true },
          });
          fail(409, "This supplier profile is verified. Name and phone changes require an administrative review and cannot be applied directly.");
        }

        if (changedFields.length || submitterGstin) {
          if (isExternalVendor) {
            await sql(
              `update vendors
                  set name = $1,
                      contact_person = $2,
                      phone = $3::text,
                      gstin = case when $5::text <> '' then $5::text else gstin end,
                      whatsapp_opt_in = case when phone is distinct from $3::text then false else whatsapp_opt_in end,
                      updated_at = now()
                where id = $4`,
              [nextName, nextContact, nextPhone, locked.id, submitterGstin],
              { readOnly: false }
            );
          } else {
            await sql(
              `update vendors
                  set name = $1, contact_person = $2, phone = $3::text, gstin = $4,
                      whatsapp_opt_in = case when phone is distinct from $3::text then false else whatsapp_opt_in end,
                      updated_at = now()
                where id = $5`,
              [nextName, nextContact, nextPhone, nextGstin, locked.id],
              { readOnly: false }
            );
          }
          if (phoneChanged) await invalidateVendorContactProofs(locked.id);
          if (changedFields.length) {
            await afterSqlCommit(() => audit("VENDOR_IDENTITY_UPDATED", "vendor", locked.id, {
              orgId: rfq.org_id, userId: authUser?.id,
              details: { source, fields: changedFields, whatsapp_consent_reset: phoneChanged },
            }));
          }
        }
        return { ...locked, name: nextName, contact_person: nextContact, phone: nextPhone, gstin: nextGstin };
      });
    } catch (error) {
      if (identityRejectedAudit) await identityRejectedAudit().catch(() => {});
      throw error;
    }
  }

  const priorQuote = await sqlOne<any>(
    `select * from quotes
     where rfq_id = $1 and vendor_id = $2
       and lower(coalesce(status, '')) not in ('rejected', 'cancelled', 'withdrawn')
     order by created_at desc
     limit 1`,
    [rfq.id, vendor.id]
  );
  if (priorQuote) {
    const priorLines = await sql<any>(`select * from quote_line_items where quote_id = $1`, [priorQuote.id]);
    if (isExactDuplicateOf(priorQuote, priorLines)) {
      return respondUnchangedQuote(priorQuote, priorLines);
    }
  }
  const submissionOutcome = priorQuote ? "revised" : "created";
  let maxRevisionNumber = 0;
  try {
    const revRows = await sql<any>(
      `select coalesce(max(revision_number), 0)::int as max_rev from quotes where rfq_id = $1 and vendor_id = $2`,
      [rfq.id, vendor.id]
    );
    maxRevisionNumber = num(revRows?.[0]?.max_rev);
  } catch {
    maxRevisionNumber = priorQuote ? num(priorQuote.revision_number) || 1 : 0;
  }
  const nextRevisionNumber = Math.max(maxRevisionNumber, priorQuote ? num(priorQuote.revision_number) || 1 : 0) + 1;
  const previousQuoteId = priorQuote?.id || null;
  const storedSubmissionFingerprint = priorQuote
    ? crypto
        .createHash("sha256")
        .update(`${submissionFingerprint}|rev:${priorQuote.id}`, "utf8")
        .digest("hex")
    : submissionFingerprint;

  const allowUninvited = authMode === "eligible_vendor";
  const expectedInvitationNonce = authMode === "signed_link" ? invitationNonceForLock : "";
  const invitationInsertNonce = crypto.randomBytes(24).toString("hex");
  const executeAtomicQuoteSubmit = async (useCounters: boolean, hasLifecycleCols: boolean, fallbackNumber: string) => {
    const linePayload = requestedLines.map((line) => ({
      id: newId("qli"),
      ...line,
    }));

    const invUpdateSql = hasLifecycleCols
      ? `upd_inv as (
           insert into rfq_vendor_invitations
             (id, rfq_id, vendor_id, status, first_opened_at, first_responded_at, token_nonce, created_at, updated_at)
           select $13, ins_quote.rfq_id, ins_quote.vendor_id, 'quoted', now(), now(), $21, now(), now()
           from ins_quote
           on conflict (rfq_id, vendor_id) do update
           set status = 'quoted',
               first_opened_at = coalesce(rfq_vendor_invitations.first_opened_at, now()),
               first_responded_at = coalesce(rfq_vendor_invitations.first_responded_at, now()),
               updated_at = now()
           returning id
         )`
      : `upd_inv as (
           insert into rfq_vendor_invitations (id, rfq_id, vendor_id, status, token_nonce, created_at, updated_at)
           select $13, ins_quote.rfq_id, ins_quote.vendor_id, 'quoted', $21, now(), now()
           from ins_quote
           on conflict (rfq_id, vendor_id) do update
           set status = 'quoted', updated_at = now()
           returning id
         )`;

    const seqSql = useCounters
      ? `seq_next as (
           insert into document_counters (counter_key, last_value, created_at, updated_at)
           select $14::text,
                  coalesce((
                    select max(
                      case
                        when substring(quote_number from (length($14::text) + 1)) ~ '^[0-9]+$'
                        then substring(quote_number from (length($14::text) + 1))::bigint
                      end
                    )
                    from quotes
                    where quote_number like $15::text
                  ), 0) + 1,
                  now(), now()
           from eligible
           on conflict (counter_key) do update
           set last_value = greatest(
                 document_counters.last_value,
                 coalesce((
                   select max(
                     case
                       when substring(quote_number from (length($14::text) + 1)) ~ '^[0-9]+$'
                       then substring(quote_number from (length($14::text) + 1))::bigint
                     end
                   )
                   from quotes
                   where quote_number like $15::text
                 ), 0)
               ) + 1,
               updated_at = now()
           returning last_value
         ),
       ins_quote as (
           insert into quotes (
             id, rfq_id, vendor_id, quote_number, status,
             subtotal_paise, tax_paise, delivery_paise, total_paise,
             valid_until, payment_terms, delivery_timeline, notes, submission_fingerprint, submission_outcome,
             other_charges_paise, delivery_location, delivery_terms, revision_number, previous_quote_id,
             created_at, updated_at
           )
           select $3, e.rfq_id, $2,
                  coalesce(nullif($4::text, ''), $14::text) || case
                    when length(s.last_value::text) >= 4 then s.last_value::text
                    else lpad(s.last_value::text, 4, '0')
                  end,
                  'submitted',
                  $5, $6, $7, $8, nullif($9, '')::date, $10, $16, $11, $17, $22,
                  $23, $24, $25, $26, nullif($27::text, ''),
                  now(), now()
           from eligible e
           cross join seq_next s
           returning *
         )`
      : `ins_quote as (
           insert into quotes (
             id, rfq_id, vendor_id, quote_number, status,
             subtotal_paise, tax_paise, delivery_paise, total_paise,
             valid_until, payment_terms, delivery_timeline, notes, submission_fingerprint, submission_outcome,
             other_charges_paise, delivery_location, delivery_terms, revision_number, previous_quote_id,
             created_at, updated_at
           )
           select $3, e.rfq_id, $2, $4, 'submitted',
                  $5, $6, $7, $8, nullif($9, '')::date, $10, $16, $11, $17, $22,
                  $23, $24, $25, $26, nullif($27::text, ''),
                  now(), now()
           from eligible e
           returning *
         )`;

    const params: any[] = [
      rfq.id,
      vendor.id,
      newId("qte"),
      fallbackNumber,
      subtotal,
      tax,
      delivery,
      total,
      validUntil || "",
      paymentTerms,
      quoteNotes,
      JSON.stringify(linePayload),
      newId("rvi"),
    ];
    if (useCounters) {
      params.push(quotePrefix, `${quotePrefix}%`);
    } else {
      params.push(null, null);
    }
    params.push(
      deliveryTimeline,
      storedSubmissionFingerprint,
      allowUninvited,
      invitationIdForLock,
      expectedInvitationNonce,
      invitationInsertNonce,
      submissionOutcome,
      otherCharges,
      deliveryLocation,
      deliveryTerms,
      nextRevisionNumber,
      previousQuoteId || ""
    );

    return sqlOne<any>(
      `with locked_rfq as (
         select r.id, r.requirement_id, r.status, r.submission_deadline, r.collection_deadline, r.created_at, r.submission_closes_at
         from rfqs r
         where r.id = $1
         for update
       ),
       locked_req as (
         select req.id, req.status
         from requirements req
         join locked_rfq r on r.requirement_id = req.id and req.org_id = (select org_id from rfqs where id = r.id)
         for update
       ),
       locked_inv as (
         select i.id, i.status, i.token_nonce, i.revoked_at, i.token_expires_at
         from rfq_vendor_invitations i
         join locked_rfq r on r.id = i.rfq_id
         where i.vendor_id = $2
           and ($19::text = '' or (i.id = $19::text and ($20::text = '' or i.token_nonce = $20::text)))
         for update
       ),
       eligible as (
         select r.id as rfq_id, r.requirement_id
         from locked_rfq r
         left join locked_req req on req.id = r.requirement_id
         left join locked_inv i on true
         where lower(r.status) in ('open', 'issued', 'active', 'submitted')
           and ${RFQ_SUBMISSION_CUTOFF_SQL("r")} > clock_timestamp()
           and (req.id is null or lower(req.status) in ('submitted', 'rfq_created', 'quoted'))
           and (i.id is not null or $18::boolean)
           and (
             i.id is null or (
               coalesce(lower(i.status), 'invited') not in ('declined', 'revoked')
               and i.revoked_at is null
               and (i.token_expires_at is null or i.token_expires_at > now())
             )
           )
       ),
       ${seqSql},
       ins_lines as (
         insert into quote_line_items (
           id, quote_id, requirement_line_item_id, material_name, brand, quantity, unit,
           unit_price_paise, tax_rate_bps, tax_basis_paise, tax_source, tax_notes,
           tax_paise, total_paise,
           manufacturer, variant, sku, remarks, material_id, category_id, subcategory_id, material_code,
           brand_id, product_id, product_variant_id, orderable_variant_id, selected_product_label, selected_variant_label
         )
         select x.id, ins_quote.id, nullif(x.requirement_line_item_id, ''), x.material_name,
                nullif(x.brand, ''), x.quantity, x.unit, x.unit_price_paise, x.tax_rate_bps, x.tax_basis_paise,
                x.tax_source, x.tax_notes, x.tax_paise, x.total_paise,
                x.manufacturer, x.variant, x.sku, x.remarks, x.material_id, x.category_id, x.subcategory_id, x.material_code,
                x.brand_id, x.product_id, x.product_variant_id, x.orderable_variant_id, x.selected_product_label, x.selected_variant_label
         from ins_quote
         cross join jsonb_to_recordset($12::jsonb) as x(
           id text,
           requirement_line_item_id text,
           material_name text,
           brand text,
           quantity bigint,
           unit text,
           unit_price_paise bigint,
           tax_rate_bps integer,
           tax_basis_paise bigint,
           tax_source text,
           tax_notes text,
           tax_paise bigint,
           total_paise bigint,
           manufacturer text,
           variant text,
           sku text,
           remarks text,
           material_id text,
           category_id text,
           subcategory_id text,
           material_code text,
           brand_id text,
           product_id text,
           product_variant_id text,
           orderable_variant_id text,
           selected_product_label text,
           selected_variant_label text
         )
         returning id
       ),
       ${invUpdateSql},
       upd_req as (
         update requirements
         set status = 'quoted', updated_at = now()
         from ins_quote, locked_req
         where requirements.id = locked_req.id
           and lower(requirements.status) in ('submitted', 'rfq_created')
         returning requirements.id
       )
       select r.status as rfq_status,
              r.submission_deadline as rfq_deadline,
              r.submission_closes_at as rfq_closes_at, r.created_at as rfq_created_at,
              req.status as req_status,
              i.status as inv_status,
              i.revoked_at as inv_revoked_at,
              i.token_expires_at as inv_token_expires_at,
              q.id as quote_id,
              q.quote_number as quote_number,
              q.payment_terms as payment_terms,
              q.submission_outcome as submission_outcome,
              (select count(*)::int from ins_lines) as inserted_lines_count
       from locked_rfq r
       left join locked_req req on true
       left join locked_inv i on true
       left join ins_quote q on true`,
      params,
      { readOnly: false }
    );
  };

  let quoteResult: any = null;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const useCounters = await hasDocumentCountersTable();
    const fallbackNumber = useCounters ? "" : await allocateSequential(quotePrefix, "quotes", "quote_number", 4);
    try {
      quoteResult = await runWithLifecycleCols(
        () => executeAtomicQuoteSubmit(useCounters, true, fallbackNumber),
        () => executeAtomicQuoteSubmit(useCounters, false, fallbackNumber)
      );
      break;
    } catch (error: any) {
      if (
        isUniqueViolation(error, [
          "uq_quotes_rfq_vendor_fingerprint",
          "submission_fingerprint",
        ])
      ) {
        const activePrior = await sqlOne<any>(
          `select * from quotes
           where rfq_id = $1 and vendor_id = $2
             and lower(coalesce(status, '')) not in ('rejected', 'cancelled', 'withdrawn')
           order by created_at desc
           limit 1`,
          [rfq.id, vendor.id]
        );
        if (activePrior) {
          const activePriorLines = await sql<any>(
            `select * from quote_line_items where quote_id = $1`,
            [activePrior.id]
          );
          if (isExactDuplicateOf(activePrior, activePriorLines)) {
            return respondUnchangedQuote(activePrior, activePriorLines);
          }
        }
        fail(409, "This exact quotation was already submitted for this RFQ. Please refresh before retrying.");
      }
      if (
        isUniqueViolation(error, [
          "uq_quote_line_items_quote_rli",
          "quote_line_items_quote_id_requirement_line_item_id",
        ])
      ) {
        fail(409, "Duplicate quotation line items are not allowed for this RFQ.");
      }
      if (useCounters && String(error?.message || "").toLowerCase().includes("document_counters")) {
        resetDocumentCountersCache();
        if (attempt < maxAttempts - 1) continue;
      }
      if (isUniqueViolation(error, ["quote_number", "ix_quotes_quote_number"]) && attempt < maxAttempts - 1) {
        continue;
      }
      throw error;
    }
  }

  if (!quoteResult) {
    fail(404, "RFQ not found");
  }
  if (!quoteResult.quote_id) {
    if (quoteResult.inv_revoked_at || String(quoteResult.inv_status || "").toLowerCase() === "revoked") {
      fail(403, "Your vendor invitation for this RFQ has been revoked.");
    }
    if (!quoteResult.inv_status || String(quoteResult.inv_status).toLowerCase() === "declined") {
      fail(403, "No active invitation exists for this vendor on this RFQ.");
    }
    if (
      quoteResult.inv_token_expires_at &&
      new Date(quoteResult.inv_token_expires_at).getTime() <= Date.now()
    ) {
      fail(403, "Your vendor invitation for this RFQ has expired.");
    }
    const lockedErr = getRfqSubmissionRejectionReason(
      { status: quoteResult.rfq_status, submission_deadline: quoteResult.rfq_deadline,
        submission_closes_at: quoteResult.rfq_closes_at, created_at: quoteResult.rfq_created_at },
      quoteResult.req_status ? { status: quoteResult.req_status } : undefined
    );
    fail(400, lockedErr || "This RFQ is closed, awarded, cancelled, or expired and cannot accept quotations.");
  }

  await audit("QUOTE_SUBMITTED", "quote", quoteResult.quote_id, {
    orgId: rfq.org_id,
    userId: authUser?.id,
    details: {
      total_paise: total,
      vendor_id: vendor.id,
      auth_mode: authMode,
      submission_outcome: quoteResult.submission_outcome || submissionOutcome,
      vendor_source: isExternalVendor ? "external" : "nanjilbuilds",
      business_name: isExternalVendor ? submitterBusinessName : vendor.name,
      contact_person: isExternalVendor ? submitterContactName : vendor.contact_person || null,
      phone_masked: maskVendorPhone(isExternalVendor ? submitterPhone : vendor.phone),
    },
  });

  const committedQuoteRow = await sqlOne<any>(`select * from quotes where id = $1`, [quoteResult.quote_id]);
  if (committedQuoteRow) {
    await emitIntegrationEventBestEffort({
      orgId: rfq.org_id,
      eventType: "quote.received",
      entityType: "quote",
      entityId: quoteResult.quote_id,
      eventId: `evt_quote_${quoteResult.quote_id}`,
      deferDelivery: typeof after === "function" ? task => after(task) : undefined,
      rfq,
      reqRow,
      quote: committedQuoteRow,
    });
  }

  return json({
    status: "success",
    id: quoteResult.quote_id,
    quote_id: quoteResult.quote_id,
    quote_number: quoteResult.quote_number,
    submission_outcome: quoteResult.submission_outcome || submissionOutcome,
    revision_number: nextRevisionNumber,
    previous_quote_id: previousQuoteId,
    subtotal_paise: subtotal,
    tax_paise: tax,
    delivery_paise: delivery,
    other_charges_paise: otherCharges,
    total_paise: total,
    total_inr: money(total),
    payment_terms: quoteResult.payment_terms || paymentTerms,
    delivery_timeline: deliveryTimeline,
    delivery_location: deliveryLocation,
    delivery_terms: deliveryTerms,
    valid_until: validUntil,
    line_items_count: requestedLines.length,
  });
}

// Approval requests are separate from POs. Their state is derived from the exact
// immutable quote revision, the live policy and its distinct approvals.
const approvalQueueSql = `select a.quote_id, a.org_id, a.requested_by, a.quote_revision, a.total_paise,
       a.reason, a.created_at, r.id as rfq_id, r.rfq_number, q.quote_number,
       coalesce(v.name, 'Supplier') as vendor_name, requester.full_name as requester_name,
       p.id as po_id, p.po_number,
       cb_quote_required_approvals(a.org_id, q.total_paise) as required_approvals,
       count(d.approver_user_id)::int as approvals_recorded,
       coalesce(bool_or(d.approver_user_id = $2), false) as approved_by_me,
       case when p.id is not null then 'issued'
            when a.quote_revision <> coalesce(q.revision_number, 1) or a.total_paise <> q.total_paise
              or not cb_quote_approval_eligible(a.org_id, a.quote_id) then 'stale'
            when count(d.approver_user_id) >= cb_quote_required_approvals(a.org_id, q.total_paise) then 'ready'
            else 'pending' end as approval_status
       from quote_approval_requests a
       join quotes q on q.id = a.quote_id
       join rfqs r on r.id = q.rfq_id and r.org_id = a.org_id
       join users requester on requester.id = a.requested_by
       left join vendors v on v.id = q.vendor_id
       left join purchase_orders p on p.quote_id = a.quote_id and p.org_id = a.org_id
       left join quote_approval_decisions d on d.quote_id = a.quote_id
       where a.org_id = $1 and ($3::text is null or r.id = $3)
       group by a.quote_id, r.id, q.id, v.id, requester.id, p.id
       order by a.created_at desc, a.quote_id`;

async function readQuoteApprovalQueue(orgId: string, userId: string, rfqId?: string) {
  const rows = await sql<any>(approvalQueueSql, [orgId, userId, rfqId || null]);
  return rows.map((a) => ({
    ...a,
    quote_revision: num(a.quote_revision),
    total_paise: num(a.total_paise),
    total_inr: money(a.total_paise),
    required_approvals: num(a.required_approvals),
    approvals_recorded: num(a.approvals_recorded),
    approved_by_me: Boolean(a.approved_by_me),
    created_at: iso(a.created_at),
  }));
}

async function listQuoteApprovalQueue(user: SessionUser) {
  requireRole(user, ["buyer", "builder", "approver", "viewer"]);
  const approvals = await readQuoteApprovalQueue(user.org_id, user.id);
  return json({ approvals });
}

async function recordQuoteApprovalAction(user: SessionUser, quoteId: string, action: "request" | "approve", body: any) {
  requireRole(user, action === "request" ? ["buyer", "builder"] : ["approver"]);
  const reason = body?.reason == null ? null : String(body.reason).trim().slice(0, 2000) || null;
  const result = await sqlOne<any>(
    `select cb_quote_approval_action($1, $2, $3, $4, $5) as outcome`,
    [user.org_id, user.id, quoteId, action, reason],
    { readOnly: false }
  );
  switch (result?.outcome) {
    case "forbidden": fail(403, "Only an authorized builder or distinct same-company approver can perform this action."); break;
    case "not_found": fail(404, "Quote not found"); break;
    case "stale": fail(409, "This quotation has changed, expired, or is no longer eligible. Review the current quotation."); break;
    case "not_required": fail(409, "This quotation does not require manual approval."); break;
    case "no_request": fail(409, "A builder must request approval first."); break;
    case "approval_complete": fail(409, "The required approvals have already been recorded."); break;
    case "requested":
    case "approved":
    case "existing": break;
    default: fail(500, "Could not confirm the approval action.");
  }
  const rows = await readQuoteApprovalQueue(user.org_id, user.id);
  const approval = rows.find((a) => a.quote_id === quoteId);
  if (!approval) fail(409, "This approval request is no longer available.");
  return json({ status: "success", outcome: result.outcome, approval });
}

async function compareQuotes(user: SessionUser, rfqId: string) {
  let rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [rfqId]);
  if (!rfq) rfq = await sqlOne<any>(`select * from rfqs where rfq_number = $1`, [rfqId]);
  if (!rfq) fail(404, "RFQ not found");
  if (user.role !== "admin" && rfq.org_id !== user.org_id) fail(404, "RFQ not found");

  const purchaseOrders = await sql<any>(
    `select id as po_id, po_number, status, quote_id, total_paise from purchase_orders where org_id = $1 and rfq_id = $2 order by created_at, id`,
    [rfq.org_id, rfq.id]
  );
  const comparison = await buildRfqComparisonData(rfq);
  const policyOrg = await sqlOne<any>(`select * from organizations where id = $1`, [rfq.org_id]);
  const approvalQueue = await readQuoteApprovalQueue(rfq.org_id, user.id, rfq.id);
  const byQuote = new Map(approvalQueue.map((approval) => [approval.quote_id, approval]));
  return json({
    ...comparison,
    comparison_matrix: comparison.comparison_matrix.map((q: any) => ({
      ...q,
      required_approvals: approvalRequirement(policyOrg, num(q.total_paise)).required,
      approval_request: byQuote.get(q.quote_id) || null,
    })),
    purchase_orders: purchaseOrders.map((po) => ({
      ...po,
      total_paise: num(po.total_paise),
      total_inr: money(po.total_paise),
    })),
  });
}

async function rejectQuote(user: SessionUser, quoteId: string, body: any) {
  requireBuilder(user);
  const quote = await sqlOne<any>(`select * from quotes where id = $1`, [quoteId]);
  if (!quote) fail(404, "Quote not found");
  const rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [quote.rfq_id]);
  if (!rfq) fail(404, "RFQ not found");
  if (user.role !== "admin" && user.role !== "platform_admin" && rfq.org_id !== user.org_id) {
    fail(404, "Quote not found or not owned by user organization");
  }
  const curStatus = String(quote.status || "").trim().toLowerCase();
  if (curStatus === "awarded") fail(400, "An awarded quotation cannot be rejected.");
  if (curStatus === "rejected" || curStatus === "cancelled") {
    fail(400, `Quotation is already '${curStatus}'.`);
  }
  const reason = body?.reason !== undefined && body?.reason !== null ? String(body.reason).trim().slice(0, 2000) || null : null;
  const updated = await sqlOne<any>(
    `update quotes
     set status = 'rejected', rejected_at = now(), rejected_by = $1, rejection_reason = $2, updated_at = now()
     where id = $3 and lower(status) not in ('awarded', 'rejected', 'cancelled')
     returning *`,
    [user.id, reason, quote.id]
  );
  // A concurrent award/rejection may have committed after the initial read.
  // PostgreSQL rechecks this predicate after a conflicting row lock releases.
  if (!updated) fail(409, "Quotation changed during review. Refresh before trying again.");
  await audit("QUOTE_REJECTED", "quote", quote.id, {
    orgId: rfq.org_id,
    userId: user.id,
    details: { quote_number: quote.quote_number, reason },
  });
  return json({
    status: "success",
    quote_id: updated.id,
    quote_number: updated.quote_number,
    quote_status: updated.status,
    rejected_at: iso(updated.rejected_at),
    rejection_reason: updated.rejection_reason || null,
  });
}

async function awardQuote(user: SessionUser, quoteId: string, body: any) {
  const isAdmin = user.role === "admin";
  const quoteLookup = await sqlOne<any>(`select * from quotes where id = $1`, [quoteId]);
  if (!quoteLookup) fail(404, "Quote not found");

  const policyRfq = quoteLookup.rfq_id
    ? await sqlOne<any>(`select * from rfqs where id = $1`, [quoteLookup.rfq_id])
    : null;
  const policyOrg = policyRfq?.org_id
    ? await sqlOne<any>(`select * from organizations where id = $1`, [policyRfq.org_id])
    : null;
  if (!policyRfq || (!isAdmin && policyRfq.org_id !== user.org_id)) fail(404, "Quote not found");
  const { required: requiredApprovals } = approvalRequirement(policyOrg, num(quoteLookup.total_paise));
  // A request already made must follow the pre-PO flow. Preserve the original
  // direct approval route for old approver/API workflows without such a request.
  const request = requiredApprovals > 0
    ? await sqlOne<any>(`select quote_id from quote_approval_requests where quote_id = $1 and org_id = $2`, [quoteId, policyRfq.org_id])
    : null;
  if (requiredApprovals > 0 && !request && !["approver", "admin", "platform_admin"].includes(user.role)) {
    fail(
      403,
      `This purchase of ${money(quoteLookup.total_paise)} requires ${requiredApprovals} authorized builder approver(s). Request approval before issuing the PO.`
    );
  }
  if (request) {
    requireRole(user, ["buyer", "builder", "approver"]);
    const ready = await sqlOne<any>(
      `select cb_quote_preapproval_ready($1, $2, $3) as ready`, [user.org_id, quoteId, requiredApprovals]
    );
    if (!ready?.ready) fail(409, "Await the required approvals of the current quotation revision before issuing a PO.");
  }

  let awarded: any;
  try {
    awarded = await awardQuoteCore({
      quoteId,
      actorUserId: user.id,
      actorOrgId: user.org_id,
      isAdmin,
      notes: body?.notes ? String(body.notes) : null,
      creditFirstApproval: !request,
      useQuotePreapproval: Boolean(request),
    });
  } catch (error: any) {
    if (error instanceof PurchaseAwardError) fail(error.status, error.message);
    throw error;
  }

  try {
    const awardedPoRow = await sqlOne<any>(`select * from purchase_orders where id = $1 or po_number = $1`, [awarded.po_id]);
    if (awardedPoRow && awardedPoRow.status === "issued") {
      const awardedRfq = awardedPoRow.rfq_id
        ? await sqlOne<any>(`select * from rfqs where id = $1`, [awardedPoRow.rfq_id])
        : null;
      const awardedReq = awardedRfq?.requirement_id
        ? await sqlOne<any>(`select * from requirements where id = $1`, [awardedRfq.requirement_id])
        : null;
      await emitIntegrationEventBestEffort({
        orgId: user.org_id,
        eventType: "purchase_order.created",
        entityType: "purchase_order",
        entityId: awardedPoRow.id,
        rfq: awardedRfq,
        reqRow: awardedReq,
        po: awardedPoRow,
      });
    }
  } catch {
    // Outbound integration events are best-effort and must never block an award.
  }

  return json(awarded);
}

async function approvePurchaseOrder(user: SessionUser, poId: string, body: any) {
  requireRole(user, ["approver"]);
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  if (String(po.status || "").toLowerCase() !== "pending_approval") {
    fail(400, "This Purchase Order is not awaiting approval.");
  }
  if (po.org_id !== user.org_id && user.role !== "admin") {
    fail(403, "Access denied to this Purchase Order");
  }
  const required = num(po.required_approvals) || 1;
  const existing = await sqlOne<any>(
    `select id from purchase_order_approvals where purchase_order_id = $1 and approver_user_id = $2`,
    [po.id, user.id]
  );
  if (existing) fail(400, "You have already recorded an approval for this Purchase Order.");
  const countRow = await sqlOne<any>(
    `select count(*)::int as c from purchase_order_approvals where purchase_order_id = $1 and decision = 'approved'`,
    [po.id]
  );
  let approvedCount = num(countRow?.c);
  if (approvedCount >= required) {
    fail(400, "This Purchase Order already has the required approvals.");
  }
  const reason = body?.reason ? String(body.reason).trim().slice(0, 2000) : null;
  await sql(
    `insert into purchase_order_approvals (
       id, purchase_order_id, approver_user_id, approval_level, decision, reason,
       created_at, updated_at
     ) values ($1, $2, $3, $4, 'approved', $5, now(), now())`,
    [newId("poa"), po.id, user.id, approvedCount + 1, reason],
    { readOnly: false }
  );
  approvedCount += 1;
  const issued = approvedCount >= required;
  if (issued) {
    await sql(
      `update purchase_orders
       set status = 'issued', approval_status = 'approved', updated_at = now()
       where id = $1`,
      [po.id],
      { readOnly: false }
    );
    try {
      await sql(
        `update purchase_order_revisions
         set status = 'approved', approved_by = $1, approved_at = now(), updated_at = now()
         where purchase_order_id = $2 and revision_number = coalesce($3, 1)`,
        [user.id, po.id, num(po.revision) || 1],
        { readOnly: false }
      );
    } catch {
      // Revision history is additive.
    }
  }
  await audit(issued ? "PURCHASE_ORDER_APPROVED" : "PURCHASE_ORDER_APPROVAL_RECORDED", "purchase_order", po.id, {
    orgId: user.org_id,
    userId: user.id,
    details: { approval_level: approvedCount, required_approvals: required, issued },
  });
  if (issued) {
    try {
      const rfq = po.rfq_id ? await sqlOne<any>(`select * from rfqs where id = $1`, [po.rfq_id]) : null;
      const reqRow = rfq?.requirement_id
        ? await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id])
        : null;
      await emitIntegrationEventBestEffort({
        orgId: po.org_id,
        eventType: "purchase_order.created",
        entityType: "purchase_order",
        entityId: po.id,
        rfq,
        reqRow,
        po: { ...po, status: "issued" },
      });
    } catch {
      // Best-effort outbound event.
    }
  }
  return json({
    status: "success",
    po_id: po.id,
    po_status: issued ? "issued" : "pending_approval",
    approval_status: issued ? "approved" : "pending",
    approvals_recorded: approvedCount,
    required_approvals: required,
    issued,
  });
}

async function listPurchaseOrderApprovals(user: SessionUser, poId: string) {
  const po = await resolveAccessiblePo(user, poId);
  const rows = await sql<any>(
    `select * from purchase_order_approvals where purchase_order_id = $1 order by approval_level asc`,
    [po.id]
  );
  return json({
    po_id: po.id,
    required_approvals: num(po.required_approvals),
    approval_status: po.approval_status || "not_required",
    approvals: rows.map((r) => ({
      id: r.id,
      approver_user_id: r.approver_user_id,
      approval_level: num(r.approval_level),
      decision: r.decision,
      reason: r.reason || null,
      created_at: iso(r.created_at),
    })),
  });
}

async function revisePurchaseOrder(user: SessionUser, poId: string, body: any) {
  requireRole(user, ["approver"]);
  const reason = String(body?.reason || "").trim();
  if (!reason) fail(400, "A revision reason is required.");
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  if (po.org_id !== user.org_id && user.role !== "admin") {
    fail(403, "Access denied to this Purchase Order");
  }
  const currentStatus = String(po.status || "").toLowerCase();
  if (["cancelled", "delivered", "pending_approval", "rejected"].includes(currentStatus)) {
    fail(400, `Cannot revise a ${po.status} Purchase Order.`);
  }

  const sets: string[] = [];
  const params: any[] = [];
  const setField = (col: string, value: any) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (body?.delivery_address !== undefined) setField("delivery_address", String(body.delivery_address || "").trim());
  if (body?.delivery_date !== undefined) setField("delivery_date", body.delivery_date || null);
  if (body?.expected_delivery_date !== undefined) setField("expected_delivery_date", body.expected_delivery_date || null);
  if (body?.payment_terms !== undefined) setField("payment_terms", String(body.payment_terms || "").trim());
  if (body?.notes !== undefined) setField("notes", String(body.notes || "").trim());

  const lineUpdates = Array.isArray(body?.items) ? body.items : [];
  const receivedTotals = lineUpdates.length > 0 ? await getEffectiveReceiptTotals(po.id) : new Map();
  const seenLines = new Set<string>();
  for (const line of lineUpdates) {
    const itemId = String(line?.purchase_order_item_id || "");
    if (!itemId) fail(400, "Each revised line requires purchase_order_item_id.");
    if (seenLines.has(itemId)) fail(400, "Duplicate purchase_order_item_id in revision.");
    seenLines.add(itemId);
    const item = await sqlOne<any>(
      `select * from purchase_order_items where id = $1 and purchase_order_id = $2`,
      [itemId, po.id]
    );
    if (!item) fail(400, `PO line item '${itemId}' not found on this PO.`);
    const quantity = line?.quantity === undefined || line?.quantity === null ? num(item.quantity) : Number(line.quantity);
    const price = line?.unit_price_paise === undefined || line?.unit_price_paise === null ? num(item.unit_price_paise) : Number(line.unit_price_paise);
    if (!Number.isSafeInteger(quantity) || quantity < 1) fail(400, "Revised quantity must be at least 1.");
    if (!Number.isSafeInteger(price) || price < 0) fail(400, "Revised unit price cannot be negative.");
    // Existing expressly approved excess receipts are preserved. A revision
    // cannot lower the order below accepted quantities.
    if (quantity < num(item.quantity) && quantity < (receivedTotals.get(itemId)?.accepted_qty || 0)) {
      fail(400, "Revised quantity cannot be below the quantity already accepted.");
    }
    const base = quantity * price;
    if (!Number.isSafeInteger(base)) fail(400, "Revised line total is too large.");
    const tax = Math.trunc((base * num(item.tax_rate_bps)) / 10000);
    await sql(
      `update purchase_order_items
       set quantity = $1, unit_price_paise = $2, tax_basis_paise = $3,
           tax_paise = $4, total_paise = $5
       where id = $6 and purchase_order_id = $7`,
      [quantity, price, base, tax, base + tax, itemId, po.id],
      { readOnly: false }
    );
  }
  if (lineUpdates.length > 0) {
    const allItems = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
    const subtotal = allItems.reduce((sum, it) => sum + num(it.quantity) * num(it.unit_price_paise), 0);
    const tax = allItems.reduce((sum, it) => sum + num(it.tax_paise), 0);
    const total = subtotal + tax + num(po.delivery_paise) + num(po.other_charges_paise);
    if (!Number.isSafeInteger(total)) fail(400, "Revised Purchase Order total is too large.");
    const commitments = await getPoFinancialCommitments(po.id);
    if (total < Math.max(commitments.paid, commitments.approvedInvoices)) {
      fail(400, "Revised Purchase Order total cannot be below recorded payments or approved invoice amounts.");
    }
    setField("subtotal_paise", subtotal);
    setField("tax_paise", tax);
    setField("total_paise", total);
  }
  const nextRevision = (num(po.revision) || 1) + 1;
  setField("revision", nextRevision);
  params.push(po.id);
  await sql(
    `update purchase_orders set ${sets.join(", ")}, updated_at = now() where id = $${params.length}`,
    params,
    { readOnly: false }
  );

  const revised = await sqlOne<any>(`select * from purchase_orders where id = $1`, [po.id]);
  let revisionId = newId("por");
  try {
    const snapshot = await buildPoSnapshot(revised);
    await sql(
      `insert into purchase_order_revisions (
         id, purchase_order_id, revision_number, status, reason, snapshot_json,
         created_by, approved_by, approved_at, created_at, updated_at
       ) values ($1, $2, $3, 'approved', $4, $5, $6, $7, now(), now(), now())`,
      [revisionId, po.id, nextRevision, reason.slice(0, 2000), JSON.stringify(snapshot), user.id, user.id],
      { readOnly: false }
    );
  } catch {
    revisionId = "";
  }
  await audit("PURCHASE_ORDER_REVISED", "purchase_order", po.id, {
    orgId: user.org_id,
    userId: user.id,
    details: { revision: nextRevision, reason, total_paise: num(revised?.total_paise) },
  });
  return json({
    status: "success",
    po_id: po.id,
    po_number: revised?.po_number || po.po_number,
    revision: nextRevision,
    revision_id: revisionId || null,
    total_paise: num(revised?.total_paise),
    total_inr: money(revised?.total_paise),
  });
}

async function listPurchaseOrderRevisions(user: SessionUser, poId: string) {
  const po = await resolveAccessiblePo(user, poId);
  const rows = await sql<any>(
    `select * from purchase_order_revisions where purchase_order_id = $1 order by revision_number asc`,
    [po.id]
  );
  return json({
    po_id: po.id,
    current_revision: num(po.revision) || 1,
    revisions: rows.map((r) => ({
      id: r.id,
      revision_number: num(r.revision_number),
      status: r.status,
      reason: r.reason || null,
      created_by: r.created_by || null,
      approved_by: r.approved_by || null,
      approved_at: iso(r.approved_at),
      created_at: iso(r.created_at),
      snapshot: (() => {
        try {
          return JSON.parse(r.snapshot_json);
        } catch {
          return null;
        }
      })(),
    })),
  });
}

const PO_ALLOWED_TRANSITIONS: Record<string, string[]> = {
  pending_approval: [],
  issued: ["acknowledged", "part_delivered", "delivered", "cancelled"],
  acknowledged: ["part_delivered", "delivered", "cancelled"],
  part_delivered: ["delivered"],
  delivered: [],
  cancelled: [],
};

const PO_DELIVERY_STATUSES = new Set([
  "pending",
  "confirmed",
  "processing",
  "ready_for_dispatch",
  "dispatched",
  "in_transit",
  "partially_delivered",
  "delivered",
  "delivery_issue",
  "cancelled",
]);

const VENDOR_DELIVERY_STATUSES = new Set([
  "confirmed",
  "processing",
  "ready_for_dispatch",
  "dispatched",
  "in_transit",
  "partially_delivered",
  "delivery_issue",
]);

function parseJsonColumn(value: any, fallback: any) {
  if (!value) return fallback;
  if (typeof value === "object") return value;
  try {
    return JSON.parse(String(value));
  } catch {
    return fallback;
  }
}

async function serializePoDelivery(po: any) {
  let delivery: any = null;
  let events: any[] = [];
  try {
    delivery = await sqlOne<any>(
      `select * from purchase_order_deliveries where purchase_order_id = $1`,
      [po.id]
    );
    events = await sql<any>(
      `select * from purchase_order_delivery_events
       where purchase_order_id = $1 order by created_at asc`,
      [po.id]
    );
  } catch {
    delivery = null;
    events = [];
  }
  const history = events.map((ev) => ({
    id: ev.id,
    status: ev.status,
    tracking_ref: ev.tracking_ref || null,
    carrier: ev.carrier || null,
    note: ev.note || null,
    delivered_quantities: parseJsonColumn(ev.delivered_quantities_json, []),
    actor_user_id: ev.actor_user_id || null,
    actor_role: ev.actor_role || null,
    created_at: iso(ev.created_at),
  }));
  if (!delivery) {
    return {
      id: null,
      purchase_order_id: po.id,
      status: po.delivery_status || "pending",
      tracking_ref: null,
      carrier: null,
      vehicle_notes: null,
      expected_delivery_date: iso(po.expected_delivery_date || po.delivery_date),
      dispatched_at: null,
      delivered_at: null,
      status_updated_at: iso(po.delivery_status_updated_at),
      last_delivered_quantities: [],
      history,
    };
  }
  return {
    id: delivery.id,
    purchase_order_id: po.id,
    status: delivery.status || "pending",
    tracking_ref: delivery.tracking_ref || null,
    carrier: delivery.carrier || null,
    vehicle_notes: delivery.vehicle_notes || null,
    expected_delivery_date: iso(delivery.expected_delivery_date),
    dispatched_at: iso(delivery.dispatched_at),
    delivered_at: iso(delivery.delivered_at),
    status_updated_at: iso(delivery.status_updated_at),
    last_delivered_quantities: parseJsonColumn(delivery.last_delivered_quantities_json, []),
    history,
  };
}

async function serializePoEvents(poId: string) {
  try {
    const rows = await sql<any>(
      `select * from purchase_order_events where purchase_order_id = $1 order by created_at asc`,
      [poId]
    );
    return rows.map((ev) => ({
      id: ev.id,
      event_type: ev.event_type,
      from_status: ev.from_status || null,
      to_status: ev.to_status || null,
      reason: ev.reason || null,
      payload: parseJsonColumn(ev.payload_json, null),
      actor_user_id: ev.actor_user_id || null,
      actor_role: ev.actor_role || null,
      created_at: iso(ev.created_at),
    }));
  } catch {
    return [];
  }
}

async function recordPoEvent(
  po: any,
  eventType: string,
  opts: {
    fromStatus?: string | null;
    toStatus?: string | null;
    reason?: string | null;
    payload?: any;
    actorUserId?: string | null;
    actorRole?: string | null;
  } = {}
) {
  try {
    await sql(
      `insert into purchase_order_events (
         id, purchase_order_id, org_id, vendor_id, event_type, from_status, to_status,
         reason, payload_json, actor_user_id, actor_role, created_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())`,
      [
        newId("poe"),
        po.id,
        po.org_id,
        po.vendor_id,
        eventType,
        opts.fromStatus || null,
        opts.toStatus || null,
        opts.reason ? String(opts.reason).slice(0, 2000) : null,
        opts.payload ? JSON.stringify(opts.payload) : null,
        opts.actorUserId || null,
        opts.actorRole || null,
      ],
      { readOnly: false }
    );
  } catch {
    // Order events are additive; older schemas can still complete the primary action.
  }
}

async function ensurePoDelivery(po: any) {
  let delivery = await sqlOne<any>(
    `select * from purchase_order_deliveries where purchase_order_id = $1`,
    [po.id]
  );
  if (delivery) return delivery;
  const current = String(po.delivery_status || "pending").trim().toLowerCase();
  const status = PO_DELIVERY_STATUSES.has(current) ? current : "pending";
  delivery = await sqlOne<any>(
    `insert into purchase_order_deliveries (
       id, purchase_order_id, org_id, vendor_id, status, expected_delivery_date,
       delivered_at, status_updated_at, created_at, updated_at
     ) values ($1, $2, $3, $4, $5::text, $6::date, case when $5::text = 'delivered' then now() else null end, now(), now(), now())
     returning *`,
    [newId("pod"), po.id, po.org_id, po.vendor_id, status, iso(po.expected_delivery_date || po.delivery_date)]
  );
  return delivery;
}

async function applyPoDeliveryStatus(
  po: any,
  newStatus: string,
  opts: {
    trackingRef?: string | null;
    carrier?: string | null;
    vehicleNotes?: string | null;
    expectedDeliveryDate?: string | null;
    note?: string | null;
    deliveredQuantities?: any[] | null;
    actorUserId?: string | null;
    actorRole?: string | null;
  } = {}
) {
  const delivery = await ensurePoDelivery(po);
  const previous = String(delivery.status || "pending").toLowerCase();
  const trackingRef =
    opts.trackingRef !== undefined && opts.trackingRef !== null
      ? String(opts.trackingRef).trim() || null
      : delivery.tracking_ref;
  const carrier =
    opts.carrier !== undefined && opts.carrier !== null
      ? String(opts.carrier).trim() || null
      : delivery.carrier;
  const vehicleNotes =
    opts.vehicleNotes !== undefined && opts.vehicleNotes !== null
      ? String(opts.vehicleNotes).trim() || null
      : delivery.vehicle_notes;
  const expectedDate = opts.expectedDeliveryDate || null;
  const deliveredJson =
    opts.deliveredQuantities !== null && opts.deliveredQuantities !== undefined
      ? JSON.stringify(opts.deliveredQuantities)
      : null;

  const updated = await sqlOne<any>(
    `update purchase_order_deliveries
     set status = $1::text,
         tracking_ref = $2,
         carrier = $3,
         vehicle_notes = $4,
         expected_delivery_date = coalesce($5::date, expected_delivery_date),
         dispatched_at = case when $1::text = 'dispatched' and dispatched_at is null then now() else dispatched_at end,
         delivered_at = case when $1::text = 'delivered' then now() else delivered_at end,
         last_delivered_quantities_json = coalesce($6, last_delivered_quantities_json),
         updated_by = $7,
         status_updated_at = now(),
         updated_at = now()
     where id = $8
     returning *`,
    [
      newStatus,
      trackingRef,
      carrier,
      vehicleNotes,
      expectedDate,
      deliveredJson,
      opts.actorUserId || null,
      delivery.id,
    ]
  );
  await sql(
    `update purchase_orders
     set delivery_status = $1,
         delivery_status_updated_at = now(),
         expected_delivery_date = coalesce($2::date, expected_delivery_date),
         updated_at = now()
     where id = $3`,
    [newStatus, expectedDate, po.id],
    { readOnly: false }
  );
  await sql(
    `insert into purchase_order_delivery_events (
       id, purchase_order_id, delivery_id, org_id, vendor_id, status, tracking_ref, carrier,
       note, delivered_quantities_json, actor_user_id, actor_role, created_at
     ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now())`,
    [
      newId("pde"),
      po.id,
      delivery.id,
      po.org_id,
      po.vendor_id,
      newStatus,
      trackingRef,
      carrier,
      opts.note ? String(opts.note).trim().slice(0, 2000) : previous !== newStatus ? `Status changed from ${previous} to ${newStatus}` : null,
      deliveredJson,
      opts.actorUserId || null,
      opts.actorRole || null,
    ],
    { readOnly: false }
  );
  return updated;
}

async function getEffectiveReceiptTotals(poId: string) {
  type Totals = { received_qty: number; accepted_qty: number; rejected_qty: number; damaged_qty: number };
  const totals = new Map<string, Totals>();
  let rows: any[];
  try {
    rows = await sql<any>(
      `select gi.*
       from goods_receipt_items gi
       join goods_receipt_notes g on g.id = gi.grn_id
       where g.purchase_order_id = $1
         and lower(coalesce(g.exception_status, 'none')) not in ('pending', 'rejected')`,
      [poId]
    );
  } catch {
    rows = await sql<any>(
      `select gi.*
       from goods_receipt_items gi
       join goods_receipt_notes g on g.id = gi.grn_id
       where g.purchase_order_id = $1`,
      [poId]
    );
  }
  for (const gi of rows) {
    const cur = totals.get(gi.purchase_order_item_id) || { received_qty: 0, accepted_qty: 0, rejected_qty: 0, damaged_qty: 0 };
    cur.received_qty += num(gi.received_qty);
    cur.accepted_qty += num(gi.accepted_qty);
    cur.rejected_qty += num(gi.rejected_qty);
    cur.damaged_qty += num(gi.damaged_qty);
    totals.set(gi.purchase_order_item_id, cur);
  }
  return totals;
}

async function syncPoDeliveryFromGrns(
  po: any,
  poItems: any[],
  opts: { actorUserId?: string | null; actorRole?: string | null; reason?: string | null } = {}
) {
  const totals = await getEffectiveReceiptTotals(po.id);
  const allFulfilled =
    poItems.length > 0 && poItems.every((it) => (totals.get(it.id)?.accepted_qty || 0) >= num(it.quantity));
  const anyAccepted = poItems.some((it) => (totals.get(it.id)?.accepted_qty || 0) > 0);
  const prevStatus = String(po.status || "").trim().toLowerCase();
  const nextPoStatus = allFulfilled ? "delivered" : "part_delivered";
  const targetDelivery = allFulfilled ? "delivered" : anyAccepted ? "partially_delivered" : "delivery_issue";
  const deliveredQuantities = poItems.map((it) => {
    const accepted = totals.get(it.id)?.accepted_qty || 0;
    return {
      purchase_order_item_id: it.id,
      material_name: it.material_name,
      ordered_qty: num(it.quantity),
      accepted_qty: accepted,
      remaining_qty: Math.max(0, num(it.quantity) - accepted),
    };
  });
  await applyPoDeliveryStatus(po, targetDelivery, {
    note: opts.reason || (allFulfilled ? "All ordered quantities accepted" : "Partial/exception receipt recorded"),
    deliveredQuantities,
    actorUserId: opts.actorUserId,
    actorRole: opts.actorRole,
  });
  await sql(`update purchase_orders set status = $1, updated_at = now() where id = $2`, [nextPoStatus, po.id], {
    readOnly: false,
  });
  await recordPoEvent(po, "grn_recorded", {
    fromStatus: prevStatus,
    toStatus: nextPoStatus,
    reason: opts.reason || null,
    payload: { delivery_status: targetDelivery, items: deliveredQuantities },
    actorUserId: opts.actorUserId,
    actorRole: opts.actorRole,
  });
  await afterSqlCommit(() => emitPoStatusUpdated(po.org_id, { ...po, status: nextPoStatus, delivery_status: targetDelivery }, prevStatus, nextPoStatus));
  return { allFulfilled, poStatus: nextPoStatus, deliveryStatus: targetDelivery };
}

async function resolveAccessiblePo(user: SessionUser, poId: string, opts: { forUpdate?: boolean } = {}) {
  const po = await sqlOne<any>(
    `select * from purchase_orders where id = $1 or po_number = $1${opts.forUpdate ? " for update" : ""}`,
    [poId]
  );
  if (!po) fail(404, "Purchase Order not found");
  if (user.role === "admin") return po;
  if (isVendor(user)) {
    const myVendor = await findLinkedVendorForUser(user);
    if (!myVendor || po.vendor_id !== myVendor.id) {
      fail(403, "Access denied to this Purchase Order");
    }
    return po;
  }
  if (po.org_id !== user.org_id) {
    fail(403, "Access denied to this Purchase Order");
  }
  return po;
}

function isApprovedPoInvoice(status: unknown): boolean {
  return ["approved", "part_paid", "partially_paid", "paid"].includes(String(status || "").toLowerCase());
}

async function getPoFinancialCommitments(poId: string, exceptInvoiceId?: string) {
  const payments = await sqlOne<any>(`select coalesce(sum(amount_paise), 0)::bigint as s from po_payments where purchase_order_id = $1`, [poId]);
  const invoices = await sql<any>(`select * from po_invoices where purchase_order_id = $1 order by created_at asc`, [poId]);
  return {
    paid: num(payments?.s),
    approvedInvoices: invoices.filter((inv) => inv.id !== exceptInvoiceId && isApprovedPoInvoice(inv.status))
      .reduce((sum, inv) => sum + num(inv.amount_paise), 0),
  };
}

async function assertNoCommittedPoFinances(poId: string) {
  const committed = await getPoFinancialCommitments(poId);
  if (committed.paid > 0 || committed.approvedInvoices > 0) {
    fail(400, "Cannot cancel or reject a Purchase Order with recorded payments or approved invoices.");
  }
}

async function emitPoStatusUpdated(orgId: string, poRow: any, previousStatus: string | null, newStatus: string) {
  if (!poRow) return;
  await emitIntegrationEventBestEffort({
    orgId,
    eventType: "purchase_order.status_updated",
    entityType: "purchase_order",
    entityId: poRow.id,
    po: poRow,
    extraData: { previous_status: previousStatus, new_status: newStatus },
  });
}

async function listPurchaseOrders(user: SessionUser) {
  const isAdmin = user.role === "admin";
  let params: any[] = [];
  let whereSql = "";
  if (isAdmin) {
    whereSql = "";
  } else if (isVendor(user)) {
    const vendor = await findLinkedVendorForUser(user);
    if (!vendor) return json([]);
    params = [vendor.id];
    whereSql = "where po.vendor_id = $1";
  } else {
    params = [user.org_id];
    whereSql = "where po.org_id = $1";
  }
  let rows: any[];
  try {
    rows = await sql<any>(
      `select po.*, v.name as vendor_name, v.phone as vendor_phone, v.town as vendor_town,
              p.name as project_name, p.project_code,
              rfq.rfq_number, req.requirement_code, req.title as requirement_title,
              req.source as requirement_source, req.external_id as requirement_external_id,
              intg.provider as integration_provider, intg.display_name as integration_display_name
       from purchase_orders po
       left join vendors v on v.id = po.vendor_id
       left join projects p on p.id = po.project_id
       left join rfqs rfq on rfq.id = po.rfq_id
       left join requirements req on req.id = rfq.requirement_id
       left join integrations intg on intg.id = req.integration_id
       ${whereSql}
       order by po.created_at desc`,
      params
    );
  } catch {
    rows = await sql<any>(
      `select po.*, v.name as vendor_name, v.phone as vendor_phone, v.town as vendor_town,
              p.name as project_name, p.project_code,
              rfq.rfq_number, req.requirement_code, req.title as requirement_title
       from purchase_orders po
       left join vendors v on v.id = po.vendor_id
       left join projects p on p.id = po.project_id
       left join rfqs rfq on rfq.id = po.rfq_id
       left join requirements req on req.id = rfq.requirement_id
       ${whereSql}
       order by po.created_at desc`,
      params
    ).catch(async () => {
      return sql<any>(
        `select po.*, v.name as vendor_name, v.phone as vendor_phone, v.town as vendor_town
         from purchase_orders po
         left join vendors v on v.id = po.vendor_id
         ${whereSql}
         order by po.created_at desc`,
        params
      );
    });
  }
  return json(
    rows.map((po) => ({
      id: po.id,
      po_number: po.po_number,
      rfq_id: po.rfq_id,
      rfq_number: po.rfq_number || null,
      requirement_code: po.requirement_code || null,
      requirement_title: po.requirement_title || null,
      project_id: po.project_id,
      project_name: po.project_name || "Direct Order",
      project_code: po.project_code || "",
      vendor_id: po.vendor_id,
      vendor_name: po.vendor_name || "Unknown",
      vendor_phone: po.vendor_phone || "",
      vendor_town: po.vendor_town || "",
      source_system:
        po.requirement_source && po.requirement_source !== "portal"
          ? po.integration_provider || po.requirement_source
          : "connect_and_build",
      order_origin: po.requirement_external_id ? "external_api" : "internal",
      external_po_id: po.requirement_external_id || null,
      status: po.status,
      delivery_status: po.delivery_status || "pending",
      delivery_status_updated_at: iso(po.delivery_status_updated_at),
      vendor_accepted_at: iso(po.vendor_accepted_at),
      vendor_rejected_at: iso(po.vendor_rejected_at),
      vendor_rejection_reason: po.vendor_rejection_reason || null,
      approval_status: po.approval_status || "not_required",
      required_approvals: num(po.required_approvals),
      revision: num(po.revision) || 1,
      pdf_url: po.pdf_url || `/api/v1/procurement/purchase-orders/${po.id}/pdf`,
      subtotal_paise: num(po.subtotal_paise),
      tax_paise: num(po.tax_paise),
      delivery_paise: num(po.delivery_paise),
      other_charges_paise: num(po.other_charges_paise),
      total_paise: num(po.total_paise),
      total_inr: money(po.total_paise),
      delivery_address: po.delivery_address,
      delivery_date: iso(po.delivery_date),
      expected_delivery_date: iso(po.expected_delivery_date),
      delivery_schedule_notes: po.delivery_schedule_notes || null,
      acknowledged_at: iso(po.acknowledged_at),
      created_at: iso(po.created_at),
    }))
  );
}

async function getPurchaseOrderDetail(user: SessionUser, poId: string) {
  const po = await resolveAccessiblePo(user, poId);
  const v = await sqlOne<any>(`select id, name, phone, address, town from vendors where id = $1`, [po.vendor_id]);
  const proj = await sqlOne<any>(`select id, name, project_code from projects where id = $1`, [po.project_id]);
  const rfqObj = await sqlOne<any>(`select id, rfq_number, requirement_id from rfqs where id = $1`, [po.rfq_id]).catch(
    () => sqlOne<any>(`select id, rfq_number from rfqs where id = $1`, [po.rfq_id])
  );
  const reqSourceObj = rfqObj?.requirement_id
    ? await sqlOne<any>(
        `select req.id, req.requirement_code, req.source, req.external_id, req.title, intg.provider as integration_provider
         from requirements req
         left join integrations intg on intg.id = req.integration_id
         where req.id = $1`,
        [rfqObj.requirement_id]
      ).catch(() =>
        sqlOne<any>(`select id, requirement_code, source, external_id, title from requirements where id = $1`, [rfqObj.requirement_id]).catch(
          () => null
        )
      )
    : null;
  const items = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1 order by id`, [po.id]);
  const itemMap = new Map(items.map((it) => [it.id, it]));
  const grns = await sql<any>(`select * from goods_receipt_notes where purchase_order_id = $1 order by received_at desc`, [po.id]);
  const grnTotals = new Map<string, { received_qty: number; accepted_qty: number; rejected_qty: number; damaged_qty: number }>();

  const enrichedGrns: any[] = [];
  for (const g of grns) {
    const gItems = await sql<any>(`select * from goods_receipt_items where grn_id = $1`, [g.id]);
    const effectiveGrn = !["pending", "rejected"].includes(String(g.exception_status || "none").toLowerCase());
    if (effectiveGrn) {
      for (const gi of gItems) {
        const cur = grnTotals.get(gi.purchase_order_item_id) || { received_qty: 0, accepted_qty: 0, rejected_qty: 0, damaged_qty: 0 };
        cur.received_qty += num(gi.received_qty);
        cur.accepted_qty += num(gi.accepted_qty);
        cur.rejected_qty += num(gi.rejected_qty);
        cur.damaged_qty += num(gi.damaged_qty);
        grnTotals.set(gi.purchase_order_item_id, cur);
      }
    }
    enrichedGrns.push({
      id: g.id,
      grn_number: g.grn_number,
      delivery_challan_no: g.delivery_challan_no || null,
      received_date: g.received_date ? String(g.received_date).slice(0, 10) : null,
      received_by: g.received_by,
      received_at: iso(g.received_at),
      notes: g.notes || null,
      exception_status: g.exception_status || "none",
      exception_reason: g.exception_reason || null,
      exception_reviewed_by: g.exception_reviewed_by || null,
      exception_reviewed_at: iso(g.exception_reviewed_at),
      exception_review_notes: g.exception_review_notes || null,
      items: gItems.map((gi) => ({
        id: gi.id,
        purchase_order_item_id: gi.purchase_order_item_id,
        material_name: itemMap.get(gi.purchase_order_item_id)?.material_name || null,
        ordered_qty: itemMap.get(gi.purchase_order_item_id) ? num(itemMap.get(gi.purchase_order_item_id).quantity) : null,
        received_qty: num(gi.received_qty),
        accepted_qty: num(gi.accepted_qty),
        rejected_qty: num(gi.rejected_qty),
        damaged_qty: num(gi.damaged_qty),
        shortage_qty: num(gi.shortage_qty),
        excess_qty: num(gi.excess_qty),
        remarks: gi.remarks || null,
      })),
    });
  }

  const invs = await sql<any>(`select * from po_invoices where purchase_order_id = $1 order by created_at desc`, [po.id]);
  const pays = await sql<any>(`select * from po_payments where purchase_order_id = $1 order by paid_at desc`, [po.id]);
  const paidPaise = pays.reduce((acc, p) => acc + num(p.amount_paise), 0);
  const invoicedPaise = invs.filter((i) => i.status !== "rejected").reduce((acc, i) => acc + num(i.amount_paise), 0);

  let approvals: any[] = [];
  let revisions: any[] = [];
  try {
    const approvalRows = await sql<any>(
      `select * from purchase_order_approvals where purchase_order_id = $1 order by approval_level asc`,
      [po.id]
    );
    approvals = approvalRows.map((r) => ({
      id: r.id,
      approver_user_id: r.approver_user_id,
      approval_level: num(r.approval_level),
      decision: r.decision,
      reason: r.reason || null,
      created_at: iso(r.created_at),
    }));
  } catch {
    approvals = [];
  }
  try {
    const revisionRows = await sql<any>(
      `select id, revision_number, status, reason, created_by, approved_by, approved_at, created_at
       from purchase_order_revisions where purchase_order_id = $1 order by revision_number asc`,
      [po.id]
    );
    revisions = revisionRows.map((r) => ({
      id: r.id,
      revision_number: num(r.revision_number),
      status: r.status,
      reason: r.reason || null,
      created_by: r.created_by || null,
      approved_by: r.approved_by || null,
      approved_at: iso(r.approved_at),
      created_at: iso(r.created_at),
    }));
  } catch {
    revisions = [];
  }

  const deliveryTracking = await serializePoDelivery(po);
  const poEvents = await serializePoEvents(po.id);
  const vName = po.vendor_name || v?.name || "Unknown";
  return json({
    id: po.id,
    po_number: po.po_number,
    rfq_id: po.rfq_id,
    rfq_number: po.rfq_number || rfqObj?.rfq_number || null,
    quote_id: po.quote_id || null,
    quote_number: po.quote_number || null,
    requirement_id: reqSourceObj?.id || rfqObj?.requirement_id || null,
    requirement_code: po.requirement_code || reqSourceObj?.requirement_code || null,
    requirement_title: reqSourceObj?.title || null,
    source_system:
      reqSourceObj?.source && reqSourceObj.source !== "portal"
        ? reqSourceObj.integration_provider || reqSourceObj.source
        : "connect_and_build",
    order_origin: reqSourceObj?.external_id ? "external_api" : "internal",
    external_po_id: reqSourceObj?.external_id || null,
    project_id: po.project_id,
    project_name: proj?.name || "Direct Order",
    project_code: proj?.project_code || "",
    vendor: {
      id: v?.id || "",
      name: vName,
      phone: po.vendor_phone || v?.phone || "",
      address: po.vendor_address || v?.address || "",
      town: po.vendor_town || v?.town || "",
      contact_person: po.vendor_contact_person || null,
      gstin: po.vendor_gstin || null,
    },
    builder: {
      name: po.builder_name || null,
      contact_person: po.builder_contact_person || null,
      phone: po.builder_phone || null,
      address: po.builder_address || null,
      gstin: po.builder_gstin || null,
    },
    status: po.status,
    approval_status: po.approval_status || "not_required",
    required_approvals: num(po.required_approvals),
    revision: num(po.revision) || 1,
    approvals,
    revisions,
    can_approve:
      String(po.status || "").toLowerCase() === "pending_approval" &&
      user.role === "approver" &&
      !approvals.some((a) => a.approver_user_id === user.id),
    subtotal_paise: num(po.subtotal_paise),
    tax_paise: num(po.tax_paise),
    delivery_paise: num(po.delivery_paise),
    other_charges_paise: num(po.other_charges_paise),
    total_paise: num(po.total_paise),
    total_inr: money(po.total_paise),
    delivery_address: po.delivery_address,
    delivery_date: iso(po.delivery_date),
    expected_delivery_date: iso(po.expected_delivery_date),
    delivery_schedule_notes: po.delivery_schedule_notes || null,
    quoted_delivery_location: po.quoted_delivery_location || null,
    quoted_delivery_terms: po.quoted_delivery_terms || null,
    quoted_delivery_timeline: po.quoted_delivery_timeline || null,
    delivery_status: po.delivery_status || "pending",
    delivery_status_updated_at: iso(po.delivery_status_updated_at),
    delivery_tracking: deliveryTracking,
    vendor_accepted_at: iso(po.vendor_accepted_at),
    vendor_rejected_at: iso(po.vendor_rejected_at),
    vendor_rejection_reason: po.vendor_rejection_reason || null,
    events: poEvents,
    acknowledged_at: iso(po.acknowledged_at),
    cancelled_at: iso(po.cancelled_at),
    cancellation_reason: po.cancellation_reason || null,
    payment_terms: po.payment_terms || null,
    notes: po.notes || null,
    pdf_url: po.pdf_url || `/api/v1/procurement/purchase-orders/${po.id}/pdf`,
    created_at: iso(po.created_at),
    items: items.map((it) => {
      const t = grnTotals.get(it.id) || { received_qty: 0, accepted_qty: 0, rejected_qty: 0, damaged_qty: 0 };
      const qty = num(it.quantity);
      return {
        id: it.id,
        material_name: it.material_name,
        material_id: it.material_id || null,
        category_id: it.category_id || null,
        subcategory_id: it.subcategory_id || null,
        material_code: it.material_code || null,
        brand: it.brand || null,
        manufacturer: it.manufacturer || null,
        variant: it.variant || null,
        sku: it.sku || null,
        spec_notes: it.spec_notes || null,
        quantity: qty,
        unit: it.unit,
        unit_price_paise: num(it.unit_price_paise),
        unit_price_inr: money(it.unit_price_paise),
        tax_rate_bps: num(it.tax_rate_bps),
        tax_rate: `${num(it.tax_rate_bps) / 100}%`,
        tax_paise: num(it.tax_paise),
        total_paise: num(it.total_paise),
        total_inr: money(it.total_paise),
        received_qty: t.received_qty,
        accepted_qty: t.accepted_qty,
        rejected_qty: t.rejected_qty,
        damaged_qty: t.damaged_qty,
        remaining_qty: Math.max(0, qty - t.accepted_qty),
      };
    }),
    grns: enrichedGrns,
    invoices: invs.map((inv) => ({
      id: inv.id,
      invoice_number: inv.invoice_number,
      invoice_date: iso(inv.invoice_date),
      amount_paise: num(inv.amount_paise),
      amount_inr: money(inv.amount_paise),
      status: inv.status,
      notes: inv.notes || null,
      reviewed_at: iso(inv.reviewed_at),
      created_at: iso(inv.created_at),
    })),
    payments: pays.map((pay) => ({
      id: pay.id,
      invoice_id: pay.invoice_id || null,
      payment_reference: pay.payment_reference,
      payment_mode: pay.payment_mode,
      amount_paise: num(pay.amount_paise),
      amount_inr: money(pay.amount_paise),
      paid_at: iso(pay.paid_at),
      notes: pay.notes || null,
    })),
    financial_summary: {
      total_paise: num(po.total_paise),
      invoiced_paise: invoicedPaise,
      paid_paise: paidPaise,
      balance_paise: Math.max(0, num(po.total_paise) - paidPaise),
    },
  });
}

async function downloadPurchaseOrderPdf(user: SessionUser, poId: string) {
  const po = await sqlOne<any>(
    `select po.*, o.name as buyer_org_name,
            p.name as project_name, p.project_code,
            rfq.rfq_number, q.quote_number,
            v.name as vendor_name, v.contact_person as vendor_contact,
            v.phone as vendor_phone, v.town as vendor_town, v.address as vendor_address
     from purchase_orders po
     left join organizations o on o.id = po.org_id
     left join projects p on p.id = po.project_id
     left join rfqs rfq on rfq.id = po.rfq_id
     left join quotes q on q.id = po.quote_id
     left join vendors v on v.id = po.vendor_id
     where po.id = $1 or po.po_number = $1`,
    [poId]
  );
  if (!po) fail(404, "Purchase Order not found");

  if (user.role !== "admin") {
    if (isVendor(user)) {
      const myVendor = await resolveVendorForUser(user);
      if (po.vendor_id !== myVendor.id) fail(403, "Access denied to this Purchase Order");
    } else if (po.org_id !== user.org_id) {
      fail(403, "Access denied to this Purchase Order");
    }
  }

  const items = await sql<any>(
    `select * from purchase_order_items where purchase_order_id = $1 order by id`,
    [po.id]
  );

  const pdfBuffer = buildPurchaseOrderPdf({
    po_number: po.po_number,
    status: po.status,
    issued_date: (iso(po.created_at) || new Date().toISOString()).split("T")[0],
    delivery_date: po.delivery_date ? (iso(po.delivery_date) || "").split("T")[0] : null,
    delivery_address: po.delivery_address || "",
    payment_terms: po.payment_terms || "Immediate on delivery",
    notes: po.notes || null,
    buyer_org_name: po.buyer_org_name || "Connect and Build Builder",
    project_name: po.project_name || "Direct Project",
    project_code: po.project_code || null,
    rfq_number: po.rfq_number || null,
    quote_number: po.quote_number || null,
    vendor_name: po.vendor_name || "Supplier",
    vendor_contact: po.vendor_contact || null,
    vendor_phone: po.vendor_phone || null,
    vendor_town: po.vendor_town || null,
    vendor_address: po.vendor_address || null,
    subtotal_paise: num(po.subtotal_paise),
    tax_paise: num(po.tax_paise),
    delivery_paise: num(po.delivery_paise),
    total_paise: num(po.total_paise),
    items: items.map((it) => ({
      material_name: it.material_name,
      quantity: num(it.quantity),
      unit: it.unit,
      unit_price_paise: num(it.unit_price_paise),
      tax_rate_bps: num(it.tax_rate_bps),
      tax_paise: num(it.tax_paise),
      total_paise: num(it.total_paise),
    })),
  });

  return new NextResponse(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${po.po_number}.pdf"`,
      "Cache-Control": "no-store",
    },
  });
}

async function acknowledgePurchaseOrder(user: SessionUser, poId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin") {
    fail(403, "Only the awarded vendor or an admin can acknowledge this PO.");
  }
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const curStatus = String(po.status || "").trim().toLowerCase();
  if (curStatus !== "issued" && curStatus !== "acknowledged") {
    fail(400, `Cannot acknowledge or reschedule a PO in '${curStatus}' status.`);
  }
  const expDate = body.expected_delivery_date ? String(body.expected_delivery_date).trim() || null : null;
  const schedNotes = body.delivery_schedule_notes !== undefined ? String(body.delivery_schedule_notes || "").trim() || null : null;
  const extraNotes = body.notes ? String(body.notes).trim() : null;
  const updated = await sqlOne<any>(
    `update purchase_orders
     set status = 'acknowledged',
         acknowledged_at = coalesce(acknowledged_at, now()),
         acknowledged_by = coalesce(acknowledged_by, $1),
         expected_delivery_date = coalesce(nullif($2, '')::date, expected_delivery_date),
         delivery_schedule_notes = coalesce($3, delivery_schedule_notes),
         notes = coalesce($4, notes),
         updated_at = now()
     where id = $5
     returning *`,
    [user.id, expDate || "", schedNotes, extraNotes, po.id]
  );
  await audit("PO_ACKNOWLEDGED", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { po_number: po.po_number, expected_delivery_date: expDate },
  });
  await afterSqlCommit(() => emitPoStatusUpdated(po.org_id, updated, curStatus, "acknowledged"));
  return json({
    status: "success",
    id: updated.id,
    po_number: updated.po_number,
    po_status: updated.status,
    acknowledged_at: iso(updated.acknowledged_at),
    expected_delivery_date: iso(updated.expected_delivery_date),
    delivery_schedule_notes: updated.delivery_schedule_notes || null,
  });
}

async function vendorAcceptPurchaseOrder(user: SessionUser, poId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin" && user.role !== "platform_admin") {
    fail(403, "Only the awarded vendor can accept this Purchase Order.");
  }
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const curStatus = String(po.status || "").trim().toLowerCase();
  if (curStatus === "rejected") fail(400, "A rejected Purchase Order cannot be accepted.");
  if (["cancelled", "delivered", "pending_approval"].includes(curStatus)) {
    fail(400, `Cannot accept a Purchase Order in '${curStatus}' status.`);
  }
  if (po.vendor_accepted_at) {
    return json({
      status: "success",
      accepted: true,
      id: po.id,
      po_number: po.po_number,
      po_status: po.status,
      vendor_accepted_at: iso(po.vendor_accepted_at),
      delivery_status: po.delivery_status || "confirmed",
    });
  }
  if (!["issued", "acknowledged"].includes(curStatus)) {
    fail(400, `Cannot accept a Purchase Order in '${curStatus}' status.`);
  }
  const expDate = normalizeDateInput(body?.expected_delivery_date, "expected_delivery_date");
  const schedNotes =
    body?.delivery_schedule_notes !== undefined && body?.delivery_schedule_notes !== null
      ? String(body.delivery_schedule_notes).trim().slice(0, 1000) || null
      : null;
  const extraNotes = body?.notes ? String(body.notes).trim().slice(0, 2000) : null;
  const updated = await sqlOne<any>(
    `update purchase_orders
     set status = case when status = 'issued' then 'acknowledged' else status end,
         acknowledged_at = case when status = 'issued' then now() else coalesce(acknowledged_at, now()) end,
         acknowledged_by = case when status = 'issued' then $1 else coalesce(acknowledged_by, $1) end,
         vendor_accepted_at = now(),
         expected_delivery_date = coalesce($2::date, expected_delivery_date),
         delivery_schedule_notes = coalesce($3, delivery_schedule_notes),
         notes = coalesce($4, notes),
         updated_at = now()
     where id = $5
     returning *`,
    [user.id, expDate, schedNotes, extraNotes, po.id]
  );
  await applyPoDeliveryStatus(po, "confirmed", {
    expectedDeliveryDate: expDate,
    note: "Purchase Order accepted by vendor",
    actorUserId: user.id,
    actorRole: user.role,
  });
  await recordPoEvent(po, "po_accepted", {
    fromStatus: curStatus,
    toStatus: updated?.status || "acknowledged",
    reason: extraNotes || "Vendor accepted Purchase Order",
    actorUserId: user.id,
    actorRole: user.role,
  });
  await audit("PO_ACCEPTED", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { po_number: po.po_number, expected_delivery_date: expDate },
  });
  return json({
    status: "success",
    accepted: true,
    id: po.id,
    po_number: po.po_number,
    po_status: updated?.status || "acknowledged",
    vendor_accepted_at: iso(updated?.vendor_accepted_at) || new Date().toISOString(),
    delivery_status: "confirmed",
    expected_delivery_date: expDate || iso(updated?.expected_delivery_date),
  });
}

async function vendorRejectPurchaseOrder(user: SessionUser, poId: string, body: any) {
  if (!isVendor(user) && user.role !== "admin" && user.role !== "platform_admin") {
    fail(403, "Only the awarded vendor can reject this Purchase Order.");
  }
  const reason = String(body?.reason || "").trim();
  if (!reason) fail(400, "A rejection reason is required.");
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const curStatus = String(po.status || "").trim().toLowerCase();
  if (["delivered", "cancelled", "rejected"].includes(curStatus)) {
    fail(400, `Cannot reject a Purchase Order in '${curStatus}' status.`);
  }
  if (po.vendor_accepted_at) {
    fail(400, "This Purchase Order has already been accepted and cannot be rejected.");
  }
  if (!["issued", "acknowledged"].includes(curStatus)) {
    fail(400, `Cannot reject a Purchase Order in '${curStatus}' status.`);
  }
  const existingGrn = await sqlOne<any>(
    `select id from goods_receipt_notes where purchase_order_id = $1 limit 1`,
    [po.id]
  );
  if (existingGrn) fail(400, "Goods have already been received against this Purchase Order.");
  await assertNoCommittedPoFinances(po.id);
  const updated = await sqlOne<any>(
    `update purchase_orders
     set status = 'rejected', vendor_rejected_at = now(), vendor_rejected_by = $1,
         vendor_rejection_reason = $2, updated_at = now()
     where id = $3
     returning *`,
    [user.id, reason.slice(0, 2000), po.id]
  );
  await applyPoDeliveryStatus(po, "cancelled", {
    note: `Purchase Order rejected by vendor: ${reason.slice(0, 500)}`,
    actorUserId: user.id,
    actorRole: user.role,
  });
  await recordPoEvent(po, "po_rejected", {
    fromStatus: curStatus,
    toStatus: "rejected",
    reason,
    actorUserId: user.id,
    actorRole: user.role,
  });
  await audit("PO_REJECTED_BY_VENDOR", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { po_number: po.po_number, reason: reason.slice(0, 500) },
  });
  return json({
    status: "success",
    rejected: true,
    id: po.id,
    po_number: po.po_number,
    po_status: "rejected",
    delivery_status: "cancelled",
    vendor_rejected_at: iso(updated?.vendor_rejected_at) || new Date().toISOString(),
    vendor_rejection_reason: reason.slice(0, 2000),
  });
}

async function getPoDelivery(user: SessionUser, poId: string) {
  const po = await resolveAccessiblePo(user, poId);
  const delivery = await serializePoDelivery(po);
  return json({ ...delivery, po_id: po.id, po_number: po.po_number, po_status: po.status });
}

async function updatePoDelivery(user: SessionUser, poId: string, body: any) {
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const vendorMode = isVendor(user);
  const builderMode = ["buyer", "approver", "admin", "platform_admin"].includes(user.role);
  if (!vendorMode && !builderMode) fail(403, "Not authorized to update delivery tracking.");
  const newStatus = String(body?.status || "").trim().toLowerCase();
  if (!PO_DELIVERY_STATUSES.has(newStatus)) fail(400, `Invalid delivery status '${body?.status}'.`);
  if (newStatus === "delivered") {
    fail(400, "Delivery can only be marked 'delivered' after all ordered quantities are accepted via GRN.");
  }
  if (newStatus === "pending") fail(400, "Delivery status cannot be reset to 'pending'.");
  const isPlatformAdmin = user.role === "admin" || user.role === "platform_admin";
  if (newStatus === "cancelled" && vendorMode && !isPlatformAdmin) {
    fail(403, "Only the builder can cancel delivery tracking.");
  }
  if (vendorMode && !isPlatformAdmin && !VENDOR_DELIVERY_STATUSES.has(newStatus)) {
    fail(403, `Vendors cannot set delivery status '${newStatus}'.`);
  }
  const curPoStatus = String(po.status || "").trim().toLowerCase();
  if (["pending_approval", "rejected", "cancelled"].includes(curPoStatus)) {
    fail(400, `Cannot update delivery for a Purchase Order in '${curPoStatus}' status.`);
  }
  if (curPoStatus === "delivered" && newStatus !== "delivered") {
    fail(400, "A fully delivered Purchase Order's delivery status is terminal.");
  }
  if (vendorMode && !isPlatformAdmin && curPoStatus === "issued") {
    fail(400, "Accept the Purchase Order before updating delivery status.");
  }
  const delivery = await ensurePoDelivery(po);
  const effectiveTracking =
    body?.tracking_ref !== undefined && body?.tracking_ref !== null
      ? String(body.tracking_ref).trim()
      : String(delivery.tracking_ref || "");
  if (["dispatched", "in_transit"].includes(newStatus) && !effectiveTracking) {
    fail(400, "A tracking reference is required for dispatched/in-transit updates.");
  }
  let deliveredQuantities: any[] | null = null;
  if (Array.isArray(body?.items) && body.items.length > 0) {
    const poItems = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
    const itemMap = new Map(poItems.map((it) => [it.id, it]));
    deliveredQuantities = [];
    for (const line of body.items) {
      const poiId = String(line?.purchase_order_item_id || "");
      const poi = itemMap.get(poiId);
      if (!poi) fail(404, `PO line item '${poiId}' not found on this PO.`);
      const qty = Number(line?.delivered_qty);
      if (!Number.isInteger(qty) || qty < 0) {
        fail(400, "delivered_qty must be a non-negative integer.");
      }
      deliveredQuantities.push({
        purchase_order_item_id: poiId,
        material_name: poi.material_name,
        delivered_qty: qty,
      });
    }
  }
  const expDate = normalizeDateInput(body?.expected_delivery_date, "expected_delivery_date");
  await applyPoDeliveryStatus(po, newStatus, {
    trackingRef: body?.tracking_ref !== undefined && body?.tracking_ref !== null ? String(body.tracking_ref) : undefined,
    carrier: body?.carrier !== undefined && body?.carrier !== null ? String(body.carrier) : undefined,
    vehicleNotes: body?.vehicle_notes !== undefined && body?.vehicle_notes !== null ? String(body.vehicle_notes) : undefined,
    expectedDeliveryDate: expDate,
    note: body?.note ? String(body.note).trim().slice(0, 2000) : null,
    deliveredQuantities,
    actorUserId: user.id,
    actorRole: user.role,
  });
  await recordPoEvent(po, "delivery_status_updated", {
    fromStatus: curPoStatus,
    toStatus: po.status,
    reason: body?.note ? String(body.note).trim().slice(0, 2000) : `Delivery status set to ${newStatus}`,
    payload: { delivery_status: newStatus, tracking_ref: effectiveTracking || null },
    actorUserId: user.id,
    actorRole: user.role,
  });
  await audit("PO_DELIVERY_UPDATED", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { po_number: po.po_number, delivery_status: newStatus, tracking_ref: effectiveTracking || null },
  });
  const freshPo = (await sqlOne<any>(`select * from purchase_orders where id = $1`, [po.id])) || po;
  const payload = await serializePoDelivery(freshPo);
  return json({
    ...payload,
    status: "success",
    po_id: po.id,
    po_number: po.po_number,
    delivery_status: newStatus,
    po_status: freshPo.status,
  });
}

async function updatePurchaseOrderStatus(user: SessionUser, poId: string, body: any) {
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const curStatus = String(po.status || "").trim().toLowerCase();
  const nextStatus = String(body.status || "").trim().toLowerCase();
  const allowedNext = PO_ALLOWED_TRANSITIONS[curStatus] || [];
  if (!allowedNext.includes(nextStatus)) {
    fail(400, `Invalid monotonic transition from '${curStatus}' to '${nextStatus}'. Allowed: ${allowedNext.join(", ") || "none"}`);
  }
  if (isVendor(user) && nextStatus !== "acknowledged") {
    fail(403, "Vendors can only acknowledge an issued Purchase Order. Delivery confirmation or cancellation must be done by the builder.");
  }
  if (nextStatus === "cancelled") {
    const receipt = await sqlOne<any>(`select id from goods_receipt_notes where purchase_order_id = $1 limit 1`, [po.id]);
    if (receipt) fail(400, "Cannot cancel a Purchase Order with recorded goods receipts.");
    await assertNoCommittedPoFinances(po.id);
  }
  if (nextStatus === "delivered") {
    const poItemsCheck = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
    const totalsCheck = await getEffectiveReceiptTotals(po.id);
    if (
      poItemsCheck.length === 0 ||
      !poItemsCheck.every((it) => (totalsCheck.get(it.id)?.accepted_qty || 0) >= num(it.quantity))
    ) {
      fail(400, "Purchase Order cannot be marked delivered until all ordered quantities are accepted via GRN.");
    }
  }
  const expDate = normalizeDateInput(body.expected_delivery_date, "expected_delivery_date");
  const schedNotes = body.delivery_schedule_notes ? String(body.delivery_schedule_notes).trim() : null;
  const updated = await sqlOne<any>(
    `update purchase_orders
     set status = $1::text,
         acknowledged_at = case when $1::text = 'acknowledged' then coalesce(acknowledged_at, now()) else acknowledged_at end,
         acknowledged_by = case when $1::text = 'acknowledged' then coalesce(acknowledged_by, $2) else acknowledged_by end,
         vendor_accepted_at = case when $1::text = 'acknowledged' and $7 = 'vendor' then coalesce(vendor_accepted_at, now()) else vendor_accepted_at end,
         cancelled_at = case when $1::text = 'cancelled' then coalesce(cancelled_at, now()) else cancelled_at end,
         cancellation_reason = case when $1::text = 'cancelled' and $3::text is not null then $3::text else cancellation_reason end,
         expected_delivery_date = coalesce(nullif($4, '')::date, expected_delivery_date),
         delivery_schedule_notes = coalesce($5, delivery_schedule_notes),
         notes = case when $1::text <> 'cancelled' and $3::text is not null then $3::text else notes end,
         updated_at = now()
     where id = $6
     returning *`,
    [nextStatus, user.id, body.notes ? String(body.notes).trim() : null, expDate || "", schedNotes, po.id, isVendor(user) ? "vendor" : user.role]
  );
  const deliveryTarget =
    nextStatus === "delivered"
      ? "delivered"
      : nextStatus === "part_delivered"
        ? "partially_delivered"
        : nextStatus === "cancelled"
          ? "cancelled"
          : nextStatus === "acknowledged" && ["pending", "confirmed"].includes(String(po.delivery_status || "pending"))
            ? "confirmed"
            : null;
  if (deliveryTarget) {
    await applyPoDeliveryStatus(po, deliveryTarget, {
      expectedDeliveryDate: expDate,
      note: body.notes ? String(body.notes).trim() : `Purchase Order status set to ${nextStatus}`,
      actorUserId: user.id,
      actorRole: user.role,
    });
  }
  await recordPoEvent(po, "po_status_updated", {
    fromStatus: curStatus,
    toStatus: nextStatus,
    reason: body.notes ? String(body.notes).trim() : null,
    actorUserId: user.id,
    actorRole: user.role,
  });
  await audit("PO_STATUS_UPDATED", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { po_number: po.po_number, previous_status: curStatus, new_status: nextStatus },
  });
  await afterSqlCommit(() => emitPoStatusUpdated(po.org_id, updated, curStatus, nextStatus));
  return json({ id: updated.id, po_number: updated.po_number, status: updated.status, new_status: updated.status });
}

function normalizeDateInput(value: any, label: string): string | null {
  if (value === undefined || value === null) return null;
  const raw = String(value).trim();
  if (!raw) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) fail(400, `${label} must be in YYYY-MM-DD format.`);
  const parsed = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== raw) {
    fail(400, `${label} must be a valid calendar date.`);
  }
  return raw;
}

async function serializeGrnPayload(po: any, grn: any, opts: { idempotentReplay?: boolean } = {}) {
  const poItems = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
  const poiMap = new Map(poItems.map((it) => [it.id, it]));
  const gItems = await sql<any>(`select * from goods_receipt_items where grn_id = $1 order by id`, [grn.id]);
  const totals = await getEffectiveReceiptTotals(po.id);
  const allFulfilled =
    poItems.length > 0 && poItems.every((it) => (totals.get(it.id)?.accepted_qty || 0) >= num(it.quantity));
  const freshPo = await sqlOne<any>(`select * from purchase_orders where id = $1`, [po.id]);
  return {
    status: "success",
    grn_id: grn.id,
    grn_number: grn.grn_number,
    purchase_order_id: po.id,
    po_number: po.po_number,
    po_status: freshPo?.status || po.status,
    delivery_status: freshPo?.delivery_status || po.delivery_status || "pending",
    all_fulfilled: allFulfilled,
    idempotent_replay: Boolean(opts.idempotentReplay),
    received_date: grn.received_date ? (grn.received_date instanceof Date ? grn.received_date.toISOString() : String(grn.received_date)).slice(0, 10) : null,
    received_at: iso(grn.received_at),
    received_by: grn.received_by,
    delivery_challan_no: grn.delivery_challan_no || null,
    notes: grn.notes || null,
    exception_status: grn.exception_status || "none",
    exception_reason: grn.exception_reason || null,
    exception_reviewed_by: grn.exception_reviewed_by || null,
    exception_reviewed_at: iso(grn.exception_reviewed_at),
    exception_review_notes: grn.exception_review_notes || null,
    items: gItems.map((gi) => {
      const poi = poiMap.get(gi.purchase_order_item_id);
      return {
        id: gi.id,
        purchase_order_item_id: gi.purchase_order_item_id,
        material_name: poi?.material_name || null,
        ordered_qty: poi ? num(poi.quantity) : null,
        received_qty: num(gi.received_qty),
        accepted_qty: num(gi.accepted_qty),
        rejected_qty: num(gi.rejected_qty),
        damaged_qty: num(gi.damaged_qty),
        shortage_qty: num(gi.shortage_qty),
        excess_qty: num(gi.excess_qty),
        remarks: gi.remarks || null,
      };
    }),
  };
}

/** Exact replay of the caller's persisted request content, not merely its key.
 * Missing or partial legacy receipts must not be returned as successful writes. */
function assertGrnReplayMatches(body: any, saved: any) {
  const supplied = Array.isArray(body?.items) ? body.items : [];
  const normalize = (line: any) => [
    String(line?.purchase_order_item_id || ""),
    Number(line?.received_qty),
    Number(line?.accepted_qty),
    Number(line?.rejected_qty ?? 0),
    Number(line?.damaged_qty ?? 0),
    String(line?.remarks ?? "").trim() || null,
  ];
  const canonical = (items: any[]) => items.map(normalize).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  const date = normalizeDateInput(body?.received_date, "received_date");
  const nullable = (value: any) => String(value ?? "").trim() || null;
  const savedException = String(saved.exception_status || "none") !== "none";
  const same = supplied.length > 0 && supplied.length === saved.items.length
    && JSON.stringify(canonical(supplied)) === JSON.stringify(canonical(saved.items))
    && (!date || date === saved.received_date)
    && (!nullable(body?.grn_number) || nullable(body.grn_number) === saved.grn_number)
    && nullable(body?.delivery_challan_no) === nullable(saved.delivery_challan_no)
    && nullable(body?.notes) === nullable(saved.notes)
    && (!savedException || (Boolean(body?.request_over_receipt_exception)
      && String(body?.over_receipt_reason || "").trim().slice(0, 2000) === saved.exception_reason));
  if (!same) fail(409, "Receipt key is already associated with different or incomplete receipt data. Review the existing receipt before retrying.");
}

async function createPoGrn(user: SessionUser, poId: string, body: any) {
  requireBuilder(user);
  // All receipt writes and exception reviews use the same PO lock in the
  // enclosing PostgreSQL transaction; quantities are read only after locking.
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const curStatus = String(po.status || "").trim().toLowerCase();
  const idempotencyKey = body?.idempotency_key ? String(body.idempotency_key).trim() || null : null;
  if (idempotencyKey && idempotencyKey.length > 128) fail(400, "idempotency_key cannot exceed 128 characters.");
  if (idempotencyKey) {
    const existingGrn = await sqlOne<any>(
      `select * from goods_receipt_notes where purchase_order_id = $1 and idempotency_key = $2`,
      [po.id, idempotencyKey]
    );
    if (existingGrn) {
      const payload = await serializeGrnPayload(po, existingGrn, { idempotentReplay: true });
      assertGrnReplayMatches(body, payload);
      return json(payload);
    }
  }
  if (!["issued", "acknowledged", "part_delivered"].includes(curStatus)) {
    fail(400, `Cannot record GRN when PO is in '${curStatus}' status.`);
  }
  const lines = Array.isArray(body?.items) ? body.items : [];
  if (lines.length === 0) fail(400, "At least one receipt line item is required.");
  const receivedDate = normalizeDateInput(body?.received_date, "received_date");
  const requestOverReceipt = Boolean(body?.request_over_receipt_exception);
  const overReceiptReason =
    body?.over_receipt_reason !== undefined && body?.over_receipt_reason !== null
      ? String(body.over_receipt_reason).trim().slice(0, 2000)
      : "";

  const poItems = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
  const poItemMap = new Map(poItems.map((it) => [it.id, it]));
  const acceptedSoFar = new Map<string, number>();
  for (const [itemId, t] of Array.from((await getEffectiveReceiptTotals(po.id)).entries())) {
    acceptedSoFar.set(itemId, t.accepted_qty);
  }

  const seen = new Set<string>();
  const overReceiptLines: string[] = [];
  const prepared: Array<{ line: any; poi: any; shortage: number; excess: number }> = [];
  for (const line of lines) {
    const poiId = String(line?.purchase_order_item_id || "");
    if (seen.has(poiId)) fail(400, "Duplicate purchase_order_item_id within the same GRN is not allowed.");
    seen.add(poiId);
    const poi = poItemMap.get(poiId);
    if (!poi) fail(404, `PO line item '${poiId}' not found on this PO.`);
    const recRaw = Number(line?.received_qty);
    const accRaw = Number(line?.accepted_qty);
    const rejRaw = line?.rejected_qty === undefined || line?.rejected_qty === null ? 0 : Number(line.rejected_qty);
    const dmgRaw = line?.damaged_qty === undefined || line?.damaged_qty === null ? 0 : Number(line.damaged_qty);
    if (![recRaw, accRaw, rejRaw, dmgRaw].every((n) => Number.isSafeInteger(n))) {
      fail(400, `Receipt quantities for '${poi.material_name}' must be whole numbers.`);
    }
    if (recRaw <= 0 || accRaw < 0 || rejRaw < 0 || dmgRaw < 0 || accRaw + rejRaw + dmgRaw !== recRaw) {
      fail(
        400,
        `Item '${poi.material_name}': accepted (${accRaw}) + rejected (${rejRaw}) + damaged (${dmgRaw}) must equal received (${recRaw}) with received_qty > 0.`
      );
    }
    const prevAcc = acceptedSoFar.get(poiId) || 0;
    const ordered = num(poi.quantity);
    const attempted = prevAcc + accRaw;
    if (attempted > ordered) {
      overReceiptLines.push(poi.material_name);
      if (!requestOverReceipt) {
        fail(
          400,
          `Over-receipt rejected for '${poi.material_name}': ordered ${ordered}, already accepted ${prevAcc}, attempted ${accRaw}.`
        );
      }
    }
    prepared.push({
      line: { ...line, received_qty: recRaw, accepted_qty: accRaw, rejected_qty: rejRaw, damaged_qty: dmgRaw },
      poi,
      shortage: Math.max(0, ordered - attempted),
      excess: Math.max(0, attempted - ordered),
    });
  }
  const hasException = overReceiptLines.length > 0;
  if (hasException && !overReceiptReason) {
    fail(400, "An over-receipt exception reason is required when requesting an over-receipt exception.");
  }

  const grnNumber =
    body?.grn_number && String(body.grn_number).trim()
      ? String(body.grn_number).trim()
      : await nextSequential3(`GRN-${po.po_number}-`, "goods_receipt_notes", "grn_number");
  const dup = await sqlOne<any>(
    `select id from goods_receipt_notes where purchase_order_id = $1 and grn_number = $2`,
    [po.id, grnNumber]
  );
  if (dup) fail(409, `GRN number '${grnNumber}' already exists for this PO.`);

  const grnId = newId("grn");
  let createdGrn: any = null;
  try {
    createdGrn = await sqlOne<any>(
      `insert into goods_receipt_notes (
         id, purchase_order_id, org_id, grn_number, delivery_challan_no, received_date,
         received_by, received_at, notes, idempotency_key, exception_status, exception_reason,
         created_at, updated_at
       ) values (
         $1, $2, $3, $4, $5, coalesce(nullif($6, '')::date, current_date),
         $7, now(), $8, $9, $10, $11, now(), now()
       ) returning *`,
      [
        grnId,
        po.id,
        po.org_id,
        grnNumber,
        body?.delivery_challan_no ? String(body.delivery_challan_no).trim() : null,
        receivedDate || "",
        user.id,
        body?.notes ? String(body.notes).trim() : null,
        idempotencyKey,
        hasException ? "pending" : "none",
        hasException ? overReceiptReason : null,
      ]
    );
  } catch (err: any) {
    // The transaction is aborted after a unique violation, so do not
    // attempt a replay query using that failed transaction.
    if (idempotencyKey && isUniqueViolation(err, ["uq_grn_po_idempotency", "idempotency_key"])) {
      fail(409, "Receipt key already exists. Retry the original request to recover the saved receipt.");
    }
    if (isUniqueViolation(err, ["uq_grn_po_number"])) fail(409, `GRN number '${grnNumber}' already exists for this PO.`);
    throw err;
  }

  for (const row of prepared) {
    await sql(
      `insert into goods_receipt_items (
         id, grn_id, purchase_order_item_id, received_qty, accepted_qty, rejected_qty, damaged_qty,
         shortage_qty, excess_qty, remarks
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
      [
        newId("gri"),
        grnId,
        String(row.line.purchase_order_item_id),
        row.line.received_qty,
        row.line.accepted_qty,
        row.line.rejected_qty,
        row.line.damaged_qty,
        row.shortage,
        row.excess,
        row.line.remarks ? String(row.line.remarks).trim() : null,
      ]
    );
  }

  if (hasException) {
    await recordPoEvent(po, "grn_over_receipt_exception_requested", {
      fromStatus: curStatus,
      toStatus: curStatus,
      reason: overReceiptReason,
      payload: { grn_id: grnId, grn_number: grnNumber, items: overReceiptLines },
      actorUserId: user.id,
      actorRole: user.role,
    });
    await audit("PO_GRN_OVER_RECEIPT_EXCEPTION_REQUESTED", "purchase_order", po.id, {
      orgId: po.org_id,
      userId: user.id,
      details: { grn_id: grnId, grn_number: grnNumber, reason: overReceiptReason, items: overReceiptLines },
    });
    return json(await serializeGrnPayload(po, createdGrn || { id: grnId, grn_number: grnNumber, exception_status: "pending", exception_reason: overReceiptReason }));
  }

  const synced = await syncPoDeliveryFromGrns(po, poItems, {
    actorUserId: user.id,
    actorRole: user.role,
    reason: `GRN ${grnNumber} recorded`,
  });
  await audit("PO_GRN_RECORDED", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { grn_id: grnId, grn_number: grnNumber, new_po_status: synced.poStatus },
  });
  return json(
    await serializeGrnPayload(po, createdGrn || { id: grnId, grn_number: grnNumber, received_by: user.id, received_date: receivedDate })
  );
}

async function listPoGrns(user: SessionUser, poId: string) {
  const po = await resolveAccessiblePo(user, poId);
  const grns = await sql<any>(
    `select * from goods_receipt_notes where purchase_order_id = $1 order by received_at asc`,
    [po.id]
  );
  const poItems = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
  const poiMap = new Map(poItems.map((it) => [it.id, it]));
  const runningAccepted = new Map<string, number>();
  const runningReceived = new Map<string, number>();
  const results: any[] = [];
  for (const grn of grns) {
    const isEffective = !["pending", "rejected"].includes(String(grn.exception_status || "none").toLowerCase());
    const gItems = await sql<any>(`select * from goods_receipt_items where grn_id = $1 order by id`, [grn.id]);
    const items = gItems.map((gi) => {
      const poi = poiMap.get(gi.purchase_order_item_id);
      const ordered = poi ? num(poi.quantity) : 0;
      const prevAcc = runningAccepted.get(gi.purchase_order_item_id) || 0;
      const prevRec = runningReceived.get(gi.purchase_order_item_id) || 0;
      const nextAcc = isEffective ? prevAcc + num(gi.accepted_qty) : prevAcc;
      const nextRec = isEffective ? prevRec + num(gi.received_qty) : prevRec;
      if (isEffective) {
        runningAccepted.set(gi.purchase_order_item_id, nextAcc);
        runningReceived.set(gi.purchase_order_item_id, nextRec);
      }
      return {
        id: gi.id,
        purchase_order_item_id: gi.purchase_order_item_id,
        material_name: poi?.material_name || null,
        ordered_qty: ordered,
        previous_received_qty: prevRec,
        previous_accepted_qty: prevAcc,
        received_qty: num(gi.received_qty),
        accepted_qty: num(gi.accepted_qty),
        rejected_qty: num(gi.rejected_qty),
        damaged_qty: num(gi.damaged_qty),
        shortage_qty: num(gi.shortage_qty),
        excess_qty: num(gi.excess_qty),
        total_received_qty: nextRec,
        total_accepted_qty: nextAcc,
        remaining_qty: Math.max(0, ordered - nextAcc),
        remarks: gi.remarks || null,
      };
    });
    results.push({
      id: grn.id,
      grn_number: grn.grn_number,
      delivery_challan_no: grn.delivery_challan_no || null,
      received_date: grn.received_date ? (grn.received_date instanceof Date ? grn.received_date.toISOString() : String(grn.received_date)).slice(0, 10) : null,
      received_at: iso(grn.received_at),
      received_by: grn.received_by,
      notes: grn.notes || null,
      exception_status: grn.exception_status || "none",
      exception_reason: grn.exception_reason || null,
      exception_reviewed_by: grn.exception_reviewed_by || null,
      exception_reviewed_at: iso(grn.exception_reviewed_at),
      exception_review_notes: grn.exception_review_notes || null,
      items,
    });
  }
  return json(results);
}

async function getPoGrnDetail(user: SessionUser, poId: string, grnId: string) {
  const po = await resolveAccessiblePo(user, poId);
  const grn = await sqlOne<any>(
    `select * from goods_receipt_notes
     where purchase_order_id = $1 and (id = $2 or grn_number = $2)`,
    [po.id, grnId]
  );
  if (!grn) fail(404, "GRN not found on this PO.");
  return json(await serializeGrnPayload(po, grn));
}

async function reviewPoGrnException(user: SessionUser, poId: string, grnId: string, body: any) {
  requireBuilder(user);
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const grn = await sqlOne<any>(
    `select * from goods_receipt_notes
     where purchase_order_id = $1 and (id = $2 or grn_number = $2)`,
    [po.id, grnId]
  );
  if (!grn) fail(404, "GRN not found on this PO.");
  const decision = String(body?.decision || "").trim().toLowerCase();
  if (decision !== "approved" && decision !== "rejected") {
    fail(400, "decision must be 'approved' or 'rejected'.");
  }
  if (decision === "approved" && ["cancelled", "rejected", "pending_approval"].includes(String(po.status || "").toLowerCase())) {
    fail(400, "Cannot approve a receipt exception for a cancelled, rejected or unissued Purchase Order.");
  }
  const curExc = String(grn.exception_status || "none").toLowerCase();
  if (curExc !== "pending") {
    fail(400, `GRN has no pending over-receipt exception (current: '${curExc}').`);
  }
  const notes = body?.notes ? String(body.notes).trim().slice(0, 2000) : null;
  const updatedGrn = await sqlOne<any>(
    `update goods_receipt_notes
     set exception_status = $1, exception_reviewed_by = $2, exception_reviewed_at = now(),
         exception_review_notes = $3, updated_at = now()
     where id = $4
     returning *`,
    [decision, user.id, notes, grn.id]
  );
  if (decision === "approved") {
    const poItems = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1`, [po.id]);
    await syncPoDeliveryFromGrns(po, poItems, {
      actorUserId: user.id,
      actorRole: user.role,
      reason: `Over-receipt exception approved for GRN ${grn.grn_number}`,
    });
  } else {
    await recordPoEvent(po, "grn_exception_rejected", {
      fromStatus: po.status,
      toStatus: po.status,
      reason: notes || `Over-receipt exception rejected for GRN ${grn.grn_number}`,
      payload: { grn_id: grn.id, grn_number: grn.grn_number },
      actorUserId: user.id,
      actorRole: user.role,
    });
  }
  await audit("PO_GRN_EXCEPTION_REVIEWED", "purchase_order", po.id, {
    orgId: po.org_id,
    userId: user.id,
    details: { grn_id: grn.id, grn_number: grn.grn_number, decision, notes },
  });
  return json(await serializeGrnPayload(po, updatedGrn || { ...grn, exception_status: decision, exception_review_notes: notes }));
}

async function listVendorPurchaseOrders(user: SessionUser) {
  if (!isVendor(user)) fail(403, "Vendor access required.");
  const vendor = await findLinkedVendorForUser(user);
  if (!vendor) return json([]);
  const pos = await sql<any>(
    `select * from purchase_orders where vendor_id = $1 order by created_at desc`,
    [vendor.id]
  );
  const results: any[] = [];
  for (const po of pos) {
    const items = await sql<any>(`select * from purchase_order_items where purchase_order_id = $1 order by id`, [po.id]);
    const delivery = await serializePoDelivery(po);
    results.push({
      id: po.id,
      po_number: po.po_number,
      rfq_id: po.rfq_id,
      rfq_number: po.rfq_number || null,
      quote_id: po.quote_id,
      quote_number: po.quote_number || null,
      status: po.status,
      delivery_status: po.delivery_status || "pending",
      vendor_accepted_at: iso(po.vendor_accepted_at),
      vendor_rejected_at: iso(po.vendor_rejected_at),
      vendor_rejection_reason: po.vendor_rejection_reason || null,
      total_paise: num(po.total_paise),
      total_inr: money(po.total_paise),
      delivery_address: po.delivery_address,
      expected_delivery_date: iso(po.expected_delivery_date),
      delivery,
      items: items.map((it) => ({
        id: it.id,
        material_name: it.material_name,
        quantity: num(it.quantity),
        unit: it.unit,
        unit_price_paise: num(it.unit_price_paise),
        brand: it.brand || null,
        sku: it.sku || null,
      })),
      pdf_url: po.pdf_url || `/api/v1/procurement/purchase-orders/${po.id}/pdf`,
      created_at: iso(po.created_at),
    });
  }
  return json(results);
}

async function getProcurementHistory(user: SessionUser, searchParams: URLSearchParams) {
  const rfqFilter = (searchParams.get("rfq_id") || "").trim();
  const poFilter = (searchParams.get("po_id") || "").trim();
  const vendorFilterParam = (searchParams.get("vendor_id") || "").trim();
  const statusFilter = (searchParams.get("status") || "").trim().toLowerCase();
  const qNorm = (searchParams.get("q") || "").trim().toLowerCase();
  const limit = Math.min(200, Math.max(1, Number(searchParams.get("limit") || 50) || 50));
  const offset = Math.max(0, Number(searchParams.get("offset") || 0) || 0);

  let scopedVendorId: string | null = null;
  const where: string[] = [];
  const params: any[] = [];
  const add = (sqlFragment: string, value: any) => {
    params.push(value);
    where.push(sqlFragment.replace("?", `$${params.length}`));
  };
  if (user.role === "admin" || user.role === "platform_admin") {
    // Admins see all organisations for procurement oversight.
  } else if (isVendor(user)) {
    const vendor = await findLinkedVendorForUser(user);
    if (!vendor) return json({ filters: {}, total: 0, count: 0, limit, offset, orders: [], records: [], events: [] });
    scopedVendorId = vendor.id;
    add("po.vendor_id = ?", vendor.id);
  } else {
    add("po.org_id = ?", user.org_id);
  }
  if (rfqFilter) add("po.rfq_id = ?", rfqFilter);
  if (poFilter) {
    params.push(poFilter);
    const ph = `$${params.length}`;
    where.push(`(po.id = ${ph} or po.po_number = ${ph})`);
  }
  if (vendorFilterParam) {
    if (user.role !== "admin" && user.role !== "platform_admin") {
      if (scopedVendorId && vendorFilterParam !== scopedVendorId) {
        return json({ filters: {}, total: 0, count: 0, limit, offset, orders: [], records: [], events: [] });
      }
      if (!scopedVendorId) add("po.vendor_id = ?", vendorFilterParam);
    } else {
      add("po.vendor_id = ?", vendorFilterParam);
    }
  }
  if (statusFilter) {
    params.push(statusFilter);
    const ph1 = `$${params.length}`;
    params.push(statusFilter);
    const ph2 = `$${params.length}`;
    where.push(`(lower(coalesce(po.status, '')) = ${ph1} or lower(coalesce(po.delivery_status, '')) = ${ph2})`);
  }
  let orders: any[];
  try {
    orders = await sql<any>(
      `select po.*, v.name as vendor_current_name, v.town as vendor_current_town,
              v.phone as vendor_current_phone, v.contact_person as vendor_current_contact,
              v.address as vendor_current_address, v.gstin as vendor_current_gstin,
              p.name as project_name, p.project_code,
              rfq.rfq_number as rfq_number_join, rfq.title as rfq_title,
              rfq.status as rfq_status, rfq.submission_deadline,
              rfq.created_at as rfq_created_at,
              req.id as req_id, req.requirement_code as req_code_join,
              req.title as req_title, req.status as req_status,
              req.delivery_address as req_delivery_address,
              req.delivery_date as req_delivery_date
       from purchase_orders po
       left join vendors v on v.id = po.vendor_id
       left join projects p on p.id = po.project_id
       left join rfqs rfq on rfq.id = po.rfq_id
       left join requirements req on req.id = rfq.requirement_id
       ${where.length ? `where ${where.join(" and ")}` : ""}
       order by po.created_at desc`,
      params
    );
  } catch {
    orders = await sql<any>(
      `select po.*, v.name as vendor_current_name, v.town as vendor_current_town,
              v.phone as vendor_current_phone, v.contact_person as vendor_current_contact,
              v.address as vendor_current_address
       from purchase_orders po
       left join vendors v on v.id = po.vendor_id
       ${where.length ? `where ${where.join(" and ")}` : ""}
       order by po.created_at desc`,
      params
    );
  }
  const records: any[] = [];
  const allEvents: any[] = [];
  for (const po of orders) {
    if (scopedVendorId && po.vendor_id !== scopedVendorId) continue;
    const [items, quoteRowsAll, inviteRowsAll] = await Promise.all([
      sql<any>(`select * from purchase_order_items where purchase_order_id = $1 order by id`, [po.id]),
      po.rfq_id
        ? sql<any>(`select * from quotes where rfq_id = $1 order by created_at asc`, [po.rfq_id]).catch(() => [])
        : Promise.resolve([]),
      po.rfq_id
        ? sql<any>(`select * from rfq_vendor_invitations where rfq_id = $1 order by created_at asc`, [po.rfq_id]).catch(() => [])
        : Promise.resolve([]),
    ]);
    const quoteRows = scopedVendorId ? quoteRowsAll.filter((qq) => qq.vendor_id === scopedVendorId) : quoteRowsAll;
    const inviteRows = scopedVendorId ? inviteRowsAll.filter((ii) => ii.vendor_id === scopedVendorId) : inviteRowsAll;
    const searchBlob = [
      po.po_number,
      po.rfq_number || po.rfq_number_join || "",
      po.quote_number || "",
      po.vendor_name || po.vendor_current_name || "",
      po.builder_name || "",
      po.project_name || "",
      po.project_code || "",
      po.req_title || "",
      po.req_code_join || "",
      ...items.map((it) => `${it.material_name} ${it.sku || ""} ${it.brand || ""}`),
      ...quoteRows.map((qq) => qq.quote_number || ""),
    ]
      .join(" ")
      .toLowerCase();
    if (qNorm && !searchBlob.includes(qNorm)) continue;

    const delivery = await serializePoDelivery(po);
    const poEvents = await serializePoEvents(po.id);
    const grnRows = await sql<any>(
      `select * from goods_receipt_notes where purchase_order_id = $1 order by received_at asc`,
      [po.id]
    ).catch(() => []);
    const grnList: any[] = [];
    for (const g of grnRows) {
      const gItems = await sql<any>(`select * from goods_receipt_items where grn_id = $1 order by id`, [g.id]);
      const poiMap = new Map(items.map((it) => [it.id, it]));
      grnList.push({
        id: g.id,
        grn_number: g.grn_number,
        delivery_challan_no: g.delivery_challan_no || null,
        received_date: g.received_date ? String(g.received_date).slice(0, 10) : null,
        received_by: g.received_by,
        received_at: iso(g.received_at),
        notes: g.notes || null,
        exception_status: g.exception_status || "none",
        exception_reason: g.exception_reason || null,
        exception_reviewed_by: g.exception_reviewed_by || null,
        exception_reviewed_at: iso(g.exception_reviewed_at),
        exception_review_notes: g.exception_review_notes || null,
        items: gItems.map((gi) => {
          const poi = poiMap.get(gi.purchase_order_item_id);
          return {
            id: gi.id,
            purchase_order_item_id: gi.purchase_order_item_id,
            material_name: poi?.material_name || null,
            ordered_qty: poi ? num(poi.quantity) : null,
            received_qty: num(gi.received_qty),
            accepted_qty: num(gi.accepted_qty),
            rejected_qty: num(gi.rejected_qty),
            damaged_qty: num(gi.damaged_qty),
            shortage_qty: num(gi.shortage_qty),
            excess_qty: num(gi.excess_qty),
            remarks: gi.remarks || null,
          };
        }),
      });
    }
    const invs = await sql<any>(
      `select * from po_invoices where purchase_order_id = $1 order by created_at asc`,
      [po.id]
    ).catch(() => []);
    const pays = await sql<any>(
      `select * from po_payments where purchase_order_id = $1 order by paid_at asc`,
      [po.id]
    ).catch(() => []);

    const timeline: any[] = [];
    if (po.rfq_id) {
      timeline.push({
        entity_type: "rfq",
        entity_id: po.rfq_id,
        event: "rfq_created",
        at: iso(po.rfq_created_at),
        status: po.rfq_status || null,
      });
    }
    for (const inv of inviteRows) {
      timeline.push({
        entity_type: "rfq_invitation",
        entity_id: inv.id,
        vendor_id: inv.vendor_id,
        event: "vendor_invited",
        status: inv.status,
        at: iso(inv.created_at),
      });
    }
    for (const qq of quoteRows) {
      timeline.push({
        entity_type: "quote",
        entity_id: qq.id,
        quote_number: qq.quote_number,
        vendor_id: qq.vendor_id,
        event: num(qq.revision_number) > 1 ? "quote_revised" : "quote_submitted",
        revision_number: num(qq.revision_number) || 1,
        previous_quote_id: qq.previous_quote_id || null,
        status: qq.status,
        total_paise: num(qq.total_paise),
        at: iso(qq.created_at),
      });
      if (qq.awarded_at) {
        timeline.push({
          entity_type: "quote",
          entity_id: qq.id,
          event: "quote_awarded",
          status: qq.status,
          at: iso(qq.awarded_at),
          actor_user_id: qq.awarded_by || null,
        });
      }
      if (qq.rejected_at) {
        timeline.push({
          entity_type: "quote",
          entity_id: qq.id,
          event: "quote_rejected",
          status: qq.status,
          at: iso(qq.rejected_at),
          reason: qq.rejection_reason || null,
          actor_user_id: qq.rejected_by || null,
        });
      }
    }
    for (const ev of poEvents) {
      timeline.push({
        entity_type: "purchase_order",
        entity_id: po.id,
        po_number: po.po_number,
        event: ev.event_type,
        status: ev.to_status,
        reason: ev.reason,
        actor_user_id: ev.actor_user_id,
        actor_role: ev.actor_role,
        at: ev.created_at,
      });
    }
    for (const ev of delivery.history || []) {
      timeline.push({
        entity_type: "delivery",
        entity_id: delivery.id || po.id,
        event: "delivery_status",
        status: ev.status,
        tracking_ref: ev.tracking_ref,
        note: ev.note,
        actor_user_id: ev.actor_user_id,
        actor_role: ev.actor_role,
        at: ev.created_at,
      });
    }
    for (const g of grnList) {
      timeline.push({
        entity_type: "grn",
        entity_id: g.id,
        grn_number: g.grn_number,
        event: "grn_recorded",
        status: g.exception_status,
        at: g.received_at,
      });
    }
    for (const inv of invs) {
      timeline.push({
        entity_type: "po_invoice",
        entity_id: inv.id,
        event: "invoice_submitted",
        status: inv.status,
        amount_paise: num(inv.amount_paise),
        at: iso(inv.created_at),
      });
    }
    for (const pay of pays) {
      timeline.push({
        entity_type: "po_payment",
        entity_id: pay.id,
        event: "payment_recorded",
        status: "recorded",
        amount_paise: num(pay.amount_paise),
        at: iso(pay.paid_at),
      });
    }
    timeline.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
    for (const ev of timeline) {
      ev.po_id = po.id;
      allEvents.push(ev);
    }
    const awardedQuote = quoteRows.find((qq) => qq.id === po.quote_id);
    records.push({
      po_id: po.id,
      po_number: po.po_number,
      status: po.status,
      delivery_status: delivery.status,
      subtotal_paise: num(po.subtotal_paise),
      tax_paise: num(po.tax_paise),
      delivery_paise: num(po.delivery_paise),
      other_charges_paise: num(po.other_charges_paise),
      total_paise: num(po.total_paise),
      total_inr: money(po.total_paise),
      created_at: iso(po.created_at),
      vendor_accepted_at: iso(po.vendor_accepted_at),
      vendor_rejected_at: iso(po.vendor_rejected_at),
      vendor_rejection_reason: po.vendor_rejection_reason || null,
      builder: {
        org_id: po.org_id,
        name: po.builder_name || null,
        contact_person: po.builder_contact_person || null,
        phone: po.builder_phone || null,
        address: po.builder_address || null,
        gstin: po.builder_gstin || null,
      },
      project: {
        id: po.project_id || null,
        name: po.project_name || (po.project_id ? null : "Direct Order"),
        project_code: po.project_code || null,
      },
      requirement: {
        id: po.req_id || null,
        requirement_code: po.requirement_code || po.req_code_join || null,
        title: po.req_title || null,
        status: po.req_status || null,
        delivery_address: po.req_delivery_address || null,
        delivery_date: iso(po.req_delivery_date),
      },
      rfq: {
        id: po.rfq_id || null,
        rfq_number: po.rfq_number || po.rfq_number_join || null,
        title: po.rfq_title || null,
        status: po.rfq_status || null,
        submission_deadline: iso(po.submission_deadline),
        created_at: iso(po.rfq_created_at),
      },
      vendor: {
        id: po.vendor_id,
        name: po.vendor_name || po.vendor_current_name || null,
        town: po.vendor_town || po.vendor_current_town || null,
        phone: po.vendor_phone || po.vendor_current_phone || null,
        contact_person: po.vendor_contact_person || po.vendor_current_contact || null,
        address: po.vendor_address || po.vendor_current_address || null,
        gstin: po.vendor_gstin || po.vendor_current_gstin || null,
      },
      invitations: inviteRows.map((inv) => ({
        id: inv.id,
        vendor_id: inv.vendor_id,
        status: inv.status,
        first_opened_at: iso(inv.first_opened_at),
        first_responded_at: iso(inv.first_responded_at),
      })),
      quotes: quoteRows.map((qq) => ({
        id: qq.id,
        quote_id: qq.id,
        quote_number: qq.quote_number,
        vendor_id: qq.vendor_id,
        status: qq.status,
        revision_number: num(qq.revision_number) || 1,
        previous_quote_id: qq.previous_quote_id || null,
        submission_outcome: qq.submission_outcome || null,
        subtotal_paise: num(qq.subtotal_paise),
        tax_paise: num(qq.tax_paise),
        delivery_paise: num(qq.delivery_paise),
        other_charges_paise: num(qq.other_charges_paise),
        total_paise: num(qq.total_paise),
        valid_until: iso(qq.valid_until),
        delivery_timeline: qq.delivery_timeline || null,
        delivery_location: qq.delivery_location || null,
        delivery_terms: qq.delivery_terms || null,
        payment_terms: qq.payment_terms || null,
        notes: qq.notes || null,
        created_at: iso(qq.created_at),
        awarded_at: iso(qq.awarded_at),
        awarded_by: qq.awarded_by || null,
        rejected_at: iso(qq.rejected_at),
        rejected_by: qq.rejected_by || null,
        rejection_reason: qq.rejection_reason || null,
      })),
      award: {
        quote_id: po.quote_id,
        quote_number: po.quote_number || awardedQuote?.quote_number || null,
        rfq_id: po.rfq_id,
        rfq_number: po.rfq_number || po.rfq_number_join || null,
        po_id: po.id,
        po_number: po.po_number,
        awarded_at: iso(awardedQuote?.awarded_at) || iso(po.created_at),
        awarded_by: awardedQuote?.awarded_by || po.created_by || null,
      },
      purchase_order: {
        id: po.id,
        po_number: po.po_number,
        status: po.status,
        delivery_status: po.delivery_status || "pending",
        quote_id: po.quote_id,
        rfq_id: po.rfq_id,
        vendor_id: po.vendor_id,
        project_id: po.project_id,
        delivery_address: po.delivery_address,
        delivery_date: iso(po.delivery_date),
        expected_delivery_date: iso(po.expected_delivery_date),
        delivery_schedule_notes: po.delivery_schedule_notes || null,
        payment_terms: po.payment_terms || null,
        notes: po.notes || null,
        delivery_status_updated_at: iso(po.delivery_status_updated_at),
        pdf_url: po.pdf_url || `/api/v1/procurement/purchase-orders/${po.id}/pdf`,
        items: items.map((it) => ({
          id: it.id,
          material_name: it.material_name,
          material_id: it.material_id || null,
          category_id: it.category_id || null,
          subcategory_id: it.subcategory_id || null,
          material_code: it.material_code || null,
          brand: it.brand || null,
          manufacturer: it.manufacturer || null,
          variant: it.variant || null,
          sku: it.sku || null,
          quantity: num(it.quantity),
          unit: it.unit,
          unit_price_paise: num(it.unit_price_paise),
          tax_rate_bps: num(it.tax_rate_bps),
          tax_paise: num(it.tax_paise),
          total_paise: num(it.total_paise),
        })),
      },
      delivery,
      order_events: poEvents,
      grns: grnList,
      invoices: invs.map((inv) => ({
        id: inv.id,
        invoice_number: inv.invoice_number,
        invoice_date: iso(inv.invoice_date),
        amount_paise: num(inv.amount_paise),
        status: inv.status,
        notes: inv.notes || null,
        created_at: iso(inv.created_at),
      })),
      payments: pays.map((pay) => ({
        id: pay.id,
        invoice_id: pay.invoice_id || null,
        payment_reference: pay.payment_reference,
        payment_mode: pay.payment_mode,
        amount_paise: num(pay.amount_paise),
        paid_at: iso(pay.paid_at),
        notes: pay.notes || null,
      })),
      timeline,
    });
  }
  const total = records.length;
  const page = records.slice(offset, offset + limit);
  const pageIds = new Set(page.map((r) => r.po_id));
  const pageEvents = allEvents.filter((e) => pageIds.has(e.po_id));
  return json({
    filters: {
      rfq_id: rfqFilter || null,
      po_id: poFilter || null,
      vendor_id: vendorFilterParam || null,
      status: statusFilter || null,
      q: qNorm || null,
    },
    total,
    count: page.length,
    limit,
    offset,
    orders: page,
    records: page,
    events: pageEvents,
  });
}

async function submitPoInvoice(user: SessionUser, poId: string, body: any) {
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  if (["cancelled", "rejected", "pending_approval"].includes(String(po.status || "").trim().toLowerCase())) {
    fail(400, "Cannot submit an invoice for a cancelled, rejected or unissued Purchase Order.");
  }
  const invoiceNumber = String(body.invoice_number || "").trim();
  if (!invoiceNumber) fail(400, "invoice_number is required.");
  const amtPaise =
    body.amount_paise !== undefined && body.amount_paise !== null
      ? Math.trunc(num(body.amount_paise))
      : Math.round(num(body.amount_inr) * 100);
  if (amtPaise <= 0) fail(400, "Invoice amount must be positive.");

  const dup = await sqlOne<any>(
    `select id from po_invoices where purchase_order_id = $1 and invoice_number = $2`,
    [po.id, invoiceNumber]
  );
  if (dup) fail(409, `Invoice number '${invoiceNumber}' already exists on this PO.`);

  const invId = newId("inv");
  const invDate = body.invoice_date ? String(body.invoice_date).trim() || null : null;
  await sql(
    `insert into po_invoices (id, purchase_order_id, vendor_id, invoice_number, invoice_date, amount_paise, status, submitted_by, notes, created_at, updated_at)
     values ($1, $2, $3, $4, nullif($5, '')::date, $6, 'submitted', $7, $8, now(), now())`,
    [invId, po.id, po.vendor_id, invoiceNumber, invDate || "", amtPaise, user.id, body.notes ? String(body.notes).trim() : null]
  );
  return json({ id: invId, invoice_number: invoiceNumber, amount_paise: amtPaise, amount_inr: money(amtPaise), status: "submitted" });
}

async function reviewPoInvoice(user: SessionUser, poId: string, invId: string, body: any) {
  // Same PO lock as recordPoPayment; an invoice cannot be rejected while a
  // concurrent payment is being committed against it.
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const inv = await sqlOne<any>(`select * from po_invoices where id = $1 and purchase_order_id = $2`, [invId, po.id]);
  if (!inv) fail(404, "Invoice not found on this PO.");
  const decision = String(body.decision || "").trim().toLowerCase();
  if (decision !== "approved" && decision !== "rejected") fail(400, "decision must be 'approved' or 'rejected'.");
  if (inv.status === "paid") fail(400, "Cannot review an invoice already marked as paid.");
  if (decision === "approved") {
    if (["cancelled", "rejected", "pending_approval"].includes(String(po.status || "").toLowerCase())) {
      fail(400, "Cannot approve an invoice for a cancelled, rejected or unissued Purchase Order.");
    }
    const committed = await getPoFinancialCommitments(po.id, inv.id);
    if (committed.approvedInvoices + num(inv.amount_paise) > num(po.total_paise)) {
      fail(400, "Approved invoice amounts cannot exceed the Purchase Order total.");
    }
  }
  if (decision === "rejected") {
    const paid = await sqlOne<any>(`select coalesce(sum(amount_paise), 0)::bigint as s from po_payments where invoice_id = $1`, [inv.id]);
    if (num(paid?.s) > 0) fail(400, "Cannot reject an invoice with recorded payments.");
  }

  const updated = await sqlOne<any>(
    `update po_invoices set status = $1, reviewed_by = $2, reviewed_at = now(), notes = coalesce($3, notes), updated_at = now()
     where id = $4 returning *`,
    [decision, user.id, body.notes ? String(body.notes).trim() : null, inv.id]
  );
  return json({ id: updated.id, status: updated.status, reviewed_at: iso(updated.reviewed_at) });
}

async function recordPoPayment(user: SessionUser, poId: string, body: any) {
  // Serialize payments, receipt updates and invoice reviews by PO. An
  // independent HTTP locking SELECT would release its lock too early.
  const po = await resolveAccessiblePo(user, poId, { forUpdate: true });
  const payRef = String(body.payment_reference || "").trim();
  if (!payRef) fail(400, "payment_reference is required.");
  const amtPaise =
    body.amount_paise !== undefined && body.amount_paise !== null
      ? Number(body.amount_paise)
      : Math.round(num(body.amount_inr) * 100);
  if (!Number.isSafeInteger(amtPaise) || amtPaise <= 0) fail(400, "Payment amount must be positive whole paise.");

  const linkedInvId: string | null = body.invoice_id ? String(body.invoice_id) : null;
  const mode = String(body.payment_mode || "bank_transfer").trim();
  const notes = body.notes ? String(body.notes).trim() : null;
  const existing = await sqlOne<any>(
    `select * from po_payments where purchase_order_id = $1 and payment_reference = $2`,
    [po.id, payRef]
  );
  const paidSumRow = await sqlOne<any>(`select coalesce(sum(amount_paise), 0)::bigint as s from po_payments where purchase_order_id = $1`, [po.id]);
  const alreadyPaid = num(paidSumRow?.s);
  if (existing) {
    if (num(existing.amount_paise) !== amtPaise || (existing.invoice_id || null) !== linkedInvId ||
        existing.payment_mode !== mode || (existing.notes || null) !== (notes || null)) {
      fail(409, `Payment reference '${payRef}' already recorded with different payment data on this PO.`);
    }
    return json({
      id: existing.id, payment_reference: payRef, amount_paise: amtPaise, amount_inr: money(amtPaise),
      total_paid_paise: alreadyPaid, balance_paise: Math.max(0, num(po.total_paise) - alreadyPaid),
      idempotent_replay: true,
    });
  }
  if (["cancelled", "rejected", "pending_approval"].includes(String(po.status || "").trim().toLowerCase())) {
    fail(400, "Cannot record payment on a cancelled, rejected or unissued Purchase Order.");
  }
  if (alreadyPaid + amtPaise > num(po.total_paise)) {
    fail(400, `Over-payment rejected: PO total ${num(po.total_paise)} paise, already paid ${alreadyPaid} paise, attempted ${amtPaise} paise.`);
  }

  // Unallocated/advance payments without an invoice remain supported.
  let invRemaining: number | null = null;
  if (linkedInvId) {
    const inv = await sqlOne<any>(`select * from po_invoices where id = $1 and purchase_order_id = $2`, [linkedInvId, po.id]);
    if (!inv) fail(404, "Referenced invoice not found on this PO.");
    if (!["approved", "part_paid", "partially_paid"].includes(String(inv.status || "").toLowerCase())) {
      fail(400, "Payments can only be linked to an approved invoice with an outstanding balance.");
    }
    const invPaidRow = await sqlOne<any>(`select coalesce(sum(amount_paise), 0)::bigint as s from po_payments where invoice_id = $1`, [linkedInvId]);
    invRemaining = num(inv.amount_paise) - num(invPaidRow?.s);
    if (amtPaise > invRemaining) fail(400, `Invoice over-payment rejected: outstanding balance is ${Math.max(0, invRemaining)} paise.`);
  }

  const payId = newId("pay");
  try {
    await sql(
      `insert into po_payments (id, purchase_order_id, invoice_id, payment_reference, payment_mode, amount_paise, paid_at, recorded_by, notes, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, now(), $7, $8, now(), now())`,
      [payId, po.id, linkedInvId, payRef, mode, amtPaise, user.id, notes]
    );
  } catch (err: any) {
    if (isUniqueViolation(err, ["uq_po_payment_ref", "payment_reference"])) {
      fail(409, "Payment reference already exists. Retry the original request to recover the saved payment.");
    }
    throw err;
  }
  if (linkedInvId && invRemaining === amtPaise) {
    await sql(`update po_invoices set status = 'paid', updated_at = now() where id = $1`, [linkedInvId]);
  }
  return json({
    id: payId,
    payment_reference: payRef,
    amount_paise: amtPaise,
    amount_inr: money(amtPaise),
    total_paid_paise: alreadyPaid + amtPaise,
    balance_paise: Math.max(0, num(po.total_paise) - (alreadyPaid + amtPaise)),
    idempotent_replay: false,
  });
}

async function purchaseManagementSummary(user: SessionUser) {
  const isAdmin = user.role === "admin";
  const params: any[] = isAdmin ? [] : [user.org_id];
  const orgWhere = isAdmin ? "" : "where r.org_id = $1";
  const poWhere = isAdmin ? "" : "where po.org_id = $1";
  const projWhere = isAdmin ? "" : "where p.org_id = $1";

  const [projects, requirements, pos] = await Promise.all([
    sql<any>(
      `select p.*, (select count(*)::int from requirements r where r.project_id = p.id) as requirements_count,
              (select count(*)::int from purchase_orders po where po.project_id = p.id) as pos_count
       from projects p ${projWhere} order by p.created_at desc`,
      params
    ),
    sql<any>(
      `select r.*, p.name as project_name, p.project_code, o.name as org_name,
              (select count(*)::int from requirement_line_items rli where rli.requirement_id = r.id) as items_count,
              rfq.id as rfq_id, rfq.rfq_number, rfq.status as rfq_status,
              (select count(*)::int from quotes q where q.rfq_id = rfq.id) as quotes_count
       from requirements r
       left join projects p on p.id = r.project_id
       left join organizations o on o.id = r.org_id
       left join lateral (
         select id, rfq_number, status from rfqs where requirement_id = r.id order by created_at desc limit 1
       ) rfq on true
       ${orgWhere}
       order by r.created_at desc`,
      params
    ),
    sql<any>(
      `select po.*, v.name as vendor_name, v.town as vendor_town, v.phone as vendor_phone,
              p.name as project_name, p.project_code,
              rfq.rfq_number, req.id as requirement_id, req.requirement_code, req.title as requirement_title
       from purchase_orders po
       left join vendors v on v.id = po.vendor_id
       left join projects p on p.id = po.project_id
       left join rfqs rfq on rfq.id = po.rfq_id
       left join requirements req on req.id = rfq.requirement_id
       ${poWhere}
       order by po.created_at desc`,
      params
    ),
  ]);

  const rfqIds = requirements.map((r) => r.rfq_id).filter(Boolean);
  let quotesByRfq = new Map<string, any[]>();
  if (rfqIds.length > 0) {
    const qParams: any[] = [];
    const ph = inClause(rfqIds, qParams);
    const quoteRows = await sql<any>(
      `select q.id, q.rfq_id, q.quote_number, q.status, q.total_paise, q.payment_terms, q.created_at,
              v.name as vendor_name, v.town as vendor_town
       from quotes q
       left join vendors v on v.id = q.vendor_id
       where q.rfq_id in (${ph})
       order by q.total_paise asc`,
      qParams
    );
    for (const q of quoteRows) {
      const arr = quotesByRfq.get(q.rfq_id) || [];
      arr.push({
        id: q.id,
        quote_number: q.quote_number,
        status: q.status,
        vendor_name: q.vendor_name || "Vendor",
        vendor_town: q.vendor_town || "",
        total_paise: num(q.total_paise),
        total_inr: money(q.total_paise),
        payment_terms: q.payment_terms,
        created_at: iso(q.created_at),
      });
      quotesByRfq.set(q.rfq_id, arr);
    }
  }

  return json({
    projects: projects.map((p) => ({
      id: p.id,
      name: p.name,
      project_code: p.project_code,
      site_address: p.site_address,
      town: p.town,
      status: p.status,
      requirements_count: num(p.requirements_count),
      pos_count: num(p.pos_count),
    })),
    requirements: requirements.map((r) => ({
      id: r.id,
      requirement_code: r.requirement_code || r.id,
      project_id: r.project_id,
      project_name: r.project_name || "Direct Requirement",
      project_code: r.project_code || "",
      org_name: r.org_name || null,
      title: r.title,
      source: r.source,
      status: r.status,
      items_count: num(r.items_count),
      delivery_address: r.delivery_address,
      delivery_date: iso(r.delivery_date),
      created_at: iso(r.created_at),
      rfq_id: r.rfq_id || null,
      rfq_number: r.rfq_number || null,
      rfq_status: r.rfq_status || null,
      vendor_form_path: r.rfq_id ? `/quote/${r.rfq_id}` : `/quote/${r.id}`,
      quotes_count: num(r.quotes_count),
      quotes: r.rfq_id ? quotesByRfq.get(r.rfq_id) || [] : [],
    })),
    purchase_orders: pos.map((po) => ({
      id: po.id,
      po_number: po.po_number,
      rfq_id: po.rfq_id,
      rfq_number: po.rfq_number || null,
      requirement_id: po.requirement_id || null,
      requirement_code: po.requirement_code || null,
      requirement_title: po.requirement_title || null,
      project_id: po.project_id,
      project_name: po.project_name || "Direct Order",
      project_code: po.project_code || "",
      vendor_name: po.vendor_name || "Supplier",
      vendor_town: po.vendor_town || "",
      vendor_phone: po.vendor_phone || "",
      status: po.status,
      pdf_url: po.pdf_url || `/api/v1/procurement/purchase-orders/${po.id}/pdf`,
      total_paise: num(po.total_paise),
      total_inr: money(po.total_paise),
      delivery_address: po.delivery_address,
      delivery_date: iso(po.delivery_date),
      created_at: iso(po.created_at),
    })),
  });
}

async function builderMetrics(user: SessionUser) {
  const isAdmin = user.role === "admin";
  const p = isAdmin ? [] : [user.org_id];
  const f = isAdmin ? "" : "where org_id = $1";
  const fAnd = isAdmin ? "" : "and org_id = $1";
  const fAlias = isAdmin ? "" : "where r.org_id = $1";
  const [activeProjects, purchaseRequests, rfqsAwaiting, quotesReceived, comparisonPending, approvalsPending, posIssued, deliveriesPending, recentLogs, recentReqs] =
    await Promise.all([
      sqlOne<any>(`select count(*)::int c from projects where status = 'active' ${fAnd}`, p),
      sqlOne<any>(`select count(*)::int c from requirements ${f}`, p),
      sqlOne<any>(`select count(*)::int c from rfqs where status = 'open' ${fAnd}`, p),
      sqlOne<any>(`select count(*)::int c from quotes q join rfqs r on r.id = q.rfq_id ${fAlias}`, p),
      sqlOne<any>(`select count(*)::int c from rfqs r where r.status = 'open' ${isAdmin ? "" : "and r.org_id = $1"} and exists (select 1 from quotes q where q.rfq_id = r.id)`, p),
      sqlOne<any>(`select (
        (select count(*) from quote_approval_requests a join quotes q on q.id = a.quote_id
         where a.quote_revision = coalesce(q.revision_number,1) and a.total_paise = q.total_paise
           and cb_quote_approval_eligible(a.org_id, a.quote_id)
           and (select count(*) from quote_approval_decisions d where d.quote_id = a.quote_id) < cb_quote_required_approvals(a.org_id, q.total_paise)
           ${isAdmin ? "" : "and a.org_id = $1"})
        + (select count(*) from purchase_orders where status = 'pending_approval' ${fAnd})
      )::int c`, p),
      sqlOne<any>(`select count(*)::int c from purchase_orders where status = 'issued' ${fAnd}`, p),
      sqlOne<any>(`select count(*)::int c from purchase_orders where status in ('issued','acknowledged','part_delivered') ${fAnd}`, p),
      sql<any>(`select id, action, entity_type, created_at from audit_logs ${isAdmin ? "" : "where user_id = $1"} order by created_at desc limit 6`, isAdmin ? [] : [user.id]),
      sql<any>(`select id, project_id, title, source, status, created_at from requirements ${f} order by created_at desc limit 5`, p),
    ]);

  return json({
    metrics: {
      active_projects: num(activeProjects?.c),
      purchase_requests: num(purchaseRequests?.c),
      rfqs_awaiting: num(rfqsAwaiting?.c),
      quotes_received: num(quotesReceived?.c),
      comparison_pending: num(comparisonPending?.c),
      approvals_pending: num(approvalsPending?.c),
      pos_issued: num(posIssued?.c),
      deliveries_pending: num(deliveriesPending?.c),
    },
    recent_requests: recentReqs.map((r) => ({
      id: r.id,
      project_id: r.project_id,
      title: r.title,
      source: r.source,
      status: r.status,
      items_count: 1,
      created_at: iso(r.created_at),
    })),
    recent_activity: recentLogs.map((l) => ({
      id: l.id,
      action: l.action,
      entity_type: l.entity_type,
      timestamp: iso(l.created_at),
    })),
  });
}

/* ------------------------------ Amal ------------------------------- */

async function amalIndent(user: SessionUser, body: any) {
  const externalId = String(body.external_indent_id || "").trim();
  const projectCode = String(body.project_code || "").trim();
  const title = String(body.title || "").trim();
  const siteAddress = String(body.site_address || "").trim();
  const items = Array.isArray(body.items) ? body.items : [];
  if (!externalId || !projectCode || !title || !siteAddress) fail(400, "All header fields are required.");

  const existing = await sqlOne<any>(
    `select id, requirement_code from requirements where external_id = $1 and source = 'amal' and org_id = $2`,
    [externalId, user.org_id]
  );
  if (existing) {
    return json({
      status: "success",
      requirement_id: existing.id,
      requirement_code: existing.requirement_code,
      duplicate: true,
    });
  }

  let project = await sqlOne<any>(
    `select id from projects where project_code = $1 and org_id = $2`,
    [projectCode, user.org_id]
  );
  if (!project) {
    project = await sqlOne<any>(`select id from projects where org_id = $1 and project_code = 'PRJ-DIRECT'`, [user.org_id]);
  }
  if (!project) {
    project = await sqlOne<any>(
      `insert into projects (id, org_id, name, project_code, site_address, town, pincode, budget_paise, status, created_at, updated_at)
       values ($1, $2, 'Direct Requisitions (No Project)', 'PRJ-DIRECT', $3, 'Nagercoil', '629001', 0, 'active', now(), now())
       returning id`,
      [newId("prj"), user.org_id, siteAddress || "India"]
    );
  }

  const code = await nextSequential3(todayCode("REQ"), "requirements", "requirement_code");
  const requirement = await sqlOne<any>(
    `insert into requirements
      (id, requirement_code, org_id, project_id, title, source, external_id, status, delivery_address, delivery_date, created_by, created_at, updated_at)
     values ($1, $2, $3, $4, $5, 'amal', $6, 'submitted', $7, $8, $9, now(), now())
     returning *`,
    [
      newId("req"),
      code,
      user.org_id,
      project.id,
      title,
      externalId,
      siteAddress,
      body.delivery_date ? String(body.delivery_date) : null,
      user.id,
    ]
  );

  for (const item of items) {
    await sql(
      `insert into requirement_line_items
        (id, requirement_id, material_id, material_name, subcategory_name, quantity, unit, target_price_paise, spec_notes)
       values ($1, $2, null, $3, $4, $5, $6, null, $7)`,
      [
        newId("rli"),
        requirement.id,
        String(item.material_name || "Material"),
        String(item.category_hint || "General"),
        Math.trunc(num(item.quantity)) || 1,
        String(item.unit || "Unit"),
        item.spec ? String(item.spec) : null,
      ]
    );
  }

  await sql(
    `insert into amal_sync_logs (id, org_id, external_indent_id, status, requirement_id, request_payload, response_payload, created_at, updated_at)
     values ($1, $2, $3, 'processed', $4, $5, $6, now(), now())`,
    [
      newId("aml"),
      user.org_id,
      externalId,
      requirement.id,
      JSON.stringify(body),
      JSON.stringify({ status: "created", requirement_id: requirement.id, requirement_code: requirement.requirement_code }),
    ]
  ).catch(() => undefined);

  await audit("AMAL_INDENT_INGESTED", "requirement", requirement.id, {
    orgId: user.org_id,
    userId: user.id,
    details: { external_indent_id: externalId },
  });

  return json({
    status: "success",
    requirement_id: requirement.id,
    requirement_code: requirement.requirement_code,
    items_count: items.length,
  });
}

/* ------------------------------- Admin ----------------------------- */

const ADMIN_OPEN_RFQ_SQL = "('open', 'issued', 'active', 'submitted')";
const ADMIN_OVERDUE_RFQ_SQL = `(${RFQ_SUBMISSION_CUTOFF_SQL("r")} <= now())`;

async function adminRfqs(req: NextRequest) {
  const sp = new URL(req.url).searchParams;
  const status = (sp.get("status") || "all").trim().toLowerCase();
  const q = (sp.get("q") || "").trim().toLowerCase().slice(0, 200);
  const limit = Math.min(200, Math.max(1, Number.parseInt(sp.get("limit") || "50", 10) || 50));
  const offset = Math.max(0, Number.parseInt(sp.get("offset") || "0", 10) || 0);
  const params: any[] = [];
  const where: string[] = [];
  if (status === "active" || status === "overdue") {
    where.push("lower(r.status) in " + ADMIN_OPEN_RFQ_SQL);
    if (status === "overdue") where.push(ADMIN_OVERDUE_RFQ_SQL);
  } else if (status !== "all") {
    params.push(status); where.push("lower(r.status) = $" + params.length);
  }
  if (q) {
    params.push(q);
    where.push("strpos(lower(concat_ws(' ', r.rfq_number, r.title, req.requirement_code, o.name)), $" + params.length + ") > 0");
  }
  const from = "from rfqs r left join requirements req on req.id = r.requirement_id left join organizations o on o.id = r.org_id " +
    (where.length ? "where " + where.join(" and ") : "");
  const total = await sqlOne<any>("select count(*)::int c " + from, params);
  const rows = await sql<any>(
    "select r.id, r.rfq_number, coalesce(r.title, req.title) as title, r.status, r.org_id, " +
    "o.name as builder_name, req.requirement_code, r.created_at, r.submission_deadline, r.collection_deadline, r.submission_closes_at, " +
    "coalesce(lower(r.status) in " + ADMIN_OPEN_RFQ_SQL + " and " + ADMIN_OVERDUE_RFQ_SQL + ", false) as overdue, " +
    "(select count(*)::int from quotes q where q.rfq_id = r.id) as quotes_count, " +
    "(select count(*)::int from purchase_orders po where po.rfq_id = r.id) as purchase_orders_count " +
    from + " order by r.created_at desc, r.id desc limit $" + (params.length + 1) + " offset $" + (params.length + 2),
    [...params, limit, offset]
  );
  return json({ rfqs: rows.map((r: any) => ({ ...r, submission_closes_at: rfqSubmissionClosesAt(r), quotes_count: num(r.quotes_count), purchase_orders_count: num(r.purchase_orders_count) })),
    total: num(total?.c), limit, offset });
}

async function adminOverview(req: NextRequest) {
  const [materials, categories, subcategories, svcCategories, services, vendors, verified, pendingVerifs, candMat, candSvc, dupFlagged, rfqs, quotes, pos, users, activeUsers, orgs, activeOrgs, requirements, activeRfqs, overdueRfqs, pendingPos, enabledIntegrations, retryingDeliveries, failedDeliveries] = await Promise.all([
    sqlOne<any>(`select count(*)::int c from materials`),
    sqlOne<any>(`select count(*)::int c from material_categories`),
    sqlOne<any>(`select count(*)::int c from material_subcategories`),
    sqlOne<any>(`select count(*)::int c from service_categories`),
    sqlOne<any>(`select count(*)::int c from services`),
    sqlOne<any>(`select count(*)::int c from vendors`),
    sqlOne<any>(`select count(*)::int c from vendors where is_verified = true`),
    sqlOne<any>(`select count(*)::int c from vendor_verifications where status = 'pending'`),
    sqlOne<any>(`select count(*)::int c from vendor_materials where mapping_status = 'candidate'`),
    sqlOne<any>(`select count(*)::int c from vendor_services where mapping_status = 'candidate'`),
    sqlOne<any>(`select count(*)::int c from vendors where duplicate_review_status = 'needs_review'`),
    sqlOne<any>(`select count(*)::int c from rfqs`),
    sqlOne<any>(`select count(*)::int c from quotes`),
    sqlOne<any>(`select count(*)::int c from purchase_orders`),
    sqlOne<any>(`select count(*)::int c from users`),
    sqlOne<any>(`select count(*)::int c from users where is_active = true`),
    sqlOne<any>(`select count(*)::int c from organizations`),
    sqlOne<any>(`select count(*)::int c from organizations where is_active = true`),
    sqlOne<any>(`select count(*)::int c from requirements`),
    sqlOne<any>("select count(*)::int c from rfqs r where lower(r.status) in " + ADMIN_OPEN_RFQ_SQL),
    sqlOne<any>("select count(*)::int c from rfqs r where lower(r.status) in " + ADMIN_OPEN_RFQ_SQL + " and " + ADMIN_OVERDUE_RFQ_SQL),
    sqlOne<any>(`select count(*)::int c from purchase_orders where status = 'pending_approval'`),
    sqlOne<any>(`select count(*)::int c from integrations where is_enabled = true`),
    sqlOne<any>(`select count(*)::int c from webhook_deliveries where status = 'retrying'`),
    sqlOne<any>(`select count(*)::int c from webhook_deliveries where status in ('failed', 'failed_permanent', 'dead_letter')`),
  ]);
  return json({
    accounts: { users: num(users?.c), active_users: num(activeUsers?.c), organizations: num(orgs?.c), active_organizations: num(activeOrgs?.c) },
    integrations: { enabled: num(enabledIntegrations?.c), retrying_deliveries: num(retryingDeliveries?.c), failed_deliveries: num(failedDeliveries?.c) },
    catalogue: {
      materials: num(materials?.c),
      categories: num(categories?.c),
      subcategories: num(subcategories?.c),
      service_categories: num(svcCategories?.c),
      services: num(services?.c),
    },
    vendors: {
      total_directory_records: num(vendors?.c),
      verified_records: num(verified?.c),
      pending_claims: num(pendingVerifs?.c),
      candidate_material_mappings: num(candMat?.c),
      candidate_service_mappings: num(candSvc?.c),
      duplicate_review_flagged: num(dupFlagged?.c),
    },
    procurement: {
      requirements: num(requirements?.c), active_rfqs: num(activeRfqs?.c), overdue_rfqs: num(overdueRfqs?.c),
      pending_purchase_orders: num(pendingPos?.c),
      rfqs: num(rfqs?.c),
      quotes: num(quotes?.c),
      purchase_orders: num(pos?.c),
    },
  });
}

async function adminVerifications(req: NextRequest) {
  const statusFilter = (new URL(req.url).searchParams.get("status") || "").trim().toLowerCase();
  const params: any[] = [];
  let where = "";
  if (["pending", "approved", "rejected", "correction_requested"].includes(statusFilter)) {
    params.push(statusFilter);
    where = "where vv.status = $1";
  }
  const rows = await sql<any>(
    `select vv.*, v.name as vendor_name, v.town as vendor_town, v.phone as vendor_phone,
            v.is_verified as vendor_is_verified, u.full_name as reviewer_name
     from vendor_verifications vv
     left join vendors v on v.id = vv.vendor_id
     left join users u on u.id = vv.reviewed_by
     ${where}
     order by vv.created_at desc`,
    params
  );
  return json(
    rows.map((r) => ({
      id: r.id,
      vendor_id: r.vendor_id,
      vendor_name: r.vendor_name || "Unknown",
      vendor_town: r.vendor_town || null,
      vendor_phone: r.vendor_phone || null,
      vendor_is_verified: Boolean(r.vendor_is_verified),
      status: r.status,
      document_type: r.document_type,
      document_url: r.document_url,
      requested_by: r.requested_by || null,
      reviewed_by: r.reviewed_by || null,
      reviewer_name: r.reviewer_name || null,
      reviewed_at: iso(r.reviewed_at),
      reviewer_notes: r.reviewer_notes || null,
      rejection_reason: r.rejection_reason || null,
      created_at: iso(r.created_at),
    }))
  );
}

async function adminReviewVerification(user: SessionUser, verificationId: string, body: any) {
  const decision = String(body.decision || "").trim().toLowerCase();
  const reasonText = String(body.reason || body.notes || "").trim() || null;
  if (!["approve", "reject", "request_correction"].includes(decision)) {
    fail(400, "Decision must be approve, reject or request_correction");
  }
  if (decision !== "approve" && !reasonText) {
    fail(400, "A reviewer reason is required for rejection or correction");
  }
  if (reasonText && reasonText.length > 2000) fail(400, "Review reason is too long");

  const row = await sqlOne<any>(`select * from vendor_verifications where id = $1`, [verificationId]);
  if (!row) fail(404, "Verification request not found");
  if (row.status !== "pending") fail(409, "Verification request has already been reviewed");

  const approved = decision === "approve";
  const nextStatus = approved ? "approved" : decision === "reject" ? "rejected" : "correction_requested";
  // A single PostgreSQL statement changes the pending review and the corresponding
  // directory badge together, preventing a failed second update or duplicate review.
  const updated = await sqlOne<any>(
    `with reviewed_verification as (
       update vendor_verifications
       set status = $1, reviewed_by = $2, reviewed_at = now(), reviewer_notes = $3,
           rejection_reason = $4, updated_at = now()
       where id = $5 and status = 'pending' returning *
     ), vendor_updated as (
       update vendors v
       set is_verified = $6, verification_status = $7,
           trust_level = case when $6 then case when coalesce(v.trust_level, 'unverified') = 'unverified' then 'basic' else v.trust_level end else 'unverified' end,
           is_public_directory = case when $6 then true else v.is_public_directory end,
           updated_at = now()
       from reviewed_verification r where v.id = r.vendor_id returning v.id
     )
     select r.* from reviewed_verification r join vendor_updated v on v.id = r.vendor_id`,
    [nextStatus, user.id, reasonText, decision === "reject" ? reasonText : null, verificationId,
      approved, approved ? "verified" : nextStatus]
  );
  if (!updated) fail(409, "Verification request was updated concurrently");

  await audit("VENDOR_VERIFICATION_REVIEWED", "vendor_verification", verificationId, {
    orgId: user.org_id,
    userId: user.id,
    details: { decision, vendor_id: row.vendor_id, reason: reasonText },
  });
  return json({
    status: "success",
    verification_id: updated.id,
    vendor_id: updated.vendor_id,
    new_status: updated.status,
    reviewed_by: updated.reviewed_by,
    reviewed_at: iso(updated.reviewed_at),
    rejection_reason: updated.rejection_reason || null,
    reviewer_notes: updated.reviewer_notes || null,
  });
}

async function listAdminProductListings(req: NextRequest) {
  const statusFilter = (new URL(req.url).searchParams.get("status") || "pending_review").trim();
  const params: any[] = [];
  let where = "";
  if (["pending_review", "approved", "rejected"].includes(statusFilter)) {
    params.push(statusFilter);
    where = "where vpl.listing_status = $1";
  }
  const rows = await sql<any>(
    `select vpl.*, v.name as vendor_name, v.town as vendor_town, v.is_verified as vendor_is_verified,
            m.name as material_name, m.material_code
     from vendor_product_listings vpl
     left join vendors v on v.id = vpl.vendor_id
     left join materials m on m.id = vpl.material_id
     ${where}
     order by vpl.updated_at desc
     limit 100`,
    params
  );
  return json({ total: rows.length, listings: rows.map(serializeProductListing) });
}

async function reviewAdminProductListing(user: SessionUser, listingId: string, body: any) {
  const existing = await sqlOne<any>(`select * from vendor_product_listings where id = $1`, [listingId]);
  if (!existing) fail(404, "Product listing not found");
  const dec = String(body.decision || "").trim().toLowerCase();
  const nextStatus = dec === "approve" || dec === "approved" ? "approved" : dec === "reject" || dec === "rejected" ? "rejected" : "";
  if (!nextStatus) fail(400, "Decision must be approve/approved or reject/rejected");
  const notes = body.notes ? String(body.notes).trim() : null;

  const updated = await sqlOne<any>(
    `update vendor_product_listings
     set listing_status = $1, reviewed_by = $2, reviewed_at = now(), review_notes = $3, updated_at = now()
     where id = $4 returning *`,
    [nextStatus, user.id, notes, listingId]
  );

  if (nextStatus === "approved" && existing.material_id) {
    await sql(
      `insert into vendor_materials (id, vendor_id, material_id, mapping_status, mapping_source, vendor_unit, is_active, notes, created_at, updated_at)
       values ($1, $2, $3, 'verified', 'admin_approved', $4, true, $5, now(), now())
       on conflict (vendor_id, material_id) do update
       set mapping_status = 'verified', mapping_source = 'admin_approved', vendor_unit = excluded.vendor_unit, is_active = true, updated_at = now()`,
      [newId("vmm"), existing.vendor_id, existing.material_id, existing.unit || "Unit", `Approved via vendor product listing ${listingId}`]
    );
  }

  await audit("VENDOR_LISTING_REVIEWED", "vendor_product_listing", listingId, {
    orgId: user.org_id,
    userId: user.id,
    details: { decision: nextStatus, vendor_id: existing.vendor_id, material_id: existing.material_id },
  });
  return json({
    id: updated.id,
    listing_status: updated.listing_status,
    reviewed_by: updated.reviewed_by,
    reviewed_at: iso(updated.reviewed_at),
    review_notes: updated.review_notes || null,
  });
}

async function adminAuditLogs() {
  const rows = await sql<any>(`select * from audit_logs order by created_at desc limit 200`);
  return json(
    rows.map((l) => ({
      id: l.id,
      action: l.action,
      entity_type: l.entity_type,
      entity_id: l.entity_id,
      details: l.details,
      created_at: iso(l.created_at),
    }))
  );
}

async function adminVendors(req: NextRequest) {
  const query = new URL(req.url).searchParams;
  const rawLimit = Number(query.get("limit") || "100");
  const rawPage = Number(query.get("page") || "1");
  const limit = Math.min(500, Math.max(1, Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100));
  const page = Math.min(1000000, Math.max(1, Number.isFinite(rawPage) ? Math.floor(rawPage) : 1));
  const search = (query.get("q") || "").trim().slice(0, 120);
  const status = (query.get("verification_status") || "").trim().toLowerCase();
  const params: any[] = [];
  const filters: string[] = [];
  if (search) {
    params.push("%" + search + "%");
    filters.push(`(name ilike $${params.length} or town ilike $${params.length} or phone ilike $${params.length})`);
  }
  if (["verified", "unverified", "pending", "rejected", "correction_requested"].includes(status)) {
    params.push(status);
    filters.push(`verification_status = $${params.length}`);
  }
  const where = filters.length ? "where " + filters.join(" and ") : "";
  const count = await sqlOne<any>(`select count(*)::int total from vendors ${where}`, params);
  const rows = await sql<any>(
    `select * from vendors ${where} order by name, id limit $${params.length + 1} offset $${params.length + 2}`,
    [...params, limit, (page - 1) * limit]
  );
  return json({
    total: num(count?.total),
    page,
    limit,
    vendors: rows.map((v) => ({
      id: v.id,
      name: v.name,
      town: v.town,
      phone: v.phone,
      is_verified: v.is_verified,
      verification_status: v.verification_status,
      trust_level: v.trust_level || "unverified",
    })),
  });
}

async function adminBuilders() {
  const rows = await sql<any>(
    `select o.id as org_id, o.name as org_name, u.id, u.email, u.full_name, u.role,
            (select count(*)::int from projects p where p.org_id = o.id) as projects_count,
            (select count(*)::int from requirements r where r.org_id = o.id) as requirements_count
     from organizations o join users u on u.org_id = o.id
     where o.org_type = 'builder'
     order by o.name`
  );
  return json(
    rows.map((r) => ({
      id: r.id,
      org_id: r.org_id,
      full_name: r.full_name,
      email: r.email,
      role: r.role,
      projects_count: num(r.projects_count),
      requirements_count: num(r.requirements_count),
    }))
  );
}

function adminMaskRecipient(value: any): string {
  const raw = String(value || "").trim();
  return raw.length <= 2 ? "***" : `***${raw.slice(-2)}`;
}

function adminSafeUrl(value: any): string {
  const raw = String(value || "").trim();
  if (!raw) return "";
  try {
    const u = new URL(raw);
    return `${u.protocol}//${u.host}${u.pathname}${u.search ? "?…" : ""}`;
  } catch {
    return raw.split("?")[0].slice(0, 300);
  }
}

function adminTruncate(value: any, limit = 300): string | null {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  return text.length <= limit ? text : `${text.slice(0, limit)}…`;
}

function adminParseEvents(raw: any): string[] {
  if (Array.isArray(raw)) return raw.map((e: any) => String(e));
  try {
    const parsed = JSON.parse(String(raw || "[]"));
    return Array.isArray(parsed) ? parsed.map((e: any) => String(e)) : [];
  } catch {
    return [];
  }
}

function adminCredentialView(c: any) {
  const revoked = !c.is_active || Boolean(c.revoked_at);
  return {
    id: c.id,
    key_label: c.key_label || null,
    key_prefix: c.key_prefix || null,
    status: revoked ? "revoked" : "active",
    is_active: !revoked,
    last_used_at: iso(c.last_used_at),
    revoked_at: iso(c.revoked_at),
    created_at: iso(c.created_at),
  };
}

function adminEndpointView(ep: any) {
  return {
    id: ep.id,
    url: adminSafeUrl(ep.url),
    is_enabled: Boolean(ep.is_enabled),
    subscribed_events: adminParseEvents(ep.subscribed_events),
    secret_prefix: ep.secret_prefix || null,
    last_verified_at: iso(ep.last_verified_at),
    created_at: iso(ep.created_at),
    updated_at: iso(ep.updated_at),
  };
}

const ADMIN_INTEGRATION_STATUSES = new Set([
  "all", "connected", "disconnected", "disabled", "attention", "healthy", "inactive",
]);

async function adminIntegrationOverview(user: SessionUser, searchParams?: URLSearchParams) {
  const statusFilter = String(searchParams?.get("status") || "all").trim().toLowerCase();
  if (!ADMIN_INTEGRATION_STATUSES.has(statusFilter)) {
    fail(400, `status must be one of ${[...ADMIN_INTEGRATION_STATUSES].sort().join(", ")}`);
  }
  const providerFilter = String(searchParams?.get("provider") || "").trim().toLowerCase();
  const orgFilter = String(searchParams?.get("org_id") || "").trim();
  const qFilter = String(searchParams?.get("q") || "").trim().toLowerCase();

  const integrations = await sql<any>(
    `select i.id, i.org_id, i.provider, i.display_name, i.is_enabled, i.created_at, i.updated_at,
            o.name as builder_name
     from integrations i
     left join organizations o on o.id = i.org_id
     order by i.created_at desc`
  );
  const creds = await sql<any>(
    `select id, org_id, integration_id, is_active, revoked_at, last_used_at, key_label, key_prefix, created_at
     from integration_credentials order by created_at desc`
  );
  const endpoints = await sql<any>(
    `select id, org_id, integration_id, url, is_enabled, subscribed_events, secret_prefix,
            last_verified_at, created_at, updated_at
     from webhook_endpoints order by created_at desc`
  );
  const deliveries = await sql<any>(
    `select id, org_id, integration_id, webhook_endpoint_id, event_id, event_type, entity_type,
            entity_id, status, attempt_count, last_http_status, last_error, next_retry_at,
            delivered_at, created_at
     from webhook_deliveries order by created_at desc limit 1000`
  );
  const jobs = await sql<any>(
    `select id, org_id, integration_id, rfq_id, event_type, scheduled_for, status,
            dispatched_at, attempts, last_error, created_at
     from webhook_scheduled_jobs order by scheduled_for desc limit 1000`
  );
  const notifications = await sql<any>(
    `select id, channel, template_name, status, recipient, created_at
     from notification_logs order by created_at desc limit 500`
  );

  const maxIso = (values: any[]): string | null =>
    values.reduce((latest: string | null, value: any) => {
      const v = iso(value);
      return v && (!latest || String(v) > String(latest)) ? v : latest;
    }, null);

  const deliveryStatusCounts: Record<string, Record<string, number>> = {};
  for (const d of deliveries) {
    const key = String(d.integration_id || "");
    const st = String(d.status || "unknown").trim().toLowerCase();
    deliveryStatusCounts[key] = deliveryStatusCounts[key] || {};
    deliveryStatusCounts[key][st] = (deliveryStatusCounts[key][st] || 0) + 1;
  }
  const jobStatusCounts: Record<string, Record<string, number>> = {};
  const jobRetryAttempts: Record<string, number> = {};
  for (const j of jobs) {
    const key = String(j.integration_id || "");
    const st = String(j.status || "unknown").trim().toLowerCase();
    jobStatusCounts[key] = jobStatusCounts[key] || {};
    jobStatusCounts[key][st] = (jobStatusCounts[key][st] || 0) + 1;
    jobRetryAttempts[key] = (jobRetryAttempts[key] || 0) + num(j.attempts);
  }
  const notificationStatusCounts: Record<string, number> = {};
  for (const n of notifications) {
    const st = String(n.status || "unknown").trim().toLowerCase();
    notificationStatusCounts[st] = (notificationStatusCounts[st] || 0) + 1;
  }

  const rows = integrations.map((intg: any) => {
    const matches = (row: any) =>
      String(row.integration_id || "") === String(intg.id) ||
      (!row.integration_id && String(row.org_id || "") === String(intg.org_id));
    const intgCreds = creds.filter(matches);
    const activeCreds = intgCreds.filter((c: any) => Boolean(c.is_active) && !c.revoked_at);
    const credViews = intgCreds.map(adminCredentialView);
    const intgEndpoints = endpoints.filter((ep: any) => String(ep.integration_id || "") === String(intg.id));
    const endpointViews = intgEndpoints.map(adminEndpointView);
    const activeEndpoints = intgEndpoints.filter((ep: any) => Boolean(ep.is_enabled));
    const intgDeliveries = deliveries.filter((d: any) => String(d.integration_id || "") === String(intg.id));
    const intgJobs = jobs.filter((j: any) => String(j.integration_id || "") === String(intg.id));

    const dCounts = deliveryStatusCounts[String(intg.id)] || {};
    const terminalFailures = ["failed", "failed_permanent", "dead_letter"].reduce(
      (sum, st) => sum + (dCounts[st] || 0),
      0
    );
    const retryingCount = dCounts["retrying"] || 0;
    const failedOrRetrying = terminalFailures + retryingCount;
    const retryAttemptsTotal = intgDeliveries.reduce(
      (sum: number, d: any) => sum + Math.max(0, num(d.attempt_count) - 1),
      0
    );
    const jCounts = jobStatusCounts[String(intg.id)] || {};
    const schedFailed = jCounts["failed"] || 0;
    const schedPending = jCounts["pending"] || 0;

    const isEnabled = Boolean(intg.is_enabled);
    const activeKey = activeCreds.length > 0;
    const activeWebhook = activeEndpoints.length > 0;
    const connectionStatus = !isEnabled
      ? "disabled"
      : activeKey && activeWebhook
      ? "connected"
      : "disconnected";
    const apiKeyStatus = activeKey ? "active" : intgCreds.length > 0 ? "revoked" : "not_configured";
    const webhookStatus = activeWebhook ? "active" : intgEndpoints.length > 0 ? "disabled" : "not_configured";

    const attentionReasons: string[] = [];
    if (isEnabled) {
      if (terminalFailures > 0) attentionReasons.push("terminal_delivery_failures");
      if (retryingCount > 0) attentionReasons.push("delivery_retries_pending");
      if (schedFailed > 0) attentionReasons.push("scheduled_jobs_failed");
      if (intgEndpoints.length > 0 && !activeWebhook) attentionReasons.push("webhook_disabled");
      if (!activeKey) attentionReasons.push("no_active_api_key");
    }
    const healthStatus = !isEnabled
      ? "disabled"
      : attentionReasons.length > 0
      ? "attention"
      : activeKey && activeWebhook
      ? "healthy"
      : "inactive";

    const lastApiRequest = maxIso(intgCreds.map((c: any) => c.last_used_at));
    const lastWebhookSuccess = maxIso(
      intgDeliveries
        .filter((d: any) => d.delivered_at || String(d.status || "").toLowerCase() === "delivered")
        .map((d: any) => d.delivered_at || d.created_at)
    );
    const lastDeliveryActivity = maxIso(intgDeliveries.map((d: any) => d.created_at));
    const webhookPrimary = endpointViews[0] || null;
    const dStatusCounts = { ...dCounts };
    const jStatusCounts = { ...jCounts };

    return {
      integration_id: intg.id,
      integration_identifier: intg.provider,
      display_name: intg.display_name,
      builder_name: intg.builder_name || "Builder organisation",
      org_id: intg.org_id,
      is_active: isEnabled,
      connection_status: connectionStatus,
      health_status: healthStatus,
      attention_reasons: attentionReasons,
      api_key_status: apiKeyStatus,
      webhook_status: webhookStatus,
      created_at: iso(intg.created_at),
      updated_at: iso(intg.updated_at),
      last_activity: maxIso([
        intg.updated_at,
        lastApiRequest,
        lastWebhookSuccess,
        lastDeliveryActivity,
        maxIso(intgEndpoints.map((ep: any) => ep.updated_at)),
      ]),
      last_successful_api_request: lastApiRequest,
      last_successful_webhook_delivery: lastWebhookSuccess,
      failed_delivery_count: failedOrRetrying,
      terminal_failure_count: terminalFailures,
      retrying_delivery_count: retryingCount,
      credentials: {
        active_count: activeCreds.length,
        revoked_count: intgCreds.length - activeCreds.length,
        total_count: intgCreds.length,
        items: credViews,
      },
      webhook: {
        configured: endpointViews.length > 0,
        endpoint_id: webhookPrimary ? webhookPrimary.id : null,
        url: webhookPrimary ? webhookPrimary.url : null,
        is_enabled: webhookPrimary ? webhookPrimary.is_enabled : false,
        subscribed_events: webhookPrimary ? webhookPrimary.subscribed_events : [],
        secret_prefix: webhookPrimary ? webhookPrimary.secret_prefix : null,
        last_verified_at: webhookPrimary ? webhookPrimary.last_verified_at : null,
        updated_at: webhookPrimary ? webhookPrimary.updated_at : null,
        status: webhookStatus,
        endpoints: endpointViews,
      },
      deliveries: {
        total_count: intgDeliveries.length,
        status_counts: dStatusCounts,
        failed_count: failedOrRetrying,
        terminal_failure_count: terminalFailures,
        retrying_count: retryingCount,
        retry_attempts_total: retryAttemptsTotal,
        recent: intgDeliveries.slice(0, 20).map((d: any) => ({
          id: d.id,
          webhook_endpoint_id: d.webhook_endpoint_id,
          event_id: d.event_id,
          event_type: d.event_type,
          entity_type: d.entity_type,
          entity_id: d.entity_id,
          status: d.status,
          attempt_count: num(d.attempt_count),
          last_http_status: d.last_http_status,
          last_error: adminTruncate(d.last_error),
          next_retry_at: iso(d.next_retry_at),
          delivered_at: iso(d.delivered_at),
          created_at: iso(d.created_at),
        })),
      },
      scheduled_jobs: {
        total_count: intgJobs.length,
        pending_count: schedPending,
        processing_count: jCounts["processing"] || 0,
        dispatched_count: jCounts["dispatched"] || 0,
        cancelled_count: jCounts["cancelled"] || 0,
        failed_count: schedFailed,
        retry_attempts_total: jobRetryAttempts[String(intg.id)] || 0,
        status_counts: jStatusCounts,
        recent: intgJobs.slice(0, 20).map((j: any) => ({
          id: j.id,
          rfq_id: j.rfq_id,
          event_type: j.event_type,
          status: j.status,
          scheduled_for: iso(j.scheduled_for),
          dispatched_at: iso(j.dispatched_at),
          attempts: num(j.attempts),
          last_error: adminTruncate(j.last_error),
          created_at: iso(j.created_at),
        })),
      },
    };
  });

  const filtered = rows.filter((row) => {
    if (statusFilter !== "all") {
      if (["connected", "disconnected", "disabled"].includes(statusFilter)) {
        if (row.connection_status !== statusFilter) return false;
      } else if (row.health_status !== statusFilter) {
        return false;
      }
    }
    if (providerFilter && String(row.integration_identifier || "").toLowerCase() !== providerFilter) return false;
    if (orgFilter && String(row.org_id || "") !== orgFilter) return false;
    if (qFilter) {
      const haystack = [row.builder_name, row.display_name, row.integration_identifier, row.integration_id]
        .map((v) => String(v || ""))
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(qFilter)) return false;
    }
    return true;
  });

  const summary = {
    total: filtered.length,
    total_configured: rows.length,
    connected: filtered.filter((r) => r.connection_status === "connected").length,
    disconnected: filtered.filter((r) => r.connection_status === "disconnected").length,
    disabled: filtered.filter((r) => r.connection_status === "disabled").length,
    attention: filtered.filter((r) => r.health_status === "attention").length,
    healthy: filtered.filter((r) => r.health_status === "healthy").length,
    terminal_delivery_failures: filtered.reduce((sum, r) => sum + r.terminal_failure_count, 0),
    retrying_deliveries: filtered.reduce((sum, r) => sum + r.retrying_delivery_count, 0),
    scheduled_jobs_failed: filtered.reduce((sum, r) => sum + r.scheduled_jobs.failed_count, 0),
    scheduled_jobs_pending: filtered.reduce((sum, r) => sum + r.scheduled_jobs.pending_count, 0),
    notifications_failed: notificationStatusCounts["failed"] || 0,
  };

  await audit("ADMIN_INTEGRATIONS_VIEWED", "integration", "overview", {
    orgId: user.org_id,
    userId: user.id,
    details: {
      integrations_count: filtered.length,
      filters: {
        status: statusFilter,
        provider: providerFilter || null,
        org_id: orgFilter || null,
        q: qFilter || null,
      },
    },
  });

  return json({
    integrations: filtered,
    filters_applied: {
      status: statusFilter,
      provider: providerFilter || null,
      org_id: orgFilter || null,
      q: qFilter || null,
    },
    summary,
    notifications: {
      status_counts: notificationStatusCounts,
      recent: notifications.slice(0, 20).map((n: any) => ({
        id: n.id,
        channel: n.channel,
        template_name: n.template_name,
        status: n.status,
        recipient_masked: adminMaskRecipient(n.recipient),
        created_at: iso(n.created_at),
      })),
    },
  });
}

async function adminGetIntegrationOrFail(integrationId: string) {
  const intg = await sqlOne<any>(`select * from integrations where id = $1`, [integrationId]);
  if (!intg) fail(404, "Integration not found");
  return intg;
}

async function adminSetWebhookEndpointEnabled(
  user: SessionUser,
  integrationId: string,
  endpointId: string,
  enabled: boolean,
  body: any
) {
  const intg = await adminGetIntegrationOrFail(integrationId);
  const ep = await sqlOne<any>(
    `select * from webhook_endpoints where id = $1 and integration_id = $2`,
    [endpointId, intg.id]
  );
  if (!ep) fail(404, "Webhook endpoint not found for this integration");
  await sql(
    `update webhook_endpoints set is_enabled = $2, updated_at = now() where id = $1 and integration_id = $3 returning id`,
    [endpointId, enabled, intg.id]
  );
  await audit(
    enabled ? "ADMIN_INTEGRATION_WEBHOOK_ENABLED" : "ADMIN_INTEGRATION_WEBHOOK_DISABLED",
    "webhook_endpoint",
    endpointId,
    {
      orgId: intg.org_id,
      userId: user.id,
      details: { integration_id: intg.id, reason: adminTruncate(body?.reason, 300) },
    }
  );
  return json({ status: "success", integration_id: intg.id, endpoint_id: endpointId, is_enabled: enabled });
}

async function adminDisableIntegration(user: SessionUser, integrationId: string, body: any) {
  const intg = await adminGetIntegrationOrFail(integrationId);
  await sql(`update integrations set is_enabled = $2, updated_at = now() where id = $1 returning *`, [intg.id, false]);
  const eps = await sql<any>(
    `select * from webhook_endpoints where integration_id = $1 order by created_at asc`,
    [intg.id]
  );
  let disabledEndpoints = 0;
  for (const ep of eps) {
    if (Boolean(ep.is_enabled)) {
      await sql(
        `update webhook_endpoints set is_enabled = $2, updated_at = now() where id = $1 and integration_id = $3 returning id`,
        [ep.id, false, intg.id]
      );
      disabledEndpoints += 1;
    }
  }
  await audit("ADMIN_INTEGRATION_DISABLED", "integration", intg.id, {
    orgId: intg.org_id,
    userId: user.id,
    details: { reason: adminTruncate(body?.reason, 300), webhook_endpoints_disabled: disabledEndpoints },
  });
  return json({
    status: "success",
    integration_id: intg.id,
    is_enabled: false,
    webhook_endpoints_disabled: disabledEndpoints,
  });
}

async function adminEnableIntegration(user: SessionUser, integrationId: string, body: any) {
  const intg = await adminGetIntegrationOrFail(integrationId);
  await sql(`update integrations set is_enabled = $2, updated_at = now() where id = $1 returning *`, [intg.id, true]);
  await audit("ADMIN_INTEGRATION_ENABLED", "integration", intg.id, {
    orgId: intg.org_id,
    userId: user.id,
    details: { reason: adminTruncate(body?.reason, 300) },
  });
  return json({ status: "success", integration_id: intg.id, is_enabled: true });
}

async function adminRevokeIntegrationCredential(
  user: SessionUser,
  integrationId: string,
  credentialId: string,
  body: any,
  intgOverride?: any,
  skipAudit = false
) {
  const intg = intgOverride || (await adminGetIntegrationOrFail(integrationId));
  const cred = await sqlOne<any>(`select * from integration_credentials where id = $1`, [credentialId]);
  const matches =
    cred &&
    (cred.integration_id
      ? String(cred.integration_id) === String(intg.id)
      : String(cred.org_id || "") === String(intg.org_id || ""));
  if (!cred || !matches) fail(404, "Credential not found for this integration");
  const alreadyRevoked = !cred.is_active || Boolean(cred.revoked_at);
  if (!alreadyRevoked) {
    await sql(
      `update integration_credentials
       set is_active = false, revoked_at = $2, api_key_encrypted = null, updated_at = now()
       where id = $1 and is_active = true returning *`,
      [cred.id, new Date().toISOString()]
    );
    if (!skipAudit) {
      await audit("ADMIN_INTEGRATION_CREDENTIAL_REVOKED", "integration_credential", cred.id, {
        orgId: intg.org_id,
        userId: user.id,
        details: {
          integration_id: intg.id,
          key_label: cred.key_label || null,
          key_prefix: cred.key_prefix || null,
          reason: adminTruncate(body?.reason, 300),
        },
      });
    }
  }
  const view = {
    id: cred.id,
    key_label: cred.key_label || null,
    key_prefix: cred.key_prefix || null,
    status: "revoked",
    is_active: false,
    last_used_at: iso(cred.last_used_at),
    revoked_at: alreadyRevoked ? iso(cred.revoked_at) : new Date().toISOString(),
    created_at: iso(cred.created_at),
  };
  return { already_revoked: alreadyRevoked, view };
}

async function adminRevokeIntegrationCredentialAction(
  user: SessionUser,
  integrationId: string,
  credentialId: string,
  body: any
) {
  const intg = await adminGetIntegrationOrFail(integrationId);
  const result = await adminRevokeIntegrationCredential(user, integrationId, credentialId, body, intg);
  return json({
    status: "success",
    integration_id: intg.id,
    already_revoked: result.already_revoked,
    credential: result.view,
  });
}

async function adminRevokeAllIntegrationCredentials(user: SessionUser, integrationId: string, body: any) {
  const intg = await adminGetIntegrationOrFail(integrationId);
  const creds = await sql<any>(
    `select * from integration_credentials where integration_id = $1 or (integration_id is null and org_id = $2)`,
    [intg.id, intg.org_id]
  );
  const targets = creds.filter(
    (c: any) => Boolean(c.is_active) && !c.revoked_at && (c.integration_id ? String(c.integration_id) === String(intg.id) : true)
  );
  const revokedViews: any[] = [];
  for (const cred of targets) {
    const res = await adminRevokeIntegrationCredential(user, integrationId, cred.id, body, intg, true);
    revokedViews.push(res.view);
  }
  if (revokedViews.length > 0) {
    await audit("ADMIN_INTEGRATION_CREDENTIALS_REVOKED_ALL", "integration", intg.id, {
      orgId: intg.org_id,
      userId: user.id,
      details: {
        revoked_count: revokedViews.length,
        credential_ids: revokedViews.map((v) => v.id),
        reason: adminTruncate(body?.reason, 300),
      },
    });
  }
  return json({
    status: "success",
    integration_id: intg.id,
    revoked_count: revokedViews.length,
    credentials: revokedViews,
  });
}

async function setVendorTrustLevel(user: SessionUser, vendorId: string, body: any) {
  const allowed = ["unverified", "basic", "trusted", "preferred"];
  const level = String(body?.trust_level || "").trim().toLowerCase();
  if (!allowed.includes(level)) fail(400, `trust_level must be one of ${allowed.join(", ")}`);
  const v = await sqlOne<any>(`select id, trust_level from vendors where id = $1`, [vendorId]);
  if (!v) fail(404, "Vendor not found");
  const verified = level !== "unverified";
  const updated = await sqlOne<any>(
    `update vendors
     set trust_level = $1, is_verified = $2, verification_status = $3, updated_at = now()
     where id = $4
     returning id, trust_level, is_verified, verification_status`,
    [level, verified, verified ? "verified" : "unverified", vendorId]
  );
  await audit("VENDOR_TRUST_LEVEL_CHANGED", "vendor", vendorId, {
    orgId: user.org_id,
    userId: user.id,
    details: { from: v.trust_level || "unverified", to: level, notes: body?.notes || null },
  });
  return json(updated);
}

async function adminUsers(req: NextRequest) {
  const role = new URL(req.url).searchParams.get("role");
  const params: any[] = [];
  let where = "";
  if (role) {
    params.push(role);
    where = ` where u.role = $1`;
  }
  const rows = await sql<any>(
    `select u.id, u.email, u.full_name, u.phone, u.role, u.is_active, u.is_verified,
            u.org_id, u.created_at, o.name as org_name, o.org_type
     from users u left join organizations o on o.id = u.org_id
     ${where}
     order by u.email limit 500`,
    params
  );
  return json({
    total: rows.length,
    users: rows.map((r) => ({
      id: r.id,
      email: r.email,
      full_name: r.full_name,
      phone: r.phone || null,
      role: r.role,
      is_active: !!r.is_active,
      is_verified: !!r.is_verified,
      org_id: r.org_id,
      org_name: r.org_name || null,
      org_type: r.org_type || null,
      created_at: iso(r.created_at),
    })),
  });
}

async function adminUpdateUser(user: SessionUser, userId: string, body: any) {
  const target = await sqlOne<any>(
    `select u.*, o.org_type, o.is_active as org_active
     from users u join organizations o on o.id = u.org_id where u.id = $1`, [userId]);
  if (!target) fail(404, "User not found");
  if (body?.is_active !== undefined && typeof body.is_active !== "boolean") fail(400, "is_active must be boolean");
  const nextRole = body?.role !== undefined ? String(body.role).trim().toLowerCase() : target.role;
  const nextActive = body?.is_active !== undefined ? body.is_active : Boolean(target.is_active);
  if (body?.role !== undefined && !roleMatchesOrgType(nextRole, target.org_type)) {
    fail(400, "Role is not permitted for this organisation type");
  }
  if (target.role === "admin" && (nextRole !== "admin" || !nextActive)) {
    fail(400, "Platform administrators cannot be deactivated or demoted through general user management");
  }
  if (nextRole === "admin" && target.role !== "admin") fail(400, "Use secure administrator provisioning for administrator access");
  if (nextActive && body?.is_active === true && !target.org_active) fail(400, "Activate the organisation before activating its users");
  const sets: string[] = [];
  const params: any[] = [];
  const setField = (col: string, value: any) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (body?.role !== undefined) setField("role", nextRole);
  if (body?.is_active !== undefined) setField("is_active", nextActive);
  if (body?.full_name !== undefined) {
    const name = String(body.full_name).trim();
    if (!name || name.length > 255) fail(400, "full_name must contain 1 to 255 characters");
    setField("full_name", name);
  }
  if (body?.phone !== undefined) setField("phone", String(body.phone).trim() || null);
  if (sets.length === 0) fail(400, "No supported fields supplied");
  if (nextRole !== target.role || nextActive !== Boolean(target.is_active)) sets.push("token_version = coalesce(token_version, 0) + 1");
  params.push(userId, target.role, Boolean(target.is_active), num(target.token_version));
  const updated = await sqlOne<any>(
    `update users set ${sets.join(", ")}, updated_at = now()
     where id = $${params.length - 3} and role = $${params.length - 2}
       and is_active = $${params.length - 1} and coalesce(token_version, 0) = $${params.length}
     returning id, email, full_name, role, is_active`, params);
  if (!updated) fail(409, "User changed concurrently; refresh and retry");
  await audit("ADMIN_USER_UPDATED", "user", userId, {
    orgId: user.org_id, userId: user.id,
    details: { role: updated.role, is_active: updated.is_active, previous_role: target.role, previous_active: Boolean(target.is_active) },
  });
  return json(updated);
}

async function adminOrganizations() {
  const rows = await sql<any>(
    `select o.*,
            (select count(*)::int from users u where u.org_id = o.id) as users_count,
            (select count(*)::int from vendors v where v.org_id = o.id) as vendors_count
     from organizations o order by o.name`
  );
  return json({
    total: rows.length,
    organizations: rows.map((o) => ({
      id: o.id,
      name: o.name,
      slug: o.slug,
      org_type: o.org_type,
      is_active: !!o.is_active,
      auto_approve_under_paise: num(o.auto_approve_under_paise),
      second_approval_above_paise: num(o.second_approval_above_paise),
      users_count: num(o.users_count),
      vendors_count: num(o.vendors_count),
    })),
  });
}

async function adminToggleOrganization(user: SessionUser, orgId: string, body: any = {}) {
  const org = await sqlOne<any>(`select * from organizations where id = $1`, [orgId]);
  if (!org) fail(404, "Organisation not found");
  if (body?.is_active !== undefined && typeof body.is_active !== "boolean") fail(400, "is_active must be boolean");
  const nextActive = body?.is_active !== undefined ? body.is_active : !org.is_active;
  if (!nextActive && (org.id === user.org_id || org.org_type === "admin")) fail(400, "Platform administrator organisations cannot be deactivated here");
  if (nextActive === Boolean(org.is_active)) return json({ id: org.id, is_active: nextActive });
  // Invalidate all member sessions in the same SQL statement as suspension.
  const updated = await sqlOne<any>(
    `with changed as (
       update organizations set is_active = $1, updated_at = now()
       where id = $2 and is_active = $3 returning id, is_active
     ), revoked as (
       update users u set token_version = coalesce(u.token_version,0)+1, updated_at=now()
       from changed c where u.org_id = c.id and c.is_active = false returning u.id
     )
     select c.id, c.is_active, (select count(*)::int from revoked) as revoked_sessions from changed c`,
    [nextActive, orgId, Boolean(org.is_active)]
  );
  if (!updated) fail(409, "Organisation changed concurrently; refresh and retry");
  await audit("ADMIN_ORGANIZATION_TOGGLED", "organization", orgId, {
    orgId: user.org_id, userId: user.id,
    details: { is_active: updated.is_active, revoked_sessions: num(updated.revoked_sessions) },
  });
  return json(updated);
}

async function adminUpdateOrganization(user: SessionUser, orgId: string, body: any) {
  const org = await sqlOne<any>(`select * from organizations where id = $1`, [orgId]);
  if (!org) fail(404, "Organisation not found");
  const sets: string[] = [];
  const params: any[] = [];
  const setField = (col: string, value: any) => {
    params.push(value);
    sets.push(`${col} = $${params.length}`);
  };
  if (body?.name !== undefined) {
    const name = String(body.name).trim();
    if (!name) fail(400, "name cannot be empty");
    setField("name", name);
  }
  const auto = body?.auto_approve_under_paise !== undefined ? Number(body.auto_approve_under_paise) : num(org.auto_approve_under_paise);
  const second = body?.second_approval_above_paise !== undefined ? Number(body.second_approval_above_paise) : num(org.second_approval_above_paise);
  if (!Number.isInteger(auto) || auto < 0) fail(400, "auto_approve_under_paise must be a non-negative integer");
  if (!Number.isInteger(second) || second < 0) fail(400, "second_approval_above_paise must be a non-negative integer");
  if (second < auto) fail(400, "second_approval_above_paise must be greater than or equal to auto_approve_under_paise");
  if (body?.auto_approve_under_paise !== undefined) setField("auto_approve_under_paise", auto);
  if (body?.second_approval_above_paise !== undefined) setField("second_approval_above_paise", second);
  if (sets.length === 0) fail(400, "No supported fields supplied");
  params.push(orgId);
  const updated = await sqlOne<any>(
    `update organizations set ${sets.join(", ")}, updated_at = now() where id = $${params.length}
     returning id, name, auto_approve_under_paise, second_approval_above_paise`,
    params
  );
  await audit("ADMIN_ORGANIZATION_UPDATED", "organization", orgId, { orgId: user.org_id, userId: user.id });
  return json({
    id: updated.id,
    name: updated.name,
    auto_approve_under_paise: num(updated.auto_approve_under_paise),
    second_approval_above_paise: num(updated.second_approval_above_paise),
  });
}

async function toggleVerify(user: SessionUser, vendorId: string, body: any = {}, explicit = false) {
  const v = await sqlOne<any>(`select id, is_verified, verification_status, trust_level from vendors where id = $1`, [vendorId]);
  if (!v) fail(404, "Vendor not found");
  if (explicit && typeof body.is_verified !== "boolean") fail(400, "is_verified must be a boolean");
  const reason = String(body.reason || "").trim();
  if (explicit && !reason) fail(400, "A verification decision reason is required");
  if (reason.length > 2000) fail(400, "Verification reason is too long");
  const next = explicit ? body.is_verified : !v.is_verified;
  // Explicit decisions are replay-safe rather than reversing the original action.
  if (explicit && v.is_verified === next) return json(v);
  const updated = await sqlOne<any>(
    `update vendors set is_verified = $1, verification_status = $2,
      trust_level = case when $1 then case when coalesce(trust_level, 'unverified') = 'unverified' then 'basic' else trust_level end else 'unverified' end,
      updated_at = now() where id = $3
      returning id, is_verified, verification_status, trust_level`,
    [next, next ? "verified" : "unverified", vendorId]
  );
  await audit("VENDOR_VERIFICATION_TOGGLED", "vendor", vendorId, {
    orgId: user.org_id, userId: user.id,
    details: { is_verified: next, previous_is_verified: v.is_verified, reason: reason || "Legacy toggle endpoint" },
  });
  return json(updated);
}

async function addMaterial(user: SessionUser, body: any) {
  const name = String(body?.name || "").trim();
  const categoryId = String(body?.category_id || "").trim();
  const subcategoryId = String(body?.subcategory_id || "").trim();
  const unit = String(body?.unit || "Unit").trim() || "Unit";
  const spec = String(body?.spec || "").trim() || null;
  if (!name || name.length > 255 || !categoryId || !subcategoryId) fail(400, "Material name, category and subcategory are required");
  if (unit.length > 50) fail(400, "Unit cannot exceed 50 characters");
  const subcategory = await sqlOne<any>(
    `select s.id from material_subcategories s join material_categories c on c.id=s.category_id
     where s.id=$1 and c.id=$2`, [subcategoryId, categoryId]);
  if (!subcategory) fail(400, "Subcategory does not belong to the selected category");
  const material = await sqlOne<any>(
    `insert into materials (id, category_id, subcategory_id, name, spec, unit, created_at, updated_at)
     select $1::text,$2::text,$3::text,$4::text,$5::text,$6::text,now(),now()
     where not exists (
       select 1 from materials where subcategory_id=$3::text and lower(trim(name))=lower(trim($4::text))
       and lower(trim(coalesce(spec,'')))=lower(trim(coalesce($5::text,'')))
       and lower(trim(unit))=lower(trim($6::text))
     )
     returning id,name,category_id,subcategory_id,unit`,
    [newId("mat"), categoryId, subcategoryId, name, spec, unit]);
  if (!material) fail(409, "An identical material already exists in this subcategory");
  await audit("MATERIAL_CREATED", "material", material.id, { orgId: user.org_id, userId: user.id, details: { category_id: categoryId, subcategory_id: subcategoryId } });
  return json(material);
}

/* --------------------- Notifications & WhatsApp -------------------- */

function clientIp(req: NextRequest): string | null {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) return forwarded.split(",")[0].trim().slice(0, 64);
  return null;
}

function serializeConsent(row: any) {
  if (!row) return null;
  return {
    id: row.id,
    vendor_id: row.vendor_id,
    user_id: row.user_id,
    phone: row.phone,
    status: row.status,
    source: row.source,
    consent_text_version: row.consent_text_version,
    granted_at: iso(row.granted_at),
    revoked_at: iso(row.revoked_at),
  };
}

async function notificationProviderStatus(req: NextRequest) {
  await requireUser(req);
  const provider = getWhatsAppProvider();
  return json({
    provider: provider.name,
    mock: provider.name === "mock",
    configured: provider.configured,
    app_secret_configured: Boolean(String(process.env.WHATSAPP_APP_SECRET || "").trim()),
    verify_token_configured: Boolean(String(process.env.WHATSAPP_VERIFY_TOKEN || "").trim()),
    consent_text_version: DEFAULT_CONSENT_VERSION,
  });
}

async function listWhatsAppTemplates(req: NextRequest) {
  await requireUser(req);
  await ensureDefaultTemplates();
  const rows = await sql<any>(
    `select * from whatsapp_templates where is_active = true order by category asc, name asc`
  );
  return json(
    rows.map((row) => ({
      id: row.id,
      name: row.name,
      display_name: row.display_name,
      language: row.language,
      category: row.category,
      body_template: row.body_template,
      variables: (() => {
        try {
          return JSON.parse(row.variables_json || "[]");
        } catch {
          return [];
        }
      })(),
      meta_template_name: row.meta_template_name,
      status: row.status,
    }))
  );
}

async function getWhatsAppConsent(req: NextRequest) {
  const user = await requireUser(req);
  const url = new URL(req.url);
  const phoneParam = (url.searchParams.get("phone") || "").trim();
  const vendorIdParam = (url.searchParams.get("vendor_id") || "").trim();
  const vendor = await findLinkedVendorForUser(user);
  const targetVendorId = vendorIdParam || vendor?.id || null;
  const targetPhone = phoneParam || vendor?.phone || null;
  if (!targetPhone) fail(400, "A phone number or vendor_id is required.");
  if (user.role !== "admin") {
    if (!vendor) fail(403, "Only claimed vendor profiles can view WhatsApp consent.");
    if (targetVendorId && targetVendorId !== vendor.id) fail(403, "Access denied");
    if (phoneParam && normalizePhone(phoneParam) !== normalizePhone(vendor.phone)) {
      fail(403, "Access denied");
    }
  }
  const active = await getActiveConsent(targetPhone, { vendorId: targetVendorId });
  const latest = await sqlOne<any>(
    `select * from whatsapp_consents where phone = $1 order by created_at desc limit 1`,
    [normalizePhone(targetPhone)]
  );
  const vendorOptIn = targetVendorId
    ? await sqlOne<any>(`select whatsapp_opt_in from vendors where id = $1`, [targetVendorId])
    : null;
  return json({
    phone: normalizePhone(targetPhone),
    vendor_id: targetVendorId,
    granted: Boolean(active) || Boolean(vendorOptIn?.whatsapp_opt_in),
    active_consent: serializeConsent(active),
    latest_record: serializeConsent(latest),
    vendor_whatsapp_opt_in: Boolean(vendorOptIn?.whatsapp_opt_in),
  });
}

async function grantWhatsAppConsent(req: NextRequest, body: any) {
  const user = await requireUser(req);
  const vendor = await findLinkedVendorForUser(user);
  const targetVendorId = String(body.vendor_id || vendor?.id || "") || null;
  const targetPhone = String(body.phone || vendor?.phone || "").trim();
  if (!targetPhone) fail(400, "A phone number is required.");
  if (user.role !== "admin") {
    if (!vendor) fail(403, "Only claimed vendor profiles can grant consent.");
    if (targetVendorId && targetVendorId !== vendor.id) fail(403, "Access denied");
    if (normalizePhone(targetPhone) !== normalizePhone(vendor.phone)) {
      fail(403, "Consent can only be granted for your own registered number.");
    }
  }
  const row = await recordConsent(targetPhone, {
    vendorId: targetVendorId,
    userId: user.id,
    source: String(body.source || "vendor_portal"),
    ipAddress: clientIp(req),
    userAgent: (req.headers.get("user-agent") || "").slice(0, 255) || null,
    consentTextVersion: String(body.consent_text_version || DEFAULT_CONSENT_VERSION),
  });
  await audit(
    "WHATSAPP_CONSENT_GRANTED",
    targetVendorId ? "vendor" : "phone",
    targetVendorId || normalizePhone(targetPhone),
    {
      orgId: user.org_id,
      userId: user.id,
      details: { source: row.source, consent_text_version: row.consent_text_version },
    }
  );
  return json({ status: "success", consent: serializeConsent(row) });
}

async function revokeWhatsAppConsent(req: NextRequest, body: any) {
  const user = await requireUser(req);
  const vendor = await findLinkedVendorForUser(user);
  const targetVendorId = String(body.vendor_id || vendor?.id || "") || null;
  const targetPhone = String(body.phone || vendor?.phone || "").trim();
  if (!targetPhone) fail(400, "A phone number is required.");
  if (user.role !== "admin") {
    if (!vendor) fail(403, "Only claimed vendor profiles can revoke consent.");
    if (targetVendorId && targetVendorId !== vendor.id) fail(403, "Access denied");
    if (normalizePhone(targetPhone) !== normalizePhone(vendor.phone)) fail(403, "Access denied");
  }
  await revokeConsent(targetPhone, {
    vendorId: targetVendorId,
    source: String(body.source || "vendor_portal"),
    notes: "Revoked via portal",
  });
  await audit(
    "WHATSAPP_CONSENT_REVOKED",
    targetVendorId ? "vendor" : "phone",
    targetVendorId || normalizePhone(targetPhone),
    {
      orgId: user.org_id,
      userId: user.id,
      details: { source: String(body.source || "vendor_portal") },
    }
  );
  return json({ status: "success", phone: normalizePhone(targetPhone), granted: false });
}

async function vendorPhoneVerification(req: NextRequest, user: SessionUser, action: string, body: any) {
  if (!isVendor(user)) fail(403, "Only the owning supplier may verify its phone.");
  const vendor = await resolveVendorForUser(user);
  if (!vendor.is_active || vendor.org_id !== user.org_id) fail(403, "Supplier profile is unavailable.");
  const phone = normalizePhone(vendor.phone);
  if (!/^\+91[6-9]\d{9}$/.test(phone)) fail(400, "Save a valid Indian mobile number in your store profile first.");
  const state = await getVendorPhoneConfirmationState(vendor.id, vendor.phone);
  if (vendor.is_verified || vendor.verification_status === "verified" || state.phone_confirmed_by_builder || state.phone_confirmed_by_vendor) {
    return json({ verified: true, already_verified: true });
  }
  const purpose = VENDOR_PHONE_OTP_PREFIX + vendor.id;
  try {
    if (action === "send") {
      if (!checkOtpRateLimit(phone)) fail(429, "Too many verification code requests. Try again later.");
      const payload = await issueOtp(phone, { purpose, requestedIp: clientIp(req) });
      if (payload.delivery_status === "failed") fail(503, "Could not deliver the verification code. Try again later.");
      return json({ status: "success", ...payload });
    }
    const proof = await verifyOtp(phone, String(body?.code || ""), { purpose });
    if (String(proof.provider_message_id || "").startsWith("wamid.mock.")) {
      return json({ verified: false, test_only: true });
    }
    const current = await getVendorPhoneConfirmationState(vendor.id, vendor.phone);
    if (!current.phone_confirmed_by_vendor) fail(409, "The registered phone changed or delivery could not be verified. Request a new code.");
    await audit("VENDOR_PHONE_SELF_VERIFIED", "vendor", vendor.id, { orgId: user.org_id, userId: user.id });
    return json({ verified: true });
  } catch (error) {
    if (error instanceof OTPError) return json({ detail: { message: error.message } }, 400);
    throw error;
  }
}

async function sendWhatsAppOtp(req: NextRequest, body: any) {
  if (String(body?.purpose || "").startsWith(VENDOR_PHONE_OTP_PREFIX)) fail(403, "Use the authenticated supplier verification route.");
  const purpose = String(body?.purpose || OTP_PURPOSE_PHONE_VERIFICATION);
  if (![OTP_PURPOSE_PHONE_VERIFICATION, OTP_PURPOSE_REGISTRATION].includes(purpose)) fail(400, "Unsupported verification purpose.");
  const phone = normalizePhone(body.phone);
  if (!/^\+91[6-9]\d{9}$/.test(phone)) fail(400, "Enter a valid Indian mobile number.");
  if (!checkOtpRateLimit(phone)) {
    fail(429, "Too many verification code requests. Try again later.");
  }
  try {
    const payload = await issueOtp(phone, { purpose, requestedIp: clientIp(req) });
    if (payload.delivery_status === "failed") fail(503, "Could not deliver the verification code. Try again later.");
    return json({ status: "success", ...payload });
  } catch (error) {
    if (error instanceof OTPError) return json({ detail: { message: error.message } }, 400);
    throw error;
  }
}

async function verifyWhatsAppOtp(body: any) {
  if (String(body?.purpose || "").startsWith(VENDOR_PHONE_OTP_PREFIX)) fail(403, "Use the authenticated supplier verification route.");
  const purpose = String(body?.purpose || OTP_PURPOSE_PHONE_VERIFICATION);
  if (![OTP_PURPOSE_PHONE_VERIFICATION, OTP_PURPOSE_REGISTRATION].includes(purpose)) fail(400, "Unsupported verification purpose.");
  try {
    const row = await verifyOtp(String(body.phone || ""), String(body.code || ""), {
      purpose,
    });
    return json({ status: "success", verified: true, phone: row.phone, purpose: row.purpose });
  } catch (error: any) {
    if (error instanceof OTPError) {
      const detail: Record<string, any> = { message: error.message };
      if (error.remainingAttempts !== undefined) {
        detail.remaining_attempts = error.remainingAttempts;
      }
      return json({ detail }, 400);
    }
    throw error;
  }
}

async function listWhatsAppMessages(req: NextRequest) {
  const user = await requireUser(req);
  if (user.role !== "admin") fail(403, "Administrator access required");
  const url = new URL(req.url);
  const limitRaw = parseInt(url.searchParams.get("limit") || "50", 10);
  const limit = Math.min(200, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50));
  const status = (url.searchParams.get("status") || "").trim();
  const rows = status
    ? await sql<any>(
        `select * from whatsapp_messages where status = $1 order by created_at desc limit ${limit}`,
        [status]
      )
    : await sql<any>(`select * from whatsapp_messages order by created_at desc limit ${limit}`);
  return json(
    rows.map((row) => ({
      id: row.id,
      vendor_id: row.vendor_id,
      template_name: row.template_name,
      recipient: row.recipient,
      provider: row.provider,
      provider_message_id: row.provider_message_id,
      status: row.status,
      error_message: row.error_message,
      sent_at: iso(row.sent_at),
      delivered_at: iso(row.delivered_at),
      read_at: iso(row.read_at),
      created_at: iso(row.created_at),
    }))
  );
}

async function listNotificationLogs(req: NextRequest) {
  const user = await requireUser(req);
  if (user.role !== "admin") fail(403, "Administrator access required");
  const url = new URL(req.url);
  const limitRaw = parseInt(url.searchParams.get("limit") || "50", 10);
  const limit = Math.min(100, Math.max(1, Number.isFinite(limitRaw) ? limitRaw : 50));
  const rows = await sql<any>(
    `select * from notification_logs order by created_at desc limit ${limit}`
  );
  return json(
    rows.map((row) => ({
      id: row.id,
      channel: row.channel,
      recipient: row.recipient,
      template_name: row.template_name,
      status: row.status,
      created_at: iso(row.created_at),
    }))
  );
}

async function dispatchWhatsAppNotification(req: NextRequest, body: any) {
  const user = await requireUser(req);
  requireRole(user, ["buyer", "builder", "approver"]);
  const vendorId = String(body.vendor_id || "") || null;
  if (vendorId) {
    const vendor = await sqlOne<any>(
      `select id, name, whatsapp_opt_in from vendors where id = $1`,
      [vendorId]
    );
    if (vendor && !vendor.whatsapp_opt_in) {
      fail(
        400,
        `Vendor ${vendor.name} has not opted in for automated WhatsApp communications under DPDP Act 2023.`
      );
    }
  }
  try {
    const result = await sendTemplateMessage({
      templateName: String(body.template_name || ""),
      recipient: String(body.recipient_phone || ""),
      parameters: body.parameters || {},
      vendorId,
      requireConsent: true,
      purpose: "builder_dispatch",
    });
    return json({
      status: result.status === "failed" ? "failed" : "success",
      message: `Notification processed via template: ${body.template_name}`,
      notification_id: result.message_id,
      provider: result.provider,
      provider_message_id: result.provider_message_id,
      delivery_status: result.status,
      rendered_body: result.rendered_body,
    });
  } catch (error: any) {
    if (error instanceof WhatsAppError) {
      return json({ detail: error.message }, 400);
    }
    throw error;
  }
}

async function whatsappWebhookGet(req: NextRequest) {
  const url = new URL(req.url);
  const challenge = verifyMetaChallenge(
    url.searchParams.get("hub.mode"),
    url.searchParams.get("hub.verify_token"),
    url.searchParams.get("hub.challenge")
  );
  if (challenge === null) return json({ detail: "Webhook verification failed" }, 403);
  return new NextResponse(challenge, {
    status: 200,
    headers: { "Content-Type": "text/plain" },
  });
}

async function whatsappWebhookPost(req: NextRequest) {
  const rawBody = await req.text();
  const signature = req.headers.get("x-hub-signature-256");
  if (!verifyMetaSignature(rawBody, signature)) {
    return json({ detail: "Invalid WhatsApp webhook signature" }, 401);
  }
  const replayKey = `${signature}:${crypto.createHash("sha256").update(rawBody, "utf8").digest("hex")}`;
  if (!checkAndRecordWebhookReplay(replayKey)) {
    return json({ detail: "Replayed WhatsApp webhook delivery" }, 409);
  }
  let payload: any = {};
  try {
    payload = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return json({ detail: "Invalid JSON payload" }, 400);
  }
  if (payload && typeof payload === "object" && "event_type" in payload) {
    const eventType = String(payload.event_type || "");
    const fromPhone = normalizePhone(payload.from_phone);
    const text = payload.text;
    if (eventType === "opt_out" || (text && String(text).trim().toUpperCase() === "STOP")) {
      let vendor: any = null;
      if (fromPhone.length >= 10) {
        vendor = await sqlOne<any>(
          `select id from vendors where phone like $1 limit 1`,
          [`%${fromPhone.slice(-10)}`]
        );
      }
      if (vendor?.id) {
        await sql(`update vendors set whatsapp_opt_in = false, updated_at = now() where id = $1`, [
          vendor.id,
        ]);
      }
      await revokeConsent(fromPhone, {
        vendorId: vendor?.id || null,
        source: "whatsapp_opt_out",
        notes: "STOP",
      });
      return json({
        status: "success",
        message: vendor?.id ? `Vendor ${vendor.id} opted out successfully` : "Opt-out recorded",
      });
    }
    if (eventType === "message_delivered" || eventType === "message_read") {
      const providerId = payload.provider_message_id || payload.message_id;
      if (providerId) {
        await sql(
          `update whatsapp_messages set status = $2, updated_at = now() where provider_message_id = $1`,
          [String(providerId), eventType === "message_delivered" ? "delivered" : "read"]
        );
      }
    }
    return json({ status: "received", event: eventType });
  }
  if (!payload || typeof payload !== "object" || !("entry" in payload)) {
    return json({ detail: "Unsupported WhatsApp webhook payload" }, 400);
  }
  if (!validateMetaWebhookTimestamp(payload)) {
    return json({ detail: "Stale or invalid WhatsApp webhook timestamp" }, 400);
  }
  const handled = { statuses: 0, messages: 0, opt_outs: 0 };
  for (const entry of Array.isArray(payload.entry) ? payload.entry : []) {
    for (const change of Array.isArray(entry?.changes) ? entry.changes : []) {
      const value = change?.value || {};
      for (const status of Array.isArray(value.statuses) ? value.statuses : []) {
        const providerId = status?.id;
        const newStatus = status?.status;
        if (!providerId || !newStatus) continue;
        const row = await sqlOne<any>(
          `select id from whatsapp_messages where provider_message_id = $1 limit 1`,
          [String(providerId)]
        );
        if (!row?.id) continue;
        const statusStr = String(newStatus);
        if (["sent", "delivered", "read", "failed"].includes(statusStr)) {
          await sql(
            `update whatsapp_messages
                set status = $2,
                    sent_at = case when $2 = 'sent' then coalesce(sent_at, now()) else sent_at end,
                    delivered_at = case when $2 = 'delivered' then coalesce(delivered_at, now()) else delivered_at end,
                    read_at = case when $2 = 'read' then coalesce(read_at, now()) else read_at end,
                    updated_at = now()
              where id = $1`,
            [row.id, statusStr]
          );
          await sql(
            `update rfq_vendor_invitations set notify_status = $2, updated_at = now()
             where notify_message_id = $1 and notify_status not in ('delivered','read')
               and (notify_status <> 'failed' or $2 in ('delivered','read'))`,
            [row.id, statusStr]
          );
          handled.statuses += 1;
        }
      }
      for (const message of Array.isArray(value.messages) ? value.messages : []) {
        handled.messages += 1;
        const text = String(message?.text?.body || "").trim().toUpperCase();
        if (text === "STOP") {
          const fromPhone = normalizePhone(message?.from);
          if (!fromPhone) continue;
          const vendor = await sqlOne<any>(
            `select id from vendors where phone like $1 limit 1`,
            [`%${fromPhone.slice(-10)}`]
          );
          if (vendor?.id) {
            await sql(`update vendors set whatsapp_opt_in = false, updated_at = now() where id = $1`, [
              vendor.id,
            ]);
          }
          await revokeConsent(fromPhone, {
            vendorId: vendor?.id || null,
            source: "whatsapp_opt_out",
            notes: "STOP",
          });
          handled.opt_outs += 1;
        }
      }
    }
  }
  return json({ status: "success", handled });
}

/* ---------------------------- Dispatcher --------------------------- */

async function dispatch(req: NextRequest, path: string[]) {
  const method = req.method.toUpperCase();
  const [p0, p1, p2, p3, p4, p5, p6] = path;

  const publicFallback = () => {
    const url = new URL(req.url);
    if (method !== "GET") return null;

    if (p0 === "vendors" && !p1) return listVendors(req).catch(() => json(fallbackVendors(url.searchParams)));
    if (p0 === "vendors" && p1 && !p2 && p1 !== "me") {
      return getVendor(p1).catch(() => {
        const vendor = fallbackVendorDetail(p1);
        return vendor ? json(vendor) : json({ detail: "Vendor not found" }, 404);
      });
    }
    if (p0 === "catalogue" && p1 === "categories" && !p2) {
      return sql<any>(
        `select c.id, c.name, c.slug,
                count(distinct m.id)::int as material_count,
                count(distinct s.id)::int as subcategory_count
         from material_categories c
         left join material_subcategories s on s.category_id = c.id
         left join materials m on m.category_id = c.id and m.is_active = true
         group by c.id, c.name, c.slug
         order by c.name asc`
      )
        .then((rows) =>
          json(
            rows.map((r: any) => ({
              id: r.id,
              name: r.name,
              slug: r.slug,
              material_count: num(r.material_count),
              subcategory_count: num(r.subcategory_count),
            }))
          )
        )
        .catch(() => json(fallbackCategories()));
    }
    if (p0 === "catalogue" && p1 === "categories" && p2 && p3 === "subcategories") {
      return listCategorySubcategories(p2).catch(() => {
        const data = fallbackCategorySubcategories(p2);
        return data ? json(data) : json({ detail: "Category not found" }, 404);
      });
    }
    if (p0 === "catalogue" && p1 === "materials" && !p2) {
      return json(fallbackMaterials(url.searchParams));
    }
    if (p0 === "catalogue" && p1 === "materials" && p2 && p3 === "options" && method === "GET") {
      return json([]);
    }
    if (p0 === "catalogue" && p1 === "materials" && p2 && !p3) {
      return materialDetail(p2).catch(() => {
        const material = fallbackMaterialDetail(p2);
        return material ? json(material) : json({ detail: "Material not found" }, 404);
      });
    }
    if (p0 === "services" && !p1) {
      return listServices(req).catch(() => json(fallbackServices(url.searchParams)));
    }
    if (p0 === "services" && p1 === "categories" && !p2) {
      return listServiceCategories().catch(() => json(fallbackServiceCategories()));
    }
    if (p0 === "services" && p1 && !p2) {
      return getServiceDetail(p1).catch(() => {
        const service = fallbackServiceDetail(p1);
        return service ? json(service) : json({ detail: "Service not found" }, 404);
      });
    }
    return null;
  };

  if (!dbConfigured()) {
    const fallback = publicFallback();
    if (fallback) return fallback;
    return json(
      {
        detail:
          "Server database is not configured. Add DATABASE_URL (your Neon Postgres connection string) to the deployment environment.",
      },
      503
    );
  }

  if (p0 === "builders") {
    if (p1 === "me" && !p2) {
      const user = await requireUser(req);
      if (method === "GET") return getMyBuilderProfile(user);
      if (method === "POST") return createMyBuilderProfile(user, await req.json().catch(() => ({})));
      if (method === "PATCH" || method === "PUT") {
        return updateMyBuilderProfile(user, await req.json().catch(() => ({})));
      }
    }
  }

  if (p0 === "vendors") {
    if (!p1) {
      if (method === "GET") return listVendors(req);
    }
    if (p1 === "me") {
      const user = await requireUser(req);
      if (!p2 && method === "GET") return getMyVendor(user);
      if (p2 === "phone-verification" && (p3 === "send" || p3 === "verify") && !p4 && method === "POST") {
        return vendorPhoneVerification(req, user, p3, await req.json().catch(() => ({})));
      }
      if (!p2 && (method === "PUT" || method === "PATCH")) return updateMyVendor(user, await req.json().catch(() => ({})));
      if (p2 === "quotes" && method === "GET") return listMyVendorQuotes(user);
      if (p2 === "listings") {
        if (!p3 && method === "GET") return listMyProductListings(req, user);
        if (!p3 && method === "POST") return createMyProductListing(user, await req.json().catch(() => ({})));
        if (p3 && !p4 && (method === "PUT" || method === "PATCH")) return updateMyProductListing(user, p3, await req.json().catch(() => ({})));
        if (p3 && !p4 && method === "DELETE") return setMyProductListingActive(user, p3, false);
        if (p3 && p4 === "deactivate" && method === "POST") return setMyProductListingActive(user, p3, false);
        if (p3 && p4 === "activate" && method === "POST") return setMyProductListingActive(user, p3, true);
      }
      if (p2 === "services") {
        if (!p3 && method === "GET") return listMyServiceListings(user);
        if (!p3 && method === "POST") return createMyServiceListing(user, await req.json().catch(() => ({})));
        if (p3 && !p4 && (method === "PUT" || method === "PATCH")) return updateMyServiceListing(user, p3, await req.json().catch(() => ({})));
        if (p3 && !p4 && method === "DELETE") return setMyServiceListingActive(user, p3, false);
        if (p3 && p4 === "deactivate" && method === "POST") return setMyServiceListingActive(user, p3, false);
        if (p3 && p4 === "activate" && method === "POST") return setMyServiceListingActive(user, p3, true);
      }
      if (p2 === "imports") {
        if (p3 === "upload" && method === "POST") return wfVendorUpload(req, user);
        if (!p3 && method === "GET") return wfListVendorImports(user);
        if (p3 && !p4 && method === "GET") return wfVendorImportDetail(user, p3);
        if (p3 && p4 === "source-file" && method === "GET") {
          return wfSourceFile(p3, new URL(req.url).searchParams.get("t") || "", ["vendor", "admin"]);
        }
        if (p3 && p4 === "download-url" && method === "GET") return wfVendorDownloadUrl(user, p3);
        if (p3 && p4 === "history" && method === "GET") return wfVendorImportHistory(user, p3);
        if (p3 && p4 === "revalidate" && method === "POST") return wfRevalidateImport(user, p3);
        if (p3 && p4 === "confirm" && method === "POST") return wfConfirmImport(user, p3, await req.json().catch(() => ({})));
        if (p3 && p4 === "rows" && p5 && (method === "PUT" || method === "PATCH")) {
          return wfEditImportRow(user, p3, p5, await req.json().catch(() => ({})));
        }
        if (p3 && p4 === "rows" && p5 && p6 === "duplicate-resolution" && method === "POST") {
          return wfResolveDuplicate(user, p3, p5, await req.json().catch(() => ({})));
        }
      }
      if (p2 === "submissions") {
        if (!p3 && method === "GET") return wfListVendorSubmissions(user);
        if (p3 && !p4 && method === "GET") return wfVendorSubmissionDetail(user, p3);
      }
    }
    if (p1 && p2 === "listings" && !p3 && method === "GET") {
      return listPublicVendorListings(p1);
    }
    if (p1 && !p2) {
      if (method === "GET") return getVendor(p1);
      if (method === "PUT" || method === "PATCH") {
        const user = await requireUser(req);
        return updateVendor(user, p1, await req.json().catch(() => ({})));
      }
    }
    if (p1 && p2 === "claim" && method === "POST") {
      const user = await requireUser(req);
      return claimVendor(user, p1, await req.json().catch(() => ({})));
    }
    if (p1 && p2 === "verification" && method === "POST") {
      const user = await requireUser(req);
      return submitVendorVerification(user, p1, await req.json().catch(() => ({})));
    }
    if (p1 && p2 === "favourite" && method === "GET") {
      const user = await requireUser(req);
      requireBuilder(user);
      return getBuilderFavouriteForVendor(user, p1);
    }
    if (p1 && p2 === "favourite" && (method === "POST" || method === "PUT" || method === "PATCH")) {
      const user = await requireUser(req);
      requireBuilder(user);
      return upsertBuilderFavourite(user, { ...(await req.json().catch(() => ({}))), vendor_id: p1 });
    }
    if (p1 && p2 === "favourite" && method === "DELETE") {
      const user = await requireUser(req);
      requireBuilder(user);
      return deleteBuilderFavourite(user, p1);
    }
  }

  if (p0 === "catalogue") {
    if (p1 === "units" && p2 === "convert" && method === "GET") {
      const url = new URL(req.url);
      const rawQty = Number(url.searchParams.get("quantity"));
      const fromUnit = url.searchParams.get("from_unit") || "";
      const toUnit = url.searchParams.get("to_unit") || "";
      const material = url.searchParams.get("material") || null;
      const confirmed = url.searchParams.get("confirmed") === "true";
      if (!Number.isFinite(rawQty) || rawQty < 0) fail(400, "quantity must be a non-negative number");
      const result = convertWithMaterial(rawQty, fromUnit, toUnit, material, confirmed);
      if (!result.compatible) fail(400, result.detail || "Incompatible unit conversion");
      return json(result);
    }
    if (p1 === "units" && !p2 && method === "GET") {
      return json({
        units: Object.entries(CANONICAL_UNITS)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([unit, meta]) => ({ unit, dimension: meta.dimension, base_factor: String(meta.factor) })),
      });
    }
    if (p1 === "categories" && p2 && p3 === "subcategories" && method === "GET") {
      return listCategorySubcategories(p2);
    }
    if (p1 === "materials" && p2 && p3 === "options" && method === "GET") {
      return json(await verifiedProductPaths(p2));
    }
    if (p1 === "materials" && p2) {
      if (p3 === "vendors" && method === "GET") return materialVendors(req, p2);
      if (p3 === "listings" && method === "GET") return materialApprovedListings(req, p2);
      if (!p3 && method === "GET") return materialDetail(p2);
    }
  }

  if (p0 === "services") {
    if (!p1 && method === "GET") return listServices(req);
    if (p1 === "categories" && !p2 && method === "GET") return listServiceCategories();
    if (p1 && p2 === "vendors" && method === "GET") return getServiceVendors(req, p1);
    if (p1 && !p2 && method === "GET") return getServiceDetail(p1);
  }

  if (p0 === "projects") {
    const user = await requireUser(req);
    if (!p1) {
      if (method === "GET") return listProjects(user);
      if (method === "POST") {
        requireBuilder(user);
        return createProject(user, await req.json().catch(() => ({})));
      }
    }
    if (p1) {
      if (method === "GET") return projectDetail(user, p1);
      if (method === "PATCH" || method === "PUT") {
        requireBuilder(user);
        return updateProject(user, p1, await req.json().catch(() => ({})));
      }
    }
  }

  if (p0 === "builder" && p1 === "favourites" && !p2 && method === "GET") {
    const user = await requireUser(req);
    requireBuilder(user);
    return listBuilderFavourites(user);
  }
  if (p0 === "builder" && p1 === "favourites" && !p2 && method === "POST") {
    const user = await requireUser(req);
    requireBuilder(user);
    return upsertBuilderFavourite(user, await req.json().catch(() => ({})));
  }
  if (p0 === "builder" && p1 === "favourites" && p2 && !p3 && (method === "PATCH" || method === "PUT")) {
    const user = await requireUser(req);
    requireBuilder(user);
    return upsertBuilderFavourite(user, { ...(await req.json().catch(() => ({}))), vendor_id: p2 });
  }
  if (p0 === "builder" && p1 === "favourites" && p2 && !p3 && method === "DELETE") {
    const user = await requireUser(req);
    requireBuilder(user);
    return deleteBuilderFavourite(user, p2);
  }

  if (p0 === "procurement") {
    if (p1 === "builder" && p2 === "metrics" && method === "GET") {
      const user = await requireUser(req);
      requireBuilder(user);
      return builderMetrics(user);
    }

    if (p1 === "requirements") {
      if (!p2) {
        const user = await requireUser(req);
        if (method === "GET") return listRequirements(user, new URL(req.url).searchParams.get("project_id"));
        if (method === "POST") {
          requireBuilder(user);
          return createRequirement(user, await req.json().catch(() => ({})));
        }
      }
      if (p2 && p3 === "match-vendors" && method === "POST") {
        const user = await requireUser(req);
        return matchVendors(user, p2, await req.json().catch(() => ({})));
      }
      if (p2 && !p3 && method === "GET") {
        const user = await requireUser(req);
        return requirementDetail(user, p2);
      }
    }

    if (p1 === "rfqs") {
      if (!p2) {
        const user = await requireUser(req);
        if (method === "GET") return listRfqs(user);
        if (method === "POST") {
          requireBuilder(user);
          return createRfq(user, await req.json().catch(() => ({})));
        }
      }
      if (p2 && !p4 && ((p3 === "extend-collection" && method === "POST") ||
          (p3 === "digest-status" && method === "GET"))) {
        const user = await requireUser(req);
        if (user.org_type !== "builder") fail(403, "Builder access required.");
        requireRole(user, ["buyer", "builder", "approver"]);
        if (method === "GET") return digestStatusForOrg(user.org_id, p2);
        return extendBuilderCollection(req, p2, await req.json().catch(() => ({})), user.org_id, user.id);
      }
      if (p2 && p3 === "share-link" && !p4 && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return createRfqShareLink(user,p2);
      }
      if (p2 && p3 === "decline" && method === "POST") {
        return declineVendorInvitation(req, p2, await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "invite-links" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return inviteVendorsForRfq(user, p2, await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "invitations" && p4 && p5 === "resend" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return notifyInvitation(user, p2, p4);
      }
      if (p2 && p3 === "invitations" && p4 && p5 === "revoke" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return revokeVendorInvitation(user, p2, p4);
      }
      if (p2 && p3 === "cancel" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return cancelRfq(user, p2);
      }
      if (p2 && p3 === "expire" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return expireRfq(user, p2);
      }
      if (p2 && p3 === "close" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return closeRfq(user, p2);
      }
      if (p2 && p3 === "quotes" && method === "GET") {
        const user = await requireUser(req);
        return compareQuotes(user, p2);
      }
      if (p2 && p3 === "eligible-vendors" && method === "GET") {
        const user = await requireUser(req);
        requireBuilder(user);
        return rfqEligibleVendors(user, p2);
      }
      if (p2 && !p3 && method === "GET") {
        const user = await requireUser(req);
        return rfqDetail(user, p2);
      }
    }

    if (p1 === "quotes") {
      if (!p2 && method === "POST") {
        return submitQuote(req, await req.json().catch(() => ({})));
      }
      if (p2 === "compare" && p3 && method === "GET") {
        const user = await requireUser(req);
        return compareQuotes(user, p3);
      }
      if (p2 && p3 === "approval-request" && !p4 && method === "POST") {
        const user = await requireUser(req);
        return recordQuoteApprovalAction(user, p2, "request", await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "approval-decisions" && !p4 && method === "POST") {
        const user = await requireUser(req);
        return recordQuoteApprovalAction(user, p2, "approve", await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "award" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return awardQuote(user, p2, await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "reject" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        return rejectQuote(user, p2, await req.json().catch(() => ({})));
      }
    }

    if (p1 === "approval-requests" && !p2 && method === "GET") {
      const user = await requireUser(req);
      return listQuoteApprovalQueue(user);
    }

    if (p1 === "history" && !p2 && method === "GET") {
      const user = await requireUser(req);
      return getProcurementHistory(user, new URL(req.url).searchParams);
    }

    if (p1 === "vendor" && p2 === "orders" && !p3 && method === "GET") {
      const user = await requireUser(req);
      return listVendorPurchaseOrders(user);
    }

    if (p1 === "purchase-management" && !p2 && method === "GET") {
      const user = await requireUser(req);
      requireBuilder(user);
      return purchaseManagementSummary(user);
    }

    if (p1 === "public-form" && p2 && p3 === "claim-share" && !p4 && method === "POST") {
      return claimRfqShareLink(p2, await req.json().catch(() => ({})));
    }
    if (p1 === "public-form" && p2 && !p3 && method === "GET") {
      return publicQuoteForm(p2, req);
    }

    if (p1 === "purchase-orders") {
      if (!p2 && method === "GET") {
        const user = await requireUser(req);
        return listPurchaseOrders(user);
      }
      if (p2 && !p3 && method === "GET") {
        const user = await requireUser(req);
        return getPurchaseOrderDetail(user, p2);
      }
      if (p2 && p3 === "pdf" && method === "GET") {
        const user = await requireUser(req);
        return downloadPurchaseOrderPdf(user, p2);
      }
      if (p2 && p3 === "acknowledge" && method === "POST") {
        const user = await requireUser(req);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => acknowledgePurchaseOrder(user, p2, body));
      }
      if (p2 && p3 === "accept" && method === "POST") {
        const user = await requireUser(req);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => vendorAcceptPurchaseOrder(user, p2, body));
      }
      if (p2 && p3 === "reject" && method === "POST") {
        const user = await requireUser(req);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => vendorRejectPurchaseOrder(user, p2, body));
      }
      if (p2 && p3 === "delivery" && !p4 && method === "GET") {
        const user = await requireUser(req);
        return getPoDelivery(user, p2);
      }
      if (p2 && p3 === "delivery" && p4 === "history" && method === "GET") {
        const user = await requireUser(req);
        return getPoDelivery(user, p2);
      }
      if (p2 && p3 === "delivery" && !p4 && (method === "PATCH" || method === "POST")) {
        const user = await requireUser(req);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => updatePoDelivery(user, p2, body));
      }
      if (p2 && p3 === "approvals" && !p4 && method === "GET") {
        const user = await requireUser(req);
        return listPurchaseOrderApprovals(user, p2);
      }
      if (p2 && p3 === "approvals" && !p4 && method === "POST") {
        const user = await requireUser(req);
        return approvePurchaseOrder(user, p2, await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "revisions" && !p4 && method === "GET") {
        const user = await requireUser(req);
        return listPurchaseOrderRevisions(user, p2);
      }
      if (p2 && p3 === "revisions" && !p4 && method === "POST") {
        const user = await requireUser(req);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => revisePurchaseOrder(user, p2, body));
      }
      if (p2 && p3 === "grn" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => createPoGrn(user, p2, body));
      }
      if (p2 && p3 === "grns" && !p4 && method === "GET") {
        const user = await requireUser(req);
        return listPoGrns(user, p2);
      }
      if (p2 && p3 === "grns" && p4 && p5 === "exception" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => reviewPoGrnException(user, p2, p4, body));
      }
      if (p2 && p3 === "grns" && p4 && !p5 && method === "GET") {
        const user = await requireUser(req);
        return getPoGrnDetail(user, p2, p4);
      }
      if (p2 && p3 === "invoices" && !p4 && method === "POST") {
        const user = await requireUser(req);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => submitPoInvoice(user, p2, body));
      }
      if (p2 && p3 === "invoices" && p4 && p5 === "review" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => reviewPoInvoice(user, p2, p4, body));
      }
      if (p2 && p3 === "payments" && method === "POST") {
        const user = await requireUser(req);
        requireBuilder(user);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => recordPoPayment(user, p2, body));
      }
      if (p2 && p3 === "status" && (method === "PATCH" || method === "POST")) {
        const user = await requireUser(req);
        if (!isVendor(user)) requireBuilder(user);
        const body = await req.json().catch(() => ({}));
        return withSqlTransaction(() => updatePurchaseOrderStatus(user, p2, body));
      }
    }
  }

  if (p0 === "notifications") {
    if (p1 === "whatsapp") {
      if (p2 === "provider-status" && method === "GET") return notificationProviderStatus(req);
      if (p2 === "templates" && method === "GET") return listWhatsAppTemplates(req);
      if (p2 === "consent") {
        if (!p3 && method === "GET") return getWhatsAppConsent(req);
        if (!p3 && method === "POST") {
          return grantWhatsAppConsent(req, await req.json().catch(() => ({})));
        }
        if (p3 === "revoke" && method === "POST") {
          return revokeWhatsAppConsent(req, await req.json().catch(() => ({})));
        }
      }
      if (p2 === "otp" && p3 === "send" && method === "POST") {
        return sendWhatsAppOtp(req, await req.json().catch(() => ({})));
      }
      if (p2 === "otp" && p3 === "verify" && method === "POST") {
        return verifyWhatsAppOtp(await req.json().catch(() => ({})));
      }
      if (p2 === "messages" && method === "GET") return listWhatsAppMessages(req);
      if (p2 === "webhook" && method === "GET") return whatsappWebhookGet(req);
      if (p2 === "webhook" && method === "POST") return whatsappWebhookPost(req);
    }
    if (p1 === "dispatch" && method === "POST") {
      return dispatchWhatsAppNotification(req, await req.json().catch(() => ({})));
    }
    if (p1 === "logs" && method === "GET") return listNotificationLogs(req);
  }

  if (p0 === "amal") {
    if (p1 === "webhook" && p2 === "indent" && method === "POST") {
      const user = await requireUser(req);
      return amalIndent(user, await req.json().catch(() => ({})));
    }
    if (p1 === "status" && p2 && method === "GET") {
      const user = await requireUser(req);
      const sync = await sqlOne<any>(
        `select s.*, r.status as req_status from amal_sync_logs s left join requirements r on r.id = s.requirement_id
         where s.external_indent_id = $1 and ($2 = 'admin' or s.org_id = $3)`,
        [p2, user.role, user.org_id]
      );
      if (!sync) fail(404, "External indent not found");
      return json({
        external_indent_id: p2,
        requirement_id: sync.requirement_id,
        sync_status: sync.status,
        procurement_status: sync.req_status || "unknown",
        created_at: iso(sync.created_at),
      });
    }
  }

  if (p0 === "integrations") {
    if (p1 === "auth-check" && !p2 && method === "GET") return handleIntegrationAuthCheck(req);
    if (p1 === "activity" && p2 && !p3 && method === "GET") {
      const user = await requireUser(req);
      requireBuilder(user);
      return getIntegrationActivity(user, p2);
    }
    if (p1 === "config") {
      const user = await requireUser(req);
      requireBuilder(user);
      if (method === "GET") return getIntegrationConfig(user);
      if (method === "PATCH") return updateIntegrationConfig(user, await req.json().catch(() => ({})));
    }
    if (p1 === "api-keys") {
      const user = await requireUser(req);
      requireBuilder(user);
      if (!p2 && method === "POST") return createIntegrationApiKey(user, await req.json().catch(() => ({})));
      if (p2 && p3 === "revoke" && method === "POST") return revokeIntegrationApiKey(user, p2);
      if (p2 && p3 === "regenerate" && method === "POST") return regenerateIntegrationApiKey(user, p2);
    }
    if (p1 === "webhook") {
      const user = await requireUser(req);
      requireBuilder(user);
      if (!p2 && method === "PUT") return configureIntegrationWebhook(user, await req.json().catch(() => ({})));
      if (p2 === "test" && method === "POST") return testIntegrationWebhook(user);
      if (p2 === "deliveries" && p3 && path[4] === "retry" && method === "POST") {
        return retryIntegrationWebhookDelivery(user, p3);
      }
    }
    if (p1 === "requirements") {
      if (!p2 && method === "POST") return handleInboundRequirement(req, await req.json().catch(() => ({})));
      if (p2 && !p3 && method === "GET") return handleIntegrationGetRequirement(req, p2);
    }
    if (p1 === "purchase-orders") {
      if (!p2 && method === "GET") return handleIntegrationListPurchaseOrders(req);
      if (p2 && p3 === "pdf" && method === "GET") return handleIntegrationGetPurchaseOrderPdf(req, p2);
      if (p2 && !p3 && method === "GET") return handleIntegrationGetPurchaseOrder(req, p2);
    }
    if (p1 === "webhooks" && p2 === "dispatch-due" && method === "GET") {
      return runScheduledCron(req);
    }
    if (p1 === "webhooks" && p2 === "dispatch-due" && method === "POST") {
      const user = await requireUser(req);
      requireBuilder(user);
      const body = await req.json().catch(() => ({}));
      const jobs = await dispatchDueComparisonJobs(user, {
        force: Boolean(body?.force),
        orgId: user.role === "admin" && Boolean(body?.force) ? null : user.org_id,
      });
      return json({ dispatched_count: jobs.length, jobs });
    }
    if (p1 === "rfqs") {
      if (p2 && p3 === "selection" && method === "POST") {
        return handleIntegrationSelectQuotation(req, p2, await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "extend-collection" && method === "POST") {
        return handleExtendCollection(req, p2, await req.json().catch(() => ({})));
      }
      if (p2 && p3 === "digest-status" && method === "GET") {
        return handleDigestStatus(req, p2);
      }
      if (p2 && p3 === "revise" && method === "POST") return handleReviseRfq(req, p2, await req.json().catch(() => ({})));
      if (p2 && p3 === "quotes" && method === "GET") return handleIntegrationGetRfqQuotes(req, p2);
      if (p2 && !p3 && method === "GET") return handleIntegrationGetRfq(req, p2);
    }
  }

  if (p0 === "admin") {
    const user = await requireUser(req);
    if (user.role !== "admin") fail(403, "Administrator access required");
    if (p1 === "overview" && method === "GET") return adminOverview(req);
    if (p1 === "requirements" && !p2 && method === "GET") return adminListRequirements(user, req);
    if (p1 === "requirements" && p2 && !p3 && method === "GET") return adminRequirementDetail(user, p2);
    if (p1 === "catalogue" && p2 === "review" && !p3 && method === "GET") return adminCatalogueReview(user, req);
    if (p1 === "catalogue" && p2 === "review" && p3 === "source-mappings" && p4 && p5 === "transition" && !p6 && method === "POST") {
      return adminTransitionCatalogueReview(user, p4, await req.json().catch(() => ({})));
    }
    if (p1 === "rfqs" && !p2 && method === "GET") return adminRfqs(req);
    if (p1 === "audit-logs" && method === "GET") return adminAuditLogs();
    if (p1 === "vendors" && !p2 && method === "GET") return adminVendors(req);
    if (p1 === "vendors" && p2 && p3 === "toggle-verify" && method === "POST") return toggleVerify(user, p2, await req.json().catch(() => ({})));
    if (p1 === "vendors" && p2 && p3 === "verification" && method === "POST") {
      return toggleVerify(user, p2, await req.json().catch(() => ({})), true);
    }
    if (p1 === "vendors" && p2 && p3 === "trust-level" && method === "POST") {
      return setVendorTrustLevel(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "users" && !p2 && method === "GET") return adminUsers(req);
    if (p1 === "users" && p2 && !p3 && (method === "PATCH" || method === "PUT")) {
      return adminUpdateUser(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "organizations" && !p2 && method === "GET") return adminOrganizations();
    if (p1 === "organizations" && p2 && !p3 && (method === "PATCH" || method === "PUT")) {
      return adminUpdateOrganization(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "organizations" && p2 && p3 === "toggle-active" && method === "POST") {
      return adminToggleOrganization(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "builders" && method === "GET") return adminBuilders();
    if (p1 === "integrations" && !p2 && method === "GET") {
      return adminIntegrationOverview(user, new URL(req.url).searchParams);
    }
    if (p1 === "integrations" && p2 && p3 === "disable" && method === "POST") {
      return adminDisableIntegration(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "integrations" && p2 && p3 === "enable" && method === "POST") {
      return adminEnableIntegration(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "integrations" && p2 && p3 === "credentials" && p4 === "revoke-all" && method === "POST") {
      return adminRevokeAllIntegrationCredentials(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "integrations" && p2 && p3 === "credentials" && p4 && p5 === "revoke" && method === "POST") {
      return adminRevokeIntegrationCredentialAction(user, p2, p4, await req.json().catch(() => ({})));
    }
    if (p1 === "integrations" && p2 && p3 === "webhooks" && p4 && p5 === "disable" && method === "POST") {
      return adminSetWebhookEndpointEnabled(user, p2, p4, false, await req.json().catch(() => ({})));
    }
    if (p1 === "integrations" && p2 && p3 === "webhooks" && p4 && p5 === "enable" && method === "POST") {
      return adminSetWebhookEndpointEnabled(user, p2, p4, true, await req.json().catch(() => ({})));
    }
    if (p1 === "materials" && method === "POST") return addMaterial(user, await req.json().catch(() => ({})));
    if (p1 === "verifications" && !p2 && method === "GET") return adminVerifications(req);
    if (p1 === "verifications" && p2 && p3 === "review" && method === "POST") {
      return adminReviewVerification(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "mappings" && !p2 && method === "GET") return listAdminMappings(req);
    if (p1 === "mappings" && p2 === "review" && method === "POST") return reviewAdminMapping(user, await req.json().catch(() => ({})));
    if (p1 === "duplicate-reviews" && method === "GET") return listDuplicateReviews();
    if (p1 === "listings" && !p2 && method === "GET") return listAdminProductListings(req);
    if (p1 === "listings" && p2 && p3 === "review" && method === "POST") {
      return reviewAdminProductListing(user, p2, await req.json().catch(() => ({})));
    }
    if (p1 === "catalogue" && p2 === "submissions") {
      if (!p3 && method === "GET") return wfAdminListSubmissions(user, req);
      if (p3 && !p4 && method === "GET") return wfAdminSubmissionDetail(user, p3);
      if (p3 && p4 === "history" && method === "GET") return wfAdminSubmissionHistory(user, p3);
      if (p3 && p4 === "source-download-url" && method === "GET") return wfAdminDownloadUrl(user, p3);
      if (p3 && p4 === "source-file" && method === "GET") {
        return wfAdminSourceFile(user, p3, new URL(req.url).searchParams.get("t") || "");
      }
      if (p3 && p4 === "review" && method === "POST") {
        return wfAdminReviewSubmission(user, p3, await req.json().catch(() => ({})));
      }
      if (p3 && p4 === "publish" && method === "POST") {
        return wfAdminPublishSubmission(user, p3, await req.json().catch(() => ({})));
      }
      if (p3 && p4 === "rows" && p5 && (method === "PATCH" || method === "PUT" || method === "POST")) {
        return wfAdminMapRow(user, p3, p5, await req.json().catch(() => ({})));
      }
      if (p3 && p4 === "category-proposals" && p5 && method === "POST") {
        return wfAdminReviewProposal(user, p3, p5, await req.json().catch(() => ({})));
      }
    }
  }

  return json({ detail: `Unknown endpoint: ${method} /${path.join("/")}` }, 404);
}

async function handle(req: NextRequest, ctx: { params: Promise<{ path: string[] }> }) {
  try {
    const { path } = await ctx.params;
    const started = performance.now();
    const response = await dispatch(req, path || []);
    try {
      response.headers.set("Server-Timing", `app;dur=${(performance.now() - started).toFixed(1)}`);
      const route = (path || []).join("/");
      if (dbConfigured() && req.method === "GET" && response.status === 200 &&
          !req.headers.has("authorization") && !req.headers.has("cookie") &&
          ["catalogue/categories", "catalogue/materials", "services", "services/categories"].includes(route)) {
        response.headers.set("Cache-Control", "public, max-age=10, s-maxage=30, stale-while-revalidate=30");
      }
    } catch { /* Instrumentation must never change the response. */ }
    return response;
  } catch (error: any) {
    if (error instanceof SigningConfigError) {
      console.error("[api-catchall] SigningConfigError:", error?.message);
      return json({ detail: "Server signing configuration error.", request_id: crypto.randomUUID?.() || String(Date.now()) }, 500);
    }
    if (error instanceof NeonSqlError && error.commitOutcomeUncertain) {
      console.error("[api-catchall] NeonSqlError uncertain commit:", error?.message);
      return json(
        {
          detail:
            "A transient database communication error occurred after sending this change. Please refresh to confirm whether it succeeded before retrying.",
          uncertain_commit: true,
          failure_kind: error.failureKind,
          request_id: crypto.randomUUID?.() || String(Date.now()),
        },
        503
      );
    }
    const status =
      error instanceof HttpError || error instanceof WorkflowError
        ? error.status
        : error instanceof CatalogImportError
        ? error.statusCode
        : 500;
    if (status >= 500) {
      // Never leak internal error details for 5xx
      const rid = crypto.randomUUID?.() || String(Date.now());
      console.error("[api-catchall] Unhandled 5xx", rid, error?.stack || error?.message || error);
      return json({ detail: "An internal server error occurred.", request_id: rid }, 500);
    }
    // For 4xx, preserve the message if it's a controlled error (not raw stack)
    return json({ detail: error?.message || "Request error" }, status);
  }
}

export async function GET(req: NextRequest, ctx: any) {
  return handle(req, ctx);
}
export async function POST(req: NextRequest, ctx: any) {
  return handle(req, ctx);
}
export async function PUT(req: NextRequest, ctx: any) {
  return handle(req, ctx);
}
export async function PATCH(req: NextRequest, ctx: any) {
  return handle(req, ctx);
}
export async function DELETE(req: NextRequest, ctx: any) {
  return handle(req, ctx);
}
