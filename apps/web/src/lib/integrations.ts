import { collectionFields, rfqSubmissionClosesAt, resolveRfqSubmissionClosesAt } from "./rfq-collection";
import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import {
  dbConfigured,
  iso,
  isUniqueViolation,
  money,
  newId,
  num,
  sql,
  sqlOne,
  todayCode,
  yearPrefix,
} from "@/lib/neon";
import { signVendorInviteToken, type SessionUser } from "@/lib/server-auth";
import { ensureRfqShortSharePath } from "@/lib/rfq-short-link";
import { getApiBaseUrlDisplay, getPublicBaseUrl } from "@/lib/site-url";
import { awardQuoteCore, PurchaseAwardError } from "@/lib/purchase-award";
import { buildPurchaseOrderPdf } from "@/lib/po-pdf";
import {
  isValidWebhookUrl,
  OutboundUrlError,
  postWebhookSafely,
  validateOutboundWebhookUrl,
} from "@/lib/ssrf";

const DEFAULT_COMPARISON_WINDOW_MINUTES = 60;

export const RETRY_DELAYS_SECONDS = [60, 300, 1800, 7200, 43200] as const;
const ALLOWED_WEBHOOK_EVENTS = new Set([
  "rfq.created",
  "quote.received",
  "quotation.submitted",
  "quotation.revised",
  "rfq.comparison_ready",
  "rfq.comparison.ready",
  "rfq.completed",
  "purchase_order.created",
  "purchase_order.status_updated",
  "rfq.collection_extended",
]);

/**
 * Backward-compatible event equivalence groups. The dotted canonical names
 * (quotation.submitted / quotation.revised / rfq.comparison.ready) are
 * equivalent to the legacy names (quote.received / rfq.comparison_ready).
 * An endpoint subscribed to either spelling receives exactly one delivery
 * per logical occurrence, under the name it actually subscribed to, and the
 * stable event id keeps retries and duplicate scheduler ticks idempotent.
 */
const EVENT_EQUIVALENCE_GROUPS: string[][] = [
  ["quotation.submitted", "quote.received"],
  ["quotation.revised", "quote.received"],
  ["rfq.comparison.ready", "rfq.comparison_ready"],
];

function eventEquivalenceNames(eventType: string): string[] {
  for (const group of EVENT_EQUIVALENCE_GROUPS) {
    if (group.includes(eventType)) return group;
  }
  return [eventType];
}

/** Returns the event name to deliver for this endpoint, or null if it is not subscribed. */
function selectDeliveredEventName(subscribed: string[], eventType: string): string | null {
  if (subscribed.includes(eventType)) return eventType;
  for (const name of eventEquivalenceNames(eventType)) {
    if (name !== eventType && subscribed.includes(name)) return name;
  }
  return null;
}
const ALL_WEBHOOK_EVENTS = Array.from(ALLOWED_WEBHOOK_EVENTS);
const MAX_COMPARISON_WINDOW_MINUTES = 1440;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_REQUESTS = 120;
const rateBuckets = new Map<string, number[]>();

export type WebhookTransport = (
  url: string,
  bodyBytes: Buffer,
  headers: Record<string, string>,
  timeoutMs?: number
) => Promise<{ status: number; body: string }>;

const defaultWebhookTransport: WebhookTransport = async (url, bodyBytes, headers, timeoutMs = 5000) => {
  return postWebhookSafely(url, bodyBytes, headers, timeoutMs);
};

let activeWebhookTransport: WebhookTransport = defaultWebhookTransport;

export function setWebhookPostTransport(fn?: WebhookTransport) {
  activeWebhookTransport = fn || defaultWebhookTransport;
}

function getWebhookEncryptionKey(): Buffer {
  const raw = (process.env.INTEGRATION_ENCRYPTION_KEY || "").trim();
  if (raw) {
    return crypto.createHash("sha256").update(raw, "utf8").digest();
  }
  const base =
    (process.env.RFQ_INVITE_SECRET || process.env.JWT_SECRET_KEY || process.env.SECRET_KEY || "").trim() ||
    "nanjilbuilds-dev-ephemeral-webhook-enc-key";
  return crypto.createHmac("sha256", base).update("nanjilbuilds:webhook_secret_enc:v1", "utf8").digest();
}

function keystream(key: Buffer, nonce: Buffer, length: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  let counter = 0;
  while (total < length) {
    const ctr = Buffer.alloc(4);
    ctr.writeUInt32BE(counter, 0);
    const block = crypto.createHmac("sha256", key).update(Buffer.concat([nonce, ctr])).digest();
    chunks.push(block);
    total += block.length;
    counter += 1;
  }
  return Buffer.concat(chunks).subarray(0, length);
}

export function encryptWebhookSecret(plaintext: string): string {
  const key = getWebhookEncryptionKey();
  const nonce = crypto.randomBytes(16);
  const pt = Buffer.from(plaintext, "utf8");
  const ks = keystream(key, nonce, pt.length);
  const ct = Buffer.alloc(pt.length);
  for (let i = 0; i < pt.length; i++) {
    ct[i] = pt[i] ^ ks[i];
  }
  const tag = crypto.createHmac("sha256", key).update(Buffer.concat([Buffer.from("tag:", "utf8"), nonce, ct])).digest();
  return `enc_v1:${Buffer.concat([nonce, ct, tag]).toString("base64url")}`;
}

export function decryptWebhookSecret(ciphertext: string): string {
  if (!ciphertext.startsWith("enc_v1:")) {
    throw new Error("Unsupported webhook secret encoding");
  }
  const raw = Buffer.from(ciphertext.slice("enc_v1:".length), "base64url");
  if (raw.length < 48) {
    throw new Error("Corrupted webhook secret payload");
  }
  const nonce = raw.subarray(0, 16);
  const ct = raw.subarray(16, raw.length - 32);
  const tag = raw.subarray(raw.length - 32);
  const key = getWebhookEncryptionKey();
  const expectedTag = crypto.createHmac("sha256", key).update(Buffer.concat([Buffer.from("tag:", "utf8"), nonce, ct])).digest();
  if (!crypto.timingSafeEqual(tag, expectedTag)) {
    throw new Error("Webhook secret authentication tag mismatch");
  }
  const ks = keystream(key, nonce, ct.length);
  const pt = Buffer.alloc(ct.length);
  for (let i = 0; i < ct.length; i++) {
    pt[i] = ct[i] ^ ks[i];
  }
  return pt.toString("utf8");
}

function getApiKeyCopyEncryptionKey(): Buffer {
  const raw = (process.env.API_KEY_ENCRYPTION_SECRET || process.env.INTEGRATION_ENCRYPTION_KEY || "").trim();
  if (raw) {
    return crypto.createHash("sha256").update(`nanjilbuilds:api_key_copy:${raw}`, "utf8").digest();
  }
  const base =
    (process.env.RFQ_INVITE_SECRET || process.env.JWT_SECRET_KEY || process.env.SECRET_KEY || "").trim() ||
    "nanjilbuilds-dev-ephemeral-api-key-enc";
  return crypto.createHmac("sha256", base).update("nanjilbuilds:api_key_enc:v1", "utf8").digest();
}

// AES-256-GCM at-rest copy of an active API key, so it can be copied again.
export function encryptApiKeyCopy(plaintext: string): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", getApiKeyCopyEncryptionKey(), iv);
  const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `akgcm_v1:${Buffer.concat([iv, tag, ct]).toString("base64url")}`;
}

export function decryptApiKeyCopy(encoded: string): string {
  if (!encoded.startsWith("akgcm_v1:")) {
    // Legacy copies written with the webhook secret cipher before AES-GCM.
    return decryptWebhookSecret(encoded);
  }
  const raw = Buffer.from(encoded.slice("akgcm_v1:".length), "base64url");
  if (raw.length < 12 + 16 + 1) throw new Error("Corrupted API key copy payload");
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(12, 28);
  const ct = raw.subarray(28);
  const decipher = crypto.createDecipheriv("aes-256-gcm", getApiKeyCopyEncryptionKey(), iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
}

export function signWebhookPayload(secret: string, timestamp: number, rawBody: Buffer | string): string {
  const bodyBuf = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  const signed = Buffer.concat([Buffer.from(`${timestamp}.`, "utf8"), bodyBuf]);
  return `sha256=${crypto.createHmac("sha256", secret).update(signed).digest("hex")}`;
}

export { isValidWebhookUrl };

function hashApiKey(rawKey: string): string {
  return crypto.createHash("sha256").update(rawKey.trim(), "utf8").digest("hex");
}

function j(data: any, status = 200) {
  return NextResponse.json(data, { status });
}

function errResp(status: number, detail: string) {
  return NextResponse.json({ detail }, { status });
}

function publicBaseUrl(): string {
  return getPublicBaseUrl();
}

function canonicalSortJson(value: any): any {
  if (Array.isArray(value)) return value.map(canonicalSortJson);
  if (value && typeof value === "object") {
    const out: Record<string, any> = {};
    for (const k of Object.keys(value).sort()) {
      out[k] = canonicalSortJson(value[k]);
    }
    return out;
  }
  return value;
}

async function ensureBuilderOrg(user: SessionUser) {
  const org = await sqlOne<any>(`select * from organizations where id = $1`, [user.org_id]);
  if (!org || org.org_type === "vendor" || org.is_active === false) {
    return null;
  }
  return org;
}

async function getOrCreateOrgIntegration(org: any) {
  let intg = await sqlOne<any>(
    `select * from integrations where org_id = $1 order by created_at asc limit 1`,
    [org.id]
  );
  if (!intg) {
    intg = await sqlOne<any>(
      `insert into integrations (id, org_id, provider, display_name, is_enabled, comparison_window_minutes, created_at, updated_at)
       values ($1, $2, 'generic', $3, true, $4, now(), now())
       returning *`,
      [newId("int"), org.id, `${org.name} Builder Integration`, DEFAULT_COMPARISON_WINDOW_MINUTES]
    );
  }
  return intg;
}

async function auditIntegration(action: string, entityType: string, entityId: string, opts: { orgId?: string; userId?: string; details?: any } = {}) {
  await sql(
    `insert into audit_logs (id, org_id, user_id, action, entity_type, entity_id, details, ip_address, created_at)
     values ($1, $2, $3, $4, $5, $6, $7, 'server', now())`,
    [newId("aud"), opts.orgId || null, opts.userId || null, action, entityType, entityId, JSON.stringify(opts.details || {})]
  ).catch(() => undefined);
}

async function nextSeqCode(prefix: string, table: string, column: string, width: number): Promise<string> {
  try {
    const row = await sqlOne<any>(
      `insert into document_counters (counter_key, last_value, created_at, updated_at)
       values ($1, coalesce((select max(case when substring(${column} from (length($1)+1)) ~ '^[0-9]+$' then substring(${column} from (length($1)+1))::bigint end) from ${table} where ${column} like $2), 0) + 1, now(), now())
       on conflict (counter_key) do update
       set last_value = greatest(document_counters.last_value, coalesce((select max(case when substring(${column} from (length($1)+1)) ~ '^[0-9]+$' then substring(${column} from (length($1)+1))::bigint end) from ${table} where ${column} like $2), 0)) + 1,
           updated_at = now()
       returning last_value`,
      [prefix, `${prefix}%`]
    );
    const val = num(row?.last_value);
    const digits = String(val);
    return `${prefix}${digits.length >= width ? digits : digits.padStart(width, "0")}`;
  } catch {
    const rows = await sql<any>(`select ${column} as code from ${table} where ${column} like $1`, [`${prefix}%`]);
    let max = 0;
    for (const r of rows) {
      const s = String(r.code || "");
      if (s.startsWith(prefix)) {
        const suf = s.slice(prefix.length);
        if (/^\d+$/.test(suf)) max = Math.max(max, parseInt(suf, 10));
      }
    }
    const digits = String(max + 1);
    return `${prefix}${digits.length >= width ? digits : digits.padStart(width, "0")}`;
  }
}

export async function buildRfqComparisonData(rfq: any, submittedThrough?: string) {
  // Scheduled snapshots must use the checkpoint cutoff, not the time a retry
  // happens to run. The normal live comparison remains unrestricted.
  const cutoffClause = submittedThrough ? " and q.created_at <= ($3::timestamptz AT TIME ZONE 'UTC')" : "";
  const quotes = await sql<any>(
    `select q.*, v.name as vendor_name, v.town as vendor_town, v.is_verified,
            v.contact_person as vendor_contact_person, v.phone as vendor_phone,
            evr.external_vendor_ref
     from quotes q
     left join vendors v on v.id = q.vendor_id
     left join external_vendor_references evr on evr.org_id = $2 and evr.shadow_vendor_id = q.vendor_id
     where q.rfq_id = $1${cutoffClause}`,
    submittedThrough ? [rfq.id, rfq.org_id, submittedThrough] : [rfq.id, rfq.org_id]
  );

  const rfqItems = await sql<any>(
    `select rfi.id as rfq_line_item_id, rli.*
     from rfq_line_items rfi
     join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1
     order by rfi.issue_order, rli.id`,
    [rfq.id]
  );
  const invitationRows = await sql<any>(
    `select vendor_id, status from rfq_vendor_invitations where rfq_id = $1`,
    [rfq.id]
  );
  const activeInvites = invitationRows.filter(
    (i: any) => String(i.status || "").trim().toLowerCase() !== "declined"
  );
  const invitedVendorIds = new Set(activeInvites.map((i: any) => String(i.vendor_id)));
  const quotedVendorIds = new Set(quotes.map((q: any) => String(q.vendor_id)));
  const quotedInvitedCount = [...invitedVendorIds].filter((id) => quotedVendorIds.has(id)).length;

  const expectedItems = rfqItems.map((it: any) => ({
    requirement_line_item_id: it.id,
    rfq_line_item_id: it.rfq_line_item_id,
    external_item_id: it.external_item_id ?? null,
    ...catalogueIds(it),
    material_name: it.material_name,
    requirement_kind: it.requirement_kind || (it.service_id ? "service" : "material"),
    subcategory_name: it.subcategory_name || "General",
    spec_notes: it.spec_notes || null,
    quantity: num(it.quantity),
    unit: it.unit,
    duration_text: it.duration_text || null,
    capacity_or_workers: it.capacity_or_workers || null,
    target_price_paise: it.target_price_paise !== null && it.target_price_paise !== undefined ? num(it.target_price_paise) : null,
  }));

  const identityByRli = new Map(expectedItems.map(item => [item.requirement_line_item_id, item]));
  const summary = {
    invited_vendors: invitedVendorIds.size,
    quotes_received: quotes.length,
    pending_responses: Math.max(0, invitedVendorIds.size - quotedInvitedCount),
    closing_time: rfqSubmissionClosesAt(rfq),
  };

  if (quotes.length === 0) {
    return {
      rfq_id: rfq.id,
      rfq_number: rfq.rfq_number,
      revision: num(rfq.revision) || 1,
      status: rfq.status,
      quotes_count: 0,
      suppliers_quoted: [],
      comparison_matrix: [],
      requirement_items: expectedItems,
      summary,
      recommendation: null,
      revisions_by_vendor: {},
    };
  }

  const toPaise = (value: any) => num(value);
  const excludedStatuses = new Set(["rejected", "cancelled", "withdrawn", "draft"]);
  if (submittedThrough) excludedStatuses.add("invalid");
  const statusOf = (q: any) => String(q.status || "").trim().toLowerCase();
  const isActive = (q: any) => !excludedStatuses.has(statusOf(q));
  const todayUtc = new Date().toISOString().slice(0, 10);
  const dateOnly = (v: any) => {
    if (!v) return "";
    if (v instanceof Date) return v.toISOString().slice(0, 10);
    return String(v).slice(0, 10);
  };
  const isQuoteExpired = (q: any) => {
    const vu = dateOnly(q.valid_until);
    if (!vu) return false;
    const st = statusOf(q);
    if (["awarded", "rejected", "cancelled", "withdrawn"].includes(st)) return false;
    return vu < todayUtc;
  };
  const quoteTs = (q: any) => {
    const t = q.created_at ? new Date(q.created_at).getTime() : 0;
    return Number.isFinite(t) ? t : 0;
  };
  const latestByVendor: Record<string, any> = {};
  for (const q of quotes) {
    if (!isActive(q)) continue;
    const cur = latestByVendor[String(q.vendor_id)];
    const qRev = num(q.revision_number) || 1;
    const curRev = cur ? num(cur.revision_number) || 1 : 0;
    if (
      !cur ||
      qRev > curRev ||
      (qRev === curRev && quoteTs(q) > quoteTs(cur)) ||
      (qRev === curRev && quoteTs(q) === quoteTs(cur) && String(q.id) > String(cur.id))
    ) {
      latestByVendor[String(q.vendor_id)] = q;
    }
  }
  const latestIds = new Set(Object.values(latestByVendor).map((q: any) => String(q.id)));
  const revisionsByVendor: Record<string, any[]> = {};
  const sortedQuotes = [...quotes].sort((a: any, b: any) => {
    const av = String(a.vendor_id || "").localeCompare(String(b.vendor_id || ""));
    if (av !== 0) return av;
    const ar = num(a.revision_number) || 1;
    const br = num(b.revision_number) || 1;
    if (ar !== br) return ar - br;
    return quoteTs(a) - quoteTs(b);
  });
  for (const q of sortedQuotes) {
    const vid = String(q.vendor_id);
    const list = revisionsByVendor[vid] || [];
    list.push({
      quote_id: q.id,
      quote_number: q.quote_number || null,
      vendor_id: q.vendor_id,
      status: q.status || null,
      revision_number: num(q.revision_number) || 1,
      previous_quote_id: q.previous_quote_id || null,
      submission_outcome: q.submission_outcome || null,
      total_paise: toPaise(q.total_paise),
      total_inr: money(q.total_paise),
      created_at: iso(q.created_at),
      awarded_at: iso(q.awarded_at),
      rejected_at: iso(q.rejected_at),
      rejection_reason: q.rejection_reason || null,
      cancelled_at: iso(q.cancelled_at),
    });
    revisionsByVendor[vid] = list;
  }
  const matrix: any[] = [];
  for (const q of quotes) {
    const lines = await sql<any>(`select * from quote_line_items where quote_id = $1`, [q.id]);
    const lineDict: Record<string, any> = {};
    const lineList: any[] = [];
    const lineByRli: Record<string, any> = {};
    const lineByName: Record<string, any[]> = {};
    for (const li of lines) {
      const lineEntry = {
        quote_line_item_id: li.id,
        requirement_line_item_id: li.requirement_line_item_id,
        rfq_line_item_id: identityByRli.get(li.requirement_line_item_id)?.rfq_line_item_id ?? null,
        external_item_id: identityByRli.get(li.requirement_line_item_id)?.external_item_id ?? null,
        material_name: li.material_name,
        brand: li.brand || null,
        manufacturer: li.manufacturer || null,
        variant: li.variant || null,
        sku: li.sku || null,
        remarks: li.remarks || null,
        ...catalogueIds(li),
        category_id: li.category_id || null,
        subcategory_id: li.subcategory_id || null,
        material_code: li.material_code || null,
        quantity: num(li.quantity),
        unit: li.unit,
        unit_price_paise: num(li.unit_price_paise),
        unit_price_inr: money(li.unit_price_paise),
        tax_rate_bps: num(li.tax_rate_bps),
        tax_rate_percent: num(li.tax_rate_bps) / 100,
        tax_paise: num(li.tax_paise),
        total_paise: num(li.total_paise),
      };
      const rliKey = String(li.requirement_line_item_id || "").trim();
      if (rliKey) lineByRli[rliKey] = lineEntry;
      const nameKey = String(li.material_name || "").trim();
      lineDict[nameKey] = lineEntry;
      const bucket = lineByName[nameKey] || [];
      bucket.push(lineEntry);
      lineByName[nameKey] = bucket;
      lineList.push({
        requirement_line_item_id: li.requirement_line_item_id,
        rfq_line_item_id: identityByRli.get(li.requirement_line_item_id)?.rfq_line_item_id ?? null,
        external_item_id: identityByRli.get(li.requirement_line_item_id)?.external_item_id ?? null,
        material: li.material_name,
        brand: li.brand || null,
        manufacturer: li.manufacturer || null,
        variant: li.variant || null,
        sku: li.sku || null,
        remarks: li.remarks || null,
        ...catalogueIds(li),
        material_code: li.material_code || null,
        requested_quantity: num(li.quantity),
        requested_unit: li.unit,
        quoted_unit_rate_paise: num(li.unit_price_paise),
        gst_percent: num(li.tax_rate_bps) / 100,
        tax_paise: num(li.tax_paise),
        line_total_paise: num(li.total_paise),
      });
    }

    const missingItems: string[] = [];
    const speculativeMismatches: string[] = [];
    for (const exp of expectedItems) {
      const matched =
        lineByRli[exp.requirement_line_item_id] ||
        (lineByName[exp.material_name] && lineByName[exp.material_name].length === 1
          ? lineByName[exp.material_name][0]
          : null);
      if (!matched) {
        missingItems.push(exp.material_name);
        continue;
      }
      if (matched.quantity !== exp.quantity || normalizeUnitForComparison(matched.unit) !== normalizeUnitForComparison(exp.unit)) {
        speculativeMismatches.push(exp.material_name);
      }
      if (!matched.unit_price_paise || matched.unit_price_paise <= 0) {
        if (!missingItems.includes(exp.material_name)) missingItems.push(exp.material_name);
      }
    }
    const isComparable =
      expectedItems.length === 0
        ? lineList.some((l: any) => l.quoted_unit_rate_paise > 0)
        : missingItems.length === 0 && speculativeMismatches.length === 0;

    const active = isActive(q);
    const isLatestRevision = latestIds.has(String(q.id));
    const isSuperseded = active && !isLatestRevision;
    const latestQuote = latestByVendor[String(q.vendor_id)] || null;
    const expired = isQuoteExpired(q);
    const effectiveStatus = expired ? "expired" : q.status || null;
    const canAward =
      active &&
      isLatestRevision &&
      statusOf(q) !== "awarded" &&
      !expired;

    matrix.push({
      quote_id: q.id,
      quote_number: q.quote_number,
      status: q.status || null,
      effective_status: effectiveStatus,
      is_expired: expired,
      revision_number: num(q.revision_number) || 1,
      previous_quote_id: q.previous_quote_id || null,
      submission_outcome: q.submission_outcome || null,
      vendor_id: q.vendor_id,
      vendor_name: q.vendor_name || "Unknown",
      vendor_source: q.external_vendor_ref ? "external" : "nanjilbuilds",
      external_vendor_ref: q.external_vendor_ref || null,
      vendor_town: q.vendor_town || "",
      contact_person: q.vendor_contact_person || null,
      contact_phone: q.vendor_phone || null,
      is_verified: Boolean(q.is_verified),
      subtotal_paise: toPaise(q.subtotal_paise),
      tax_paise: toPaise(q.tax_paise),
      delivery_paise: toPaise(q.delivery_paise),
      other_charges_paise: toPaise(q.other_charges_paise),
      total_paise: toPaise(q.total_paise),
      total_inr: money(q.total_paise),
      payment_terms: q.payment_terms,
      delivery_timeline: q.delivery_timeline || null,
      delivery_location: q.delivery_location || null,
      delivery_terms: q.delivery_terms || null,
      valid_until: q.valid_until ? String(q.valid_until) : null,
      notes: q.notes || null,
      submitted_at: iso(q.created_at),
      awarded_at: iso(q.awarded_at),
      awarded_by: q.awarded_by || null,
      rejected_at: iso(q.rejected_at),
      rejected_by: q.rejected_by || null,
      rejection_reason: q.rejection_reason || null,
      cancelled_at: iso(q.cancelled_at),
      cancellation_reason: q.cancellation_reason || null,
      is_comparable: isComparable,
      missing_items: missingItems,
      unit_or_qty_mismatches: speculativeMismatches,
      is_latest_revision: isLatestRevision,
      is_superseded: isSuperseded,
      superseded_by_quote_id: isSuperseded && latestQuote ? latestQuote.id : null,
      superseded_by_quote_number: isSuperseded && latestQuote ? latestQuote.quote_number : null,
      can_award: canAward,
      line_items: lineDict,
      line_items_by_requirement_id: lineByRli,
      items: lineList,
    });
  }

  matrix.sort((a, b) => a.total_paise - b.total_paise || String(a.quote_id).localeCompare(String(b.quote_id)));
  const comparableQuotes = matrix.filter((m) => m.is_comparable && m.can_award);
  const best = comparableQuotes[0] || null;

  return {
    rfq_id: rfq.id,
    rfq_number: rfq.rfq_number,
    revision: num(rfq.revision) || 1,
    status: rfq.status,
    quotes_count: matrix.length,
    suppliers_quoted: matrix.map((m) => m.vendor_name),
    comparison_matrix: matrix,
    requirement_items: expectedItems,
    summary,
    recommendation: best
      ? {
          recommended_quote_id: best.quote_id,
          vendor_name: best.vendor_name,
          lowest_total_inr: best.total_inr,
          reason:
            "Lowest total landed price among complete, like-for-like quotations. This is a comparison aid only — the builder must review and choose the supplier.",
        }
      : null,
    revisions_by_vendor: revisionsByVendor,
  };
}

function normalizeUnitForComparison(unit: any) {
  return String(unit || "").trim().toLowerCase().replace(/\s+/g, " ");
}

// ---- Item 5 Stage 1/5: delivery-gated digest checkpoint reconciliation ----
// Deterministic ids (see scheduleCollectionDigestCheckpoints):
//   webhook_scheduled_jobs.id = whj_digest_<rfqId>_g<gen>_<stage>
// The comparison dispatcher emits with stable event id evt_job_<jobId>. The checkpoint
// row rfq_digest_checkpoints carries the same job_id, generation and stage.
const DIGEST_JOB_EVENT_PREFIX = "evt_job_whj_digest_";
const DIGEST_JOB_ID_FROM_EVENT_PREFIX = "evt_job_";

function stableDeliveryEventId(logicalEventId: string, endpointId: string): string {
  const logical = String(logicalEventId || "");
  const endpoint = String(endpointId || "");
  const full = `${logical}:${endpoint}`;
  if (full.length <= 64) return full;
  const endpointHash = crypto.createHash("sha256").update(endpoint, "utf8").digest("hex");
  for (const take of [12, 8, 7, 6]) {
    const candidate = `${logical}:${endpointHash.slice(0, take)}`;
    if (candidate.length <= 64) return candidate;
  }
  return `evt_${crypto.createHash("sha256").update(full, "utf8").digest("hex").slice(0, 40)}`;
}

function collectionExtendedEventId(orgId: string, rfqId: string, generation: number, requestKey: string): string {
  const digest = crypto
    .createHash("sha256")
    .update(`${orgId}|${rfqId}|${generation}|${requestKey}`, "utf8")
    .digest("hex")
    .slice(0, 24);
  return `evt_rfq_ext_${digest}`;
}

function parseDigestJobIdFromEventId(eventId: any): string | null {
  const id = String(eventId || "");
  if (!id.startsWith(DIGEST_JOB_EVENT_PREFIX)) return null;
  let jobId = id.slice(DIGEST_JOB_ID_FROM_EVENT_PREFIX.length);
  jobId = jobId.split(":")[0];
  return jobId.startsWith("whj_digest_") ? jobId : null;
}

// Advances a digest checkpoint to delivered ONLY after its outbox event is confirmed
// delivered. Idempotent and concurrency-safe via a single guarded conditional UPDATE.
// It never invents quote high-water/count values: incremental quote selection populates
// last_quote_* / cumulative_count / new_count in the digest generation path; for a
// delivered event that predates that window metadata we record the truthful delivered
// status/time and leave the high-water columns untouched rather than fabricate them.
async function reconcileDigestCheckpointFromDelivery(
  deliv: any
): Promise<{ action: string; jobId?: string }> {
  const eventId = String(deliv?.event_id || "");
  const jobId = parseDigestJobIdFromEventId(eventId);
  if (!jobId) return { action: "not_digest_job" };

  const cp = await sqlOne<any>(
    `select c.*, r.collection_generation as rfq_generation
       from rfq_digest_checkpoints c
       left join rfqs r on r.id = c.rfq_id
      where c.job_id = $1
      order by c.generation desc, c.sequence asc
      limit 1`,
    [jobId]
  );
  if (!cp) return { action: "checkpoint_missing", jobId };

  const status = String(cp.status || "").toLowerCase();
  if (status === "delivered" || cp.delivered_at) return { action: "already_delivered", jobId };
  if (status === "superseded" || status === "cancelled") {
    return { action: "obsolete_terminal", jobId };
  }

  // Deterministic ids embed the generation: whj_digest_<rfqId>_g<gen>_<stage>. The exact
  // job_id join above already selects that generation's checkpoint; parse it independently
  // so event<->checkpoint identity is proven rather than inferred from the RFQ join alone.
  const finiteNum = (v: any): number => {
    if (v === null || v === undefined || v === "") return Number.NaN;
    const n = Number(v);
    return Number.isFinite(n) ? n : Number.NaN;
  };
  const cpGen = finiteNum(cp.generation);
  // Do NOT default a missing RFQ generation to the checkpoint generation (the old
  // `?? cpGen` masked an absent RFQ join). The RFQ is the monotonic lifecycle source of truth.
  const rfqGen = finiteNum(cp.rfq_generation);
  const genMatch = /_g(\d+)_(?:15|30|45|final)$/.exec(jobId);
  const eventGen = genMatch ? finiteNum(genMatch[1]) : Number.NaN;

  // Missing/malformed/conflicting generation data fails closed without any checkpoint write.
  if (![cpGen, rfqGen, eventGen].every((n) => Number.isFinite(n))) {
    return { action: "generation_data_invalid", jobId };
  }
  // Exact event -> checkpoint generation correspondence. The deterministic id + job_id
  // join makes a mismatch near-impossible; this is defense-in-depth for backfill/corruption
  // and covers an old event reaching a newer checkpoint or a new event reaching an old one.
  if (eventGen !== cpGen) {
    return { action: "event_checkpoint_generation_mismatch", jobId };
  }
  // RFQ collection generation is monotonic and bumped under the extension row lock.
  if (cpGen < rfqGen) {
    // Extension superseded this unfinished old generation; it must not finalize/deliver.
    return { action: "old_generation_skipped", jobId };
  }
  if (cpGen > rfqGen) {
    // Lifecycle invariant violation: a checkpoint/event generation can never be newer than
    // the RFQ's current collection generation. Do not advance on inconsistent state.
    return { action: "future_generation_anomaly_skipped", jobId };
  }
  // Reaching here means eventGen === cpGen === rfqGen: exact three-way correspondence.

  // Best-effort, non-fabricating extraction of the incremental window HWM/counts from the
  // immutable delivered outbox payload. The digest emitter may not populate these yet; in
  // that case every value stays null and the COALESCE UPDATE preserves existing checkpoint
  // columns. Malformed JSON/fields never throw and never overwrite good state with null.
  let hwmTs: string | null = null;
  let hwmId: string | null = null;
  let newCount: number | null = null;
  let cumCount: number | null = null;
  let revisedCount: number | null = null;
  try {
    const raw = deliv?.payload_json;
    const p =
      typeof raw === "string" ? JSON.parse(raw) : raw && typeof raw === "object" ? raw : {};
    const containers = [p, p?.digest, p?.window].filter(Boolean);
    const hwm = containers
      .map((c: any) => c?.high_water_mark || c?.cursor || c?.hwm)
      .find((h: any) => h && (h.created_at || h.ts) && h.quote_id);
    if (hwm) {
      const ts = hwm.created_at ?? hwm.ts;
      if (typeof ts === "string" && ts.trim() && !Number.isNaN(Date.parse(ts))) hwmTs = ts;
      if (typeof hwm.quote_id === "string" && hwm.quote_id.trim()) hwmId = hwm.quote_id.trim();
    }
    const pickNum = (...vals: any[]): number | null => {
      for (const v of vals) {
        const n =
          typeof v === "number" ? v
          : typeof v === "string" && v.trim() !== "" ? Number(v)
          : NaN;
        if (Number.isFinite(n) && n >= 0) return Math.trunc(n);
      }
      return null;
    };
    for (const c of containers) {
      if (newCount === null) newCount = pickNum(c?.new_count, c?.newCount, c?.counts?.newCount);
      if (revisedCount === null) revisedCount = pickNum(c?.revised_count);
      if (cumCount === null) cumCount = pickNum(c?.cumulative_count, c?.cumulativeCount, c?.counts?.cumulativeCount);
    }
  } catch {
    hwmTs = null; hwmId = null; newCount = null; cumCount = null;
  }

  const updated = await sqlOne<any>(
    `update rfq_digest_checkpoints
        set status = 'delivered',
            delivered_at = coalesce(delivered_at, now()),
            event_id = coalesce(event_id, $2),
            job_id = coalesce(job_id, $3),
            last_quote_created_at = coalesce($5::timestamptz, last_quote_created_at),
            last_quote_id = coalesce($6, last_quote_id),
            cumulative_count = coalesce($7::int, cumulative_count),
            new_count = coalesce($8::int, new_count),
            revised_count = coalesce($9::int, revised_count),
            updated_at = now()
      where id = $1
        and status not in ('delivered', 'superseded', 'cancelled')
        and generation = $4
      returning id, status, delivered_at`,
    [cp.id, eventId, jobId, rfqGen, hwmTs, hwmId, cumCount, newCount, revisedCount]
  );

  return { action: updated ? "advanced_to_delivered" : "guarded_noop", jobId };
}

/**
 * Durable, bounded, idempotent recovery for digest outbox rows that were confirmed
 * delivered to the builder webhook but whose checkpoint advance did not commit
 * (process crash between the outbox delivery commit and checkpoint reconciliation).
 *
 * It ONLY reads already-delivered outbox rows and re-runs the existing guarded
 * reconciliation; it never calls attemptDelivery / the HTTP transport, so a delivered
 * event is never POSTed again. Repeated or concurrent cron runs are safe: the
 * per-checkpoint conditional UPDATE and the already_delivered/terminal/generation
 * early-returns make every non-advancing path a no-op.
 */
export async function recoverDeliveredDigestCheckpoints(
  options: { batchSize?: number } = {}
): Promise<Record<string, any>> {
  const batchSize = Math.min(Math.max(1, Math.trunc(num(options.batchSize) || 100)), 200);
  const summary: Record<string, any> = {
    scanned: 0, reconciled: 0, already_delivered: 0, old_generation_skipped: 0,
    obsolete_terminal: 0, checkpoint_missing: 0, malformed_event: 0,
    guarded_noop: 0, not_digest_job: 0, errors: 0, batch_size: batchSize,
  };

  let rows: any[] = [];
  try {
    rows = await sql<any>(
      `select d.* from webhook_deliveries d
        where d.status = 'delivered'
          and d.delivered_at is not null
          and d.event_id like 'evt_job_whj_digest_%'
          and not exists (
            select 1 from rfq_digest_checkpoints c
             where c.job_id = substring(d.event_id from 9)
               and c.status = 'delivered'
               and c.delivered_at is not null
          )
        order by d.delivered_at asc
        limit $1`,
      [batchSize]
    );
  } catch {
    summary.errors += 1;
    return summary; // DB unavailable: do not fail the cron; next poll retries.
  }

  for (const d of rows || []) {
    summary.scanned += 1;
    // Strict parser + exact job-id join (prefix evt_job_ stripped to whj_digest_<...>).
    const jobId = parseDigestJobIdFromEventId(d?.event_id);
    if (!jobId) {
      summary.malformed_event += 1;
      continue;
    }
    try {
      const res = await reconcileDigestCheckpointFromDelivery(d);
      const action = String(res?.action || "error");
      if (action === "advanced_to_delivered") summary.reconciled += 1;
      else if (action === "already_delivered") summary.already_delivered += 1;
      else if (action === "old_generation_skipped") summary.old_generation_skipped += 1;
      else if (action === "obsolete_terminal") summary.obsolete_terminal += 1;
      else if (action === "checkpoint_missing") summary.checkpoint_missing += 1;
      else if (action === "not_digest_job") summary.not_digest_job += 1;
      else if (action === "guarded_noop") summary.guarded_noop += 1;
      else summary.errors += 1;
    } catch {
      // A reconciliation error must never make the confirmed delivery appear failed.
      summary.errors += 1;
    }
  }

  summary.recovery_count = summary.reconciled;
  return summary;
}

async function attemptDelivery(delivery: any, endpoint: any) {
  const attemptNum = num(delivery.attempt_count) + 1;
  let secret: string;
  try {
    secret = decryptWebhookSecret(endpoint.signing_secret_encrypted);
  } catch (err: any) {
    const updated = await sqlOne<any>(
      `update webhook_deliveries
       set attempt_count = $1, status = 'failed_permanent', last_error = $2, updated_at = now()
       where id = $3 returning *`,
      [attemptNum, "Webhook signing secret could not be decrypted.", delivery.id]
    );
    return updated || delivery;
  }

  const ts = Math.floor(Date.now() / 1000);
  const rawBody = Buffer.from(String(delivery.payload_json || "{}"), "utf8");
  const sig = signWebhookPayload(secret, ts, rawBody);
  const headers = {
    "Content-Type": "application/json",
    "User-Agent": "ConnectAndBuilds-Webhooks/1.0",
    "X-ConnectAndBuilds-Event": String(delivery.event_type),
    "X-ConnectAndBuilds-Event-Id": String(delivery.event_id),
    "X-ConnectAndBuilds-Timestamp": String(ts),
    "X-ConnectAndBuilds-Signature": sig,
    // Legacy aliases remain identical for existing ERP integrations.
    "X-Nanjil-Event": String(delivery.event_type),
    "X-Nanjil-Event-Id": String(delivery.event_id),
    "X-Nanjil-Timestamp": String(ts),
    "X-Nanjil-Signature": sig,
  };

  let statusCode: number | null = null;
  let errText: string | null = null;
  try {
    await validateOutboundWebhookUrl(String(endpoint.url || ""));
    const res = await activeWebhookTransport(endpoint.url, rawBody, headers, 5000);
    statusCode = res.status;
    if (statusCode >= 200 && statusCode < 300) {
      const deliveredRow =
        (await sqlOne<any>(
          `update webhook_deliveries
           set attempt_count = $1, status = 'delivered', last_http_status = $2,
               last_error = null, next_retry_at = null, delivered_at = now(), updated_at = now()
           where id = $3 returning *`,
          [attemptNum, statusCode, delivery.id]
        )) || delivery;
      // Item 5 Stage 1/5: delivery-gated checkpoint reconciliation. Runs only after the
      // outbox delivery is confirmed delivered; idempotent and failure-isolated so checkpoint
      // bookkeeping can never roll back an already-confirmed webhook. A crash between this
      // commit and checkpoint advance is recovered on the next delivery/cron poll, which
      // re-reads the same delivered outbox event and no-ops/advances without re-sending.
      try {
        await reconcileDigestCheckpointFromDelivery(deliveredRow);
      } catch {
        /* reconciliation is retried on the next poll; the webhook delivery stays confirmed */
      }
      return deliveredRow;
    }
    errText = `Receiver returned HTTP ${statusCode}`;
  } catch (err: any) {
    if (err instanceof OutboundUrlError) {
      errText = "Webhook endpoint URL is not permitted.";
    } else {
      errText = "Webhook delivery failed due to a transport error.";
    }
  }

  const delayIdx = attemptNum - 1;
  if (delayIdx < RETRY_DELAYS_SECONDS.length) {
    const delaySec = RETRY_DELAYS_SECONDS[delayIdx];
    const nextRetry = new Date(Date.now() + delaySec * 1000).toISOString();
    return (
      (await sqlOne<any>(
        `update webhook_deliveries
         set attempt_count = $1, status = 'retrying', last_http_status = $2,
             last_error = $3, next_retry_at = $4, updated_at = now()
         where id = $5 returning *`,
        [attemptNum, statusCode, errText, nextRetry, delivery.id]
      )) || delivery
    );
  }

  return (
    (await sqlOne<any>(
      `update webhook_deliveries
       set attempt_count = $1, status = 'failed_permanent', last_http_status = $2,
           last_error = $3, next_retry_at = null, updated_at = now()
       where id = $4 returning *`,
      [attemptNum, statusCode, errText, delivery.id]
    )) || delivery
  );
}

async function readStoredInboundPayload(requirementId?: string | null): Promise<any | null> {
  if (!requirementId) return null;
  try {
    const row = await sqlOne<any>(
      `select request_payload from amal_sync_logs where requirement_id = $1 and status = 'processed' order by created_at desc limit 1`,
      [requirementId]
    );
    if (!row?.request_payload) return null;
    return JSON.parse(row.request_payload);
  } catch {
    return null;
  }
}

function buildBoundQuoteLinks(rfqId: string, invs: any[]) {
  const base = publicBaseUrl();
  const links: any[] = [];
  for (const inv of invs || []) {
    const status = String(inv.status || "").toLowerCase();
    if (!inv.id || !inv.token_nonce || inv.revoked_at || status === "revoked" || status === "declined") continue;
    let expSeconds: number | undefined;
    if (inv.token_expires_at) {
      const expMs = new Date(inv.token_expires_at).getTime();
      if (Number.isFinite(expMs)) {
        if (expMs <= Date.now()) continue;
        expSeconds = Math.floor(expMs / 1000);
      }
    }
    const tok = signVendorInviteToken(rfqId, inv.vendor_id, inv.id, inv.token_nonce, expSeconds);
    const signedPath = `/quote/${rfqId}?t=${encodeURIComponent(tok)}`;
    links.push({
      vendor_source: inv.external_vendor_ref ? "external" : "nanjilbuilds",
      vendor_ref: inv.external_vendor_ref || inv.vendor_id,
      vendor_id: inv.vendor_id,
      vendor_name: inv.vendor_name || "Supplier",
      signed_path: signedPath,
      url: `${base}${signedPath}`,
    });
  }
  return links;
}

// A reusable guest link is distinct from a private, vendor-bound invitation.
export async function integrationShareLink(rfq: any, requirement?: any): Promise<string | null> {
  if (!rfq?.id || !rfq?.org_id || !["open", "issued", "active", "submitted"].includes(String(rfq.status || "").toLowerCase())) return null;
  const state = String(requirement?.status || "").toLowerCase();
  if (state && !["submitted", "rfq_created", "quoted"].includes(state)) return null;
  const cutoff = rfqSubmissionClosesAt(rfq);
  if (!cutoff || Date.parse(cutoff) <= Date.now()) return null;
  const base = publicBaseUrl();
  if (!base) return null;
  const sharePath = await ensureRfqShortSharePath(rfq);
  return sharePath ? base + sharePath : null;
}

// The outbox row is persisted before the HTTP attempt can be deferred. Claim it
// atomically so an overlapping cron/manual retry cannot send the same initial attempt.
async function deliverPendingWebhook(id: string) {
  const delivery = await sqlOne<any>(`update webhook_deliveries set status = 'sending', updated_at = now()
    where id = $1 and status = 'pending' and attempt_count = 0 returning *`, [id], { readOnly: false });
  if (!delivery) return;
  const endpoint = await sqlOne<any>(`select ep.* from webhook_endpoints ep join integrations i on i.id = ep.integration_id
    where ep.id = $1 and i.id = $2 and i.org_id = $3 and ep.is_enabled = true and i.is_enabled = true`,
    [delivery.webhook_endpoint_id, delivery.integration_id, delivery.org_id]);
  if (!endpoint) {
    await sql(`update webhook_deliveries set status = 'failed_permanent', last_error = 'Webhook endpoint or integration disabled', updated_at = now()
      where id = $1 and status = 'sending'`, [id]);
    return;
  }
  await attemptDelivery(delivery, endpoint);
}

export async function emitIntegrationEvent(opts: {
  orgId: string;
  eventType: string;
  entityType: string;
  entityId: string;
  /** Deterministic event id (e.g. for a scheduled job) so retried dispatches dedupe. */
  eventId?: string;
  rfq?: any;
  reqRow?: any;
  quote?: any;
  po?: any;
  extraData?: Record<string, any>;
  /** Optional request-lifetime scheduler; default callers retain synchronous delivery. */
  deferDelivery?: (task: () => Promise<void>) => void;
}): Promise<string[]> {
  const deliveryIds: string[] = [];
  if (!dbConfigured()) return deliveryIds;

    const integrations = await sql<any>(
      `select * from integrations where org_id = $1 and is_enabled = true`,
      [opts.orgId]
    );
    const targets: Array<{ intg: any; ep: any; deliveredEventName: string }> = [];
    for (const intg of integrations) {
      const endpoints = await sql<any>(
        `select * from webhook_endpoints where integration_id = $1 and is_enabled = true`,
        [intg.id]
      );
      for (const ep of endpoints) {
        let subscribed: string[] = [];
        try {
          subscribed = JSON.parse(ep.subscribed_events || "[]");
        } catch {
          subscribed = [];
        }
        const isTestEvent = opts.eventType === "webhook.test";
        const deliveredEventName = isTestEvent
          ? opts.eventType
          : selectDeliveredEventName(subscribed, opts.eventType);
        if (!isTestEvent && !deliveredEventName) {
          continue;
        }
        targets.push({ intg, ep, deliveredEventName });
      }
    }
    for (const { intg, ep, deliveredEventName } of targets) {
        const evtId = opts.eventId
          ? targets.length > 1
            ? stableDeliveryEventId(opts.eventId, String(ep.id))
            : opts.eventId
          : `evt_${crypto.randomBytes(12).toString("hex")}`;
        const body: Record<string, any> = {
          event: deliveredEventName,
          event_id: evtId,
          timestamp: new Date().toISOString(),
        };

        if (opts.eventType === "rfq.created" && opts.rfq) {
          const invs = await sql<any>(
            `select i.vendor_id, v.name as vendor_name, evr.external_vendor_ref, i.id, i.status, i.token_nonce, i.revoked_at, i.token_expires_at
             from rfq_vendor_invitations i
             left join vendors v on v.id = i.vendor_id
             left join external_vendor_references evr on evr.org_id = $2 and evr.shadow_vendor_id = i.vendor_id
             where i.rfq_id = $1`,
            [opts.rfq.id, opts.rfq.org_id]
          );
          body.builder_reference = opts.reqRow?.external_id || null;
          body.nanjil_requirement_id = opts.reqRow?.requirement_code || opts.rfq.requirement_id;
          body.requirement_id = opts.rfq.requirement_id;
          body.nanjil_rfq_id = opts.rfq.rfq_number;
          body.rfq_id = opts.rfq.id;
          body.revision = num(opts.rfq.revision) || 1;
          Object.assign(body, collectionFields(opts.rfq));
          body.quote_links = buildBoundQuoteLinks(opts.rfq.id, invs);
          // Inbound RFQs can also be shared with suppliers outside the directory.
          if (opts.reqRow?.integration_id || opts.reqRow?.external_id) body.rfq_share_url = await integrationShareLink(opts.rfq, opts.reqRow);
          body.items = await inboundLines(opts.rfq.id);
        } else if (opts.eventType === "quote.received" && opts.rfq && opts.quote) {
          const v = await sqlOne<any>(`select name, contact_person from vendors where id = $1`, [opts.quote.vendor_id]);
          const ext = await sqlOne<any>(
            `select external_vendor_ref from external_vendor_references where org_id = $1 and shadow_vendor_id = $2`,
            [opts.rfq.org_id, opts.quote.vendor_id]
          );
          const qLines = await sql<any>(`select * from quote_line_items where quote_id = $1`, [opts.quote.id]);
          const comp = await buildRfqComparisonData(opts.rfq);
          const itemIdentity = new Map((comp.requirement_items || []).map((it: any) => [it.requirement_line_item_id, it]));
          const storedInbound = await readStoredInboundPayload(opts.rfq.requirement_id);
          const externalPoId = storedInbound?.external_po_id || storedInbound?.builder_reference || opts.reqRow?.external_id || null;
          const externalProjectId = storedInbound?.external_project_id || storedInbound?.project?.external_id || null;
          body.builder_reference = opts.reqRow?.external_id || null;
          body.external_po_id = externalPoId;
          body.external_project_id = externalProjectId;
          body.source_system = storedInbound?.source_system || opts.rfq.source || "connect_and_build";
          body.internal_requirement_id = opts.reqRow?.requirement_code || opts.rfq.requirement_id;
          body.nanjil_requirement_id = opts.reqRow?.requirement_code || opts.rfq.requirement_id;
          body.internal_rfq_id = opts.rfq.id;
          body.nanjil_rfq_id = opts.rfq.rfq_number;
          body.rfq_id = opts.rfq.id;
          body.rfq_number = opts.rfq.rfq_number;
          body.revision = num(opts.rfq.revision) || 1;
          body.quote = {
            quote_id: opts.quote.quote_number,
            id: opts.quote.id,
            quote_number: opts.quote.quote_number,
            revision_number: num(opts.quote.revision_number) || 1,
            previous_quote_id: opts.quote.previous_quote_id ?? null,
            vendor: {
              vendor_id: opts.quote.vendor_id,
              vendor_ref: ext?.external_vendor_ref || opts.quote.vendor_id,
              vendor_source: ext ? "external" : "nanjilbuilds",
              name: v?.name || "Supplier",
              contact_person: v?.contact_person || null,
            },
            items: qLines.map((li) => ({
              requirement_line_item_id: li.requirement_line_item_id,
              rfq_line_item_id: itemIdentity.get(li.requirement_line_item_id)?.rfq_line_item_id ?? null,
              external_item_id: itemIdentity.get(li.requirement_line_item_id)?.external_item_id ?? null,
              material: li.material_name,
              brand: li.brand || null,
              requested_quantity: num(li.quantity),
              requested_unit: li.unit,
              quoted_unit_rate_paise: num(li.unit_price_paise),
              gst_percent: num(li.tax_rate_bps) / 100,
              tax_paise: num(li.tax_paise),
              line_amount_paise: num(li.tax_basis_paise),
              line_total_paise: num(li.total_paise),
            })),
            subtotal_paise: num(opts.quote.subtotal_paise),
            gst_amount_paise: num(opts.quote.tax_paise),
            delivery_charges_paise: num(opts.quote.delivery_paise),
            delivery_timeline: opts.quote.delivery_timeline || null,
            delivery_date: storedInbound?.delivery_date || storedInbound?.required_by || iso(opts.reqRow?.delivery_date) || null,
            delivery_address: opts.rfq.delivery_address || storedInbound?.delivery_location || null,
            payment_terms: opts.quote.payment_terms,
            total_amount_paise: num(opts.quote.total_paise),
            currency: "INR",
            status: "submitted",
            submission_outcome: opts.quote.submission_outcome || null,
            submitted_at: iso(opts.quote.created_at) || new Date().toISOString(),
          };
          // Only aggregate counts are shared here; other vendors' rates and details are never sent to external apps.
          body.comparison_summary = {
            quotes_count: comp.quotes_count,
          };
        } else if (opts.eventType === "rfq.completed" || opts.eventType === "rfq.comparison_ready") {
          const digest = opts.extraData?.digest;
          const cutoff = opts.extraData?.comparison_cutoff;
          // Keep the digest cursor/counts incremental. A final checkpoint,
          // however, sends a complete latest-quote comparison, even when its
          // own delta is empty. Never turn a missing cutoff into a live snapshot.
          if (digest && (!cutoff || !Number.isFinite(Date.parse(cutoff)))) {
            throw new Error("Scheduled comparison requires its checkpoint cutoff.");
          }
          const comp = await buildRfqComparisonData(opts.rfq, digest ? cutoff : undefined);
          const storedInbound = await readStoredInboundPayload(opts.rfq.requirement_id);
          body.builder_reference = opts.reqRow?.external_id || null;
          body.external_po_id = storedInbound?.external_po_id || storedInbound?.builder_reference || opts.reqRow?.external_id || null;
          body.external_project_id = storedInbound?.external_project_id || storedInbound?.project?.external_id || null;
          body.source_system = storedInbound?.source_system || opts.rfq.source || "connect_and_build";
          body.internal_requirement_id = opts.reqRow?.requirement_code || opts.rfq.requirement_id;
          body.nanjil_requirement_id = opts.reqRow?.requirement_code || opts.rfq.requirement_id;
          body.internal_rfq_id = opts.rfq.id;
          body.nanjil_rfq_id = opts.rfq.rfq_number;
          body.rfq_id = opts.rfq.id;
          body.revision = num(opts.rfq.revision) || 1;
          body.comparison_window_minutes = resolveComparisonWindowMinutes(intg, opts.rfq);
          if (digest?.stage === "final") {
            const latest = comp.comparison_matrix.filter(entry => entry.is_latest_revision && !entry.is_superseded);
            body.comparison_scope = "final_snapshot";
            body.comparison = {
              ...comp,
              quotes_count: latest.length,
              suppliers_quoted: latest.map(entry => entry.vendor_name),
              comparison_matrix: latest,
            };
          } else if (digest) {
            const matrix = new Map(comp.comparison_matrix.map(entry => [entry.quote_id, entry]));
            const changes = digest.quote_ids.map((id: string) => matrix.get(id)).filter(Boolean);
            body.comparison_scope = "delta";
            body.comparison = { rfq_id: comp.rfq_id, quotes_count: changes.length, comparison_matrix: changes };
          } else {
            body.comparison = comp;
          }
        } else if (
          (opts.eventType === "purchase_order.created" || opts.eventType === "purchase_order.status_updated") &&
          opts.po
        ) {
          const poRow = opts.po;
          const poRfq =
            opts.rfq ||
            (poRow.rfq_id ? await sqlOne<any>(`select * from rfqs where id = $1`, [poRow.rfq_id]) : null);
          const reqRow =
            opts.reqRow ||
            (poRfq?.requirement_id
              ? await sqlOne<any>(`select * from requirements where id = $1`, [poRfq.requirement_id])
              : null);
          const vendor = await sqlOne<any>(`select * from vendors where id = $1`, [poRow.vendor_id]);
          const ext = await sqlOne<any>(
            `select external_vendor_ref from external_vendor_references where org_id = $1 and shadow_vendor_id = $2`,
            [poRow.org_id, poRow.vendor_id]
          );
          const poItems = await sql<any>(
            `select * from purchase_order_items where purchase_order_id = $1 order by id asc`,
            [poRow.id]
          );
          body.builder_reference = reqRow?.external_id || null;
          body.nanjil_requirement_id = reqRow?.requirement_code || poRfq?.requirement_id || null;
          body.nanjil_rfq_id = poRfq?.rfq_number || null;
          body.rfq_id = poRow.rfq_id;
          body.quote_id = poRow.quote_id;
          body.po_id = poRow.id;
          body.po_number = poRow.po_number;
          body.status = poRow.status;
          body.vendor = {
            vendor_id: poRow.vendor_id,
            vendor_ref: ext?.external_vendor_ref || poRow.vendor_id,
            vendor_source: ext ? "external" : "nanjilbuilds",
            name: vendor?.name || "Supplier",
          };
          body.subtotal_paise = num(poRow.subtotal_paise);
          body.tax_paise = num(poRow.tax_paise);
          body.delivery_paise = num(poRow.delivery_paise);
          body.total_paise = num(poRow.total_paise);
          body.total_inr = money(poRow.total_paise);
          body.delivery_address = poRow.delivery_address || null;
          body.expected_delivery_date = iso(poRow.expected_delivery_date);
          body.pdf_url = poRow.pdf_url || `/api/v1/procurement/purchase-orders/${poRow.id}/pdf`;
          body.items = poItems.map((it) => ({
            material_name: it.material_name,
            quantity: num(it.quantity),
            unit: it.unit,
            unit_price_paise: num(it.unit_price_paise),
            tax_rate_bps: num(it.tax_rate_bps),
            total_paise: num(it.total_paise),
          }));
          if (opts.eventType === "purchase_order.status_updated") {
            body.previous_status = opts.extraData?.previous_status || null;
            body.new_status = opts.extraData?.new_status || poRow.status;
          }
        }

        if (opts.extraData) Object.assign(body, opts.extraData);

        const existingDelivery = await sqlOne<any>(
          `select * from webhook_deliveries where webhook_endpoint_id = $1 and event_id = $2 limit 1`,
          [ep.id, evtId]
        );
        if (existingDelivery) {
          deliveryIds.push(existingDelivery.id);
          continue;
        }

        const deliv = await sqlOne<any>(
          `insert into webhook_deliveries
            (id, webhook_endpoint_id, integration_id, org_id, event_id, event_type, entity_type, entity_id,
             payload_json, attempt_count, status, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9, 0, 'pending', now(), now())
           returning *`,
          [
            newId("whd"),
            ep.id,
            intg.id,
            opts.orgId,
            evtId,
            opts.eventType,
            opts.entityType,
            opts.entityId,
            JSON.stringify(body),
          ]
        );
        if (deliv) {
          if (opts.deferDelivery) {
            try {
              opts.deferDelivery(async () => {
                try { await deliverPendingWebhook(deliv.id); }
                catch { /* Durable pending/sending row is recoverable by retry cron. */ }
              });
            } catch {
              // A non-request context may not support deferral. Never drop the delivery.
              await deliverPendingWebhook(deliv.id);
            }
          } else {
            await attemptDelivery(deliv, ep);
          }
          deliveryIds.push(deliv.id);
        }
    }
  return deliveryIds;
}

export async function emitIntegrationEventBestEffort(opts: Parameters<typeof emitIntegrationEvent>[0]): Promise<string[]> {
  try {
    return await emitIntegrationEvent(opts);
  } catch {
    // Non-blocking best-effort delivery: domain mutations never roll back on downstream failures
    return [];
  }
}

/* --------------------- Delayed Comparison Window --------------------- */

export function resolveComparisonWindowMinutes(intg: any, rfq?: any): number {
  const rawOverride = rfq?.comparison_window_minutes;
  if (rawOverride !== undefined && rawOverride !== null && String(rawOverride).trim() !== "") {
    const override = Math.trunc(num(rawOverride));
    if (Number.isFinite(override) && override >= 0) {
      return Math.min(override, MAX_COMPARISON_WINDOW_MINUTES);
    }
  }
  const rawDefault = intg?.comparison_window_minutes;
  const base =
    rawDefault === undefined || rawDefault === null || String(rawDefault).trim() === ""
      ? DEFAULT_COMPARISON_WINDOW_MINUTES
      : Math.trunc(num(rawDefault));
  return Math.min(Math.max(base, 0), MAX_COMPARISON_WINDOW_MINUTES);
}

/**
 * Schedule (or, on early close, advance) the delayed comparison-ready webhook.
 * The window is 60 minutes by default, may be overridden per RFQ, and 0 means
 * "send immediately" (the caller then emits rfq.comparison_ready directly).
 */
export async function scheduleComparisonWindowIfConfigured(
  orgId: string,
  rfq: any,
  options: { startNow?: boolean } = {}
): Promise<any[]> {
  const scheduled: any[] = [];
  if (!dbConfigured() || !rfq) return scheduled;
  try {
    const integrations = await sql<any>(
      `select * from integrations where org_id = $1 and is_enabled = true`,
      [orgId]
    );
    for (const intg of integrations) {
      const existing = await sqlOne<any>(
        `select * from webhook_scheduled_jobs
         where integration_id = $1 and rfq_id = $2 and event_type = 'rfq.comparison_ready'
           and status in ('pending', 'dispatched')
         limit 1`,
        [intg.id, rfq.id]
      );
      if (existing) {
        if (existing.status === "pending" && options.startNow) {
          const advanced = await sqlOne<any>(
            `update webhook_scheduled_jobs
             set scheduled_for = now(), updated_at = now()
             where id = $1 and status = 'pending' returning *`,
            [existing.id]
          );
          scheduled.push({
            job_id: advanced?.id || existing.id,
            scheduled_for: iso(advanced?.scheduled_for) || iso(existing.scheduled_for),
            status: advanced?.status || existing.status,
          });
          continue;
        }
        scheduled.push({
          job_id: existing.id,
          scheduled_for: iso(existing.scheduled_for),
          status: existing.status,
        });
        continue;
      }
      const win = resolveComparisonWindowMinutes(intg, rfq);
      if (win <= 0) continue;
      const job = await sqlOne<any>(
        `insert into webhook_scheduled_jobs
          (id, org_id, integration_id, rfq_id, event_type, scheduled_for, status, created_at, updated_at)
         values ($1, $2, $3, $4, 'rfq.comparison_ready',
                 coalesce($6::timestamptz, now() + ($5 || ' minutes')::interval), 'pending', now(), now())
         returning *`,
        [newId("whj"), orgId, intg.id, rfq.id, String(win), collectionFields(rfq).collection_deadline]
      );
      if (job) {
        scheduled.push({
          job_id: job.id,
          scheduled_for: iso(job.scheduled_for),
          status: job.status,
        });
      }
    }
  } catch {
    // Optional scheduling support: if the 0015 migration is not present yet we
    // fall back to immediate comparison delivery at the call site.
  }
  return scheduled;
}

export async function dispatchDueComparisonJobs(
  user: SessionUser | null,
  options: { force?: boolean; orgId?: string | null; limit?: number } = {}
) {
  const force = Boolean(options.force);
  const orgId = options.orgId !== undefined ? options.orgId : user && user.role !== "admin" ? user.org_id : null;
  const params: any[] = [];
  let where = `status = 'pending'`;
  if (orgId) {
    params.push(orgId);
    where += ` and org_id = $${params.length}`;
  }
  if (!force) {
    where += ` and scheduled_for <= now()`;
  }
  const limit = Math.min(Math.max(1, Math.trunc(num(options.limit) || 100)), 500);
  params.push(limit);
  const jobs = await sql<any>(
    `select * from webhook_scheduled_jobs where ${where} order by scheduled_for asc limit $${params.length}`,
    params
  );
  const dispatched: any[] = [];
  for (const job of jobs) {
    let digest: any = null;
    let comparisonCutoff: string | null = null;
    if (String(job.id || "").startsWith("whj_digest_")) {
      const cp = await sqlOne<any>(
        `select status, generation, extract(epoch from scheduled_for) * 1000 as cutoff_ms from rfq_digest_checkpoints where job_id = $1 limit 1`,
        [job.id]
      );
      const rfqGenRow = await sqlOne<any>(
        `select collection_generation from rfqs where id = $1 limit 1`,
        [job.rfq_id]
      );
      const cpStatus = String(cp?.status || "").toLowerCase();
      const rfqGen = Math.max(1, Math.trunc(num(rfqGenRow?.collection_generation) || 1));
      const staleDigest =
        !cp ||
        ["delivered", "superseded", "cancelled"].includes(cpStatus) ||
        Math.max(1, Math.trunc(num(cp.generation) || 1)) !== rfqGen;
      if (staleDigest) {
        await sqlOne<any>(
          `update webhook_scheduled_jobs
             set status = 'cancelled', updated_at = now()
           where id = $1 and status = 'pending' returning *`,
          [job.id]
        ).catch(() => null);
        continue;
      }
      // The job's scheduled_for can be moved for backoff; the checkpoint's
      // scheduled_for is the authoritative end of this generation's window.
      const checkpointTime = cp.cutoff_ms == null ? Number.NaN : Number(cp.cutoff_ms);
      if (!Number.isFinite(checkpointTime) || checkpointTime > Date.now()) continue;
      comparisonCutoff = new Date(checkpointTime).toISOString();
      const window = await sqlOne<any>("select cb_digest_window($1) as digest", [job.id]);
      if (!window?.digest) {
        // A previous checkpoint still awaits confirmation. Release claim for later retry.
        await sql(`update webhook_scheduled_jobs
          set status = 'pending', dispatched_at = null, updated_at = now(),
              scheduled_for = greatest(coalesce(scheduled_for, now()), now() + interval '1 minute')
          where id = $1 and status = 'dispatched' and delivery_ids_json is null`, [job.id]).catch(() => null);
        continue;
      }
      digest = window.digest;
    }
    // Claim-first: only the worker that flips pending -> dispatched emits the event.
    const claimed = await sqlOne<any>(
      `update webhook_scheduled_jobs
       set status = 'dispatched', dispatched_at = now(), updated_at = now()
       where id = $1 and status = 'pending' returning *`,
      [job.id]
    );
    if (!claimed) continue;

    const rfq = await sqlOne<any>(`select * from rfqs where id = $1`, [job.rfq_id]);
    const reqRow = rfq?.requirement_id
      ? await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id])
      : null;
    let deliveryIds: string[] = [];
    if (rfq) {
      deliveryIds = await emitIntegrationEventBestEffort({
        orgId: job.org_id,
        eventType: job.event_type,
        entityType: "rfq",
        entityId: rfq.id,
        eventId: `evt_job_${job.id}`,
        rfq,
        reqRow,
        extraData: {
          ...(digest ? { digest, comparison_cutoff: comparisonCutoff } : {}),
          scheduled_job_id: job.id,
          scheduled_for: iso(job.scheduled_for),
        },
      });
    }
    if (digest && !deliveryIds.length) {
      await sql(`update webhook_scheduled_jobs
        set status = case when attempts >= 4 then 'failed' else 'pending' end,
            attempts = attempts + 1, last_error = 'No subscribed delivery recorded',
            scheduled_for = now() + interval '5 minutes', updated_at = now()
        where id = $1 and status = 'dispatched' and delivery_ids_json is null`, [job.id]);
      continue;
    }
    const updated = await sqlOne<any>(
      `update webhook_scheduled_jobs
       set delivery_ids_json = $1, updated_at = now()
       where id = $2 returning *`,
      [JSON.stringify(deliveryIds), job.id]
    );
    dispatched.push({
      job_id: job.id,
      rfq_id: job.rfq_id,
      delivery_ids: deliveryIds,
      dispatched_at: iso(updated?.dispatched_at || claimed.dispatched_at) || new Date().toISOString(),
    });
  }
  return dispatched;
}

/**
 * Re-attempt webhook deliveries whose retry backoff has elapsed. Safe to call
 * from a Vercel Cron job: delivery rows are only advanced by the transport
 * attempt itself and each event carries a stable event id for receiver dedupe.
 */
export async function retryDueWebhookDeliveries(limit = 50) {
  const max = Math.min(Math.max(1, Math.trunc(num(limit) || 50)), 200);
  const due = await sql<any>(
    `select * from webhook_deliveries
     where (status = 'retrying' and next_retry_at is not null and next_retry_at <= now())
        or (status in ('pending','sending') and updated_at < now() - interval '10 minutes')
     order by next_retry_at asc limit $1`,
    [max]
  );
  const results: any[] = [];
  for (const delivery of due) {
    const ep = await sqlOne<any>(`select * from webhook_endpoints where id = $1`, [delivery.webhook_endpoint_id]);
    if (!ep || !ep.is_enabled) {
      await sql(
        `update webhook_deliveries
         set status = 'failed_permanent', last_error = 'Webhook endpoint disabled or removed', updated_at = now()
         where id = $1`,
        [delivery.id]
      );
      results.push({ id: delivery.id, status: "failed_permanent" });
      continue;
    }
    const claimed = await claimRetry(delivery);
    if (!claimed) continue;
    const updated = await attemptDelivery(claimed, ep);
    results.push({
      id: updated.id,
      status: updated.status,
      attempt_count: num(updated.attempt_count),
      next_retry_at: iso(updated.next_retry_at),
    });
  }
  return results;
}

export async function handleCronDispatch(req: NextRequest) {
  const expected = String(process.env.CRON_SECRET || "").trim();
  if (!expected) {
    return errResp(503, "CRON_SECRET is not configured on the server; scheduled integration dispatch is disabled.");
  }
  const authHeader = req.headers.get("authorization") || "";
  const provided = authHeader.toLowerCase().startsWith("bearer ")
    ? authHeader.slice(7).trim()
    : String(req.headers.get("x-cron-secret") || "").trim();
  const a = Buffer.from(provided, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return errResp(401, "Invalid cron credentials.");
  }

  // Re-drive interrupted claims with the same event identity. Existing outbox rows
  // are reconciled or retried, never inserted as independent events.
  await sql(`update webhook_scheduled_jobs set status = 'pending', updated_at = now()
    where status = 'dispatched' and delivery_ids_json is null
      and dispatched_at < now() - interval '10 minutes' and left(id,11) = 'whj_digest_'`);
  const jobs = await dispatchDueComparisonJobs(null, { force: false, orgId: null, limit: 200 });
  const retries = await retryDueWebhookDeliveries(100);
  // Durable, bounded, idempotent recovery for digest outbox rows that were confirmed
  // delivered but whose checkpoint advance was interrupted by a crash. This never sends
  // HTTP and never fails the cron response; delivered rows are reconciled at most once.
  let digestRecovery: Record<string, any> | null = null;
  try {
    digestRecovery = await recoverDeliveredDigestCheckpoints({ batchSize: 100 });
  } catch {
    digestRecovery = { error: "digest_recovery_failed" };
  }
  return j({
    status: "success",
    dispatched_count: jobs.length,
    retried_deliveries: retries.length,
    digest_recovery: digestRecovery,
    jobs,
    retries,
    ran_at: new Date().toISOString(),
  });
}

/* --------------------- Builder Portal Config Endpoints --------------------- */

export async function getIntegrationConfig(user: SessionUser) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required for integration settings.");
  const intg = await getOrCreateOrgIntegration(org);

  const [creds, endpoints, deliveries, recentReqs] = await Promise.all([
    sql<any>(`select * from integration_credentials where org_id = $1 order by created_at desc`, [org.id]),
    sql<any>(`select * from webhook_endpoints where integration_id = $1 order by created_at desc`, [intg.id]),
    sql<any>(`select * from webhook_deliveries where org_id = $1 order by created_at desc limit 50`, [org.id]),
    sql<any>(
      `select * from requirements where org_id = $1 and (integration_id is not null or external_id is not null)
       order by created_at desc limit 20`,
      [org.id]
    ),
  ]);

  const rfqRows: any[] = [];
  for (const r of recentReqs) {
    const rfqs = await sql<any>(`select * from rfqs where requirement_id = $1 order by revision desc`, [r.id]);
    for (const q of rfqs) {
      const cnt = await sqlOne<any>(`select count(*)::int as c from quotes where rfq_id = $1`, [q.id]);
      rfqRows.push({
        requirement_id: r.id,
        requirement_code: r.requirement_code,
        builder_reference: r.external_id,
        source: r.source,
        title: r.title,
        received_at: iso(r.created_at),
        rfq_id: q.id,
        rfq_number: q.rfq_number,
        revision: num(q.revision) || 1,
        status: q.status,
        quotes_count: num(cnt?.c),
        created_at: iso(q.created_at),
      });
    }
  }

  const activeKeyCount = creds.filter((c: any) => Boolean(c.is_active) && !c.revoked_at).length;
  const lastApiUse = creds.reduce((latest: string | null, c: any) => {
    const v = iso(c.last_used_at);
    return v && (!latest || String(v) > String(latest)) ? v : latest;
  }, null);
  const completedDeliveries = deliveries.filter((d: any) => d.delivered_at || String(d.status).toLowerCase() === "delivered");
  const lastWebhookSuccess = completedDeliveries.reduce((latest: string | null, d: any) => {
    const v = iso(d.delivered_at) || iso(d.updated_at) || iso(d.created_at);
    return v && (!latest || String(v) > String(latest)) ? v : latest;
  }, null);
  const latestErrorDelivery = deliveries.find((d: any) => d.last_error);
  const activeEndpoint = endpoints.find((ep: any) => Boolean(ep.is_enabled)) || null;
  const isConnected = Boolean(intg.is_enabled) && activeKeyCount > 0 && Boolean(activeEndpoint);

  return j({
    organization: { id: org.id, name: org.name, org_type: org.org_type },
    connection_status: {
      status: isConnected ? "connected" : "disconnected",
      integration_active: Boolean(intg.is_enabled),
      api_key_status: activeKeyCount > 0 ? "active" : "not_configured",
      active_api_keys: activeKeyCount,
      callback_url: endpoints.length > 0 ? endpoints[0].url : null,
      webhook_active: Boolean(activeEndpoint),
      last_successful_api_request: lastApiUse,
      last_successful_webhook_delivery: lastWebhookSuccess,
      last_error: latestErrorDelivery ? String(latestErrorDelivery.last_error) : null,
      last_error_at: latestErrorDelivery ? iso(latestErrorDelivery.updated_at) || iso(latestErrorDelivery.created_at) : null,
    },
    api: {
      ...getApiBaseUrlDisplay(),
      inbound_endpoints: [
        { method: "GET", path: "/integrations/auth-check", description: "Validate an API key without returning procurement records." },
        { method: "POST", path: "/integrations/requirements", description: "Create a purchase requirement and RFQ." },
        { method: "GET", path: "/integrations/requirements/{ref}", description: "Fetch a requirement by Connect and Build reference or builder reference." },
        { method: "GET", path: "/integrations/rfqs/{ref}", description: "Fetch an RFQ with signed vendor quote links." },
        { method: "POST", path: "/integrations/rfqs/{ref}/revise", description: "Create the next RFQ revision." },
        { method: "GET", path: "/integrations/rfqs/{ref}/quotes", description: "Fetch quotations and the comparison matrix." },
        { method: "POST", path: "/integrations/rfqs/{ref}/selection", description: "Select a quotation and create the Purchase Order." },
      ],
    },
    integration: {
      id: intg.id,
      provider: intg.provider,
      display_name: intg.display_name,
      is_enabled: Boolean(intg.is_enabled),
      comparison_window_minutes: resolveComparisonWindowMinutes(intg),
      default_comparison_window_minutes: DEFAULT_COMPARISON_WINDOW_MINUTES,
      created_at: iso(intg.created_at),
    },
    api_keys: creds.map((c) => {
      const isActive = Boolean(c.is_active) && !c.revoked_at;
      return {
        id: c.id,
        key_prefix: c.key_prefix || c.client_id,
        label: c.key_label || null,
        api_key: null,
        is_active: isActive,
        created_at: iso(c.created_at),
        last_used_at: iso(c.last_used_at),
        revoked_at: iso(c.revoked_at),
      };
    }),
    webhooks: endpoints.map((ep) => {
      let events: string[] = [];
      try {
        events = JSON.parse(ep.subscribed_events || "[]");
      } catch {
        events = [];
      }
      return {
        id: ep.id,
        url: ep.url,
        secret_prefix: ep.secret_prefix,
        subscribed_events: events,
        is_enabled: Boolean(ep.is_enabled),
        updated_at: iso(ep.updated_at),
      };
    }),
    recent_deliveries: deliveries.map((d) => ({
      id: d.id,
      event_id: d.event_id,
      event_type: d.event_type,
      entity_type: d.entity_type,
      entity_id: d.entity_id,
      status: d.status,
      attempt_count: num(d.attempt_count),
      last_http_status: d.last_http_status === null ? null : num(d.last_http_status),
      last_error: d.last_error,
      next_retry_at: iso(d.next_retry_at),
      delivered_at: iso(d.delivered_at),
      created_at: iso(d.created_at),
      updated_at: iso(d.updated_at),
    })),
    recent_integration_rfqs: rfqRows,
    documentation: {
      base_path: "/api/v1/integrations",
      auth_header: "Authorization: Bearer <API_KEY>",
      webhook_signature_header: "X-ConnectAndBuilds-Signature: sha256=<hmac_sha256(secret, '{timestamp}.{raw_body}')>",
      events: ALL_WEBHOOK_EVENTS,
    },
  });
}

/** Read-only activity for one integrated RFQ, restricted to the signed-in organisation. */
export async function getIntegrationActivity(user: SessionUser, rfqId: string) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder organization required.");
  const rfq = await sqlOne<any>(`select * from rfqs where id = $1 and org_id = $2`, [rfqId, org.id]);
  if (!rfq) return errResp(404, "Integration RFQ not found.");
  const requirement = await sqlOne<any>(`select * from requirements where id = $1 and org_id = $2 and (integration_id is not null or external_id is not null)`, [rfq.requirement_id, org.id]);
  if (!requirement) return errResp(404, "Integration RFQ not found.");
  const [items, quotes, deliveries] = await Promise.all([
    inboundLines(rfq.id),
    sql<any>(`select q.id, q.quote_number, q.revision_number, q.previous_quote_id, q.status, q.total_paise,
         q.created_at, v.name as vendor_name from quotes q left join vendors v on v.id = q.vendor_id
         where q.rfq_id = $1 order by q.created_at desc limit 100`, [rfq.id]),
    sql<any>(`select id,event_id,event_type,entity_type,entity_id,status,attempt_count,last_http_status,last_error,
        created_at,delivered_at,updated_at,payload_json from webhook_deliveries
        where org_id = $1 and (
          (entity_type = 'rfq' and entity_id = $2) or
          (entity_type = 'quote' and entity_id in (select id from quotes where rfq_id = $2)) or
          (entity_type = 'purchase_order' and entity_id in (select id from purchase_orders where rfq_id = $2 and org_id = $1))
        ) order by created_at desc limit 100`, [org.id, rfq.id]),
  ]);
  const events = deliveries.map(d => {
    let includedShareLink = false;
    try {
      const payload = typeof d.payload_json === "string" ? JSON.parse(d.payload_json) : d.payload_json;
      includedShareLink = typeof payload?.rfq_share_url === "string" && Boolean(payload.rfq_share_url);
    } catch {}
    return {id:d.id,event_id:d.event_id,event_type:d.event_type,entity_type:d.entity_type,entity_id:d.entity_id,
      status:d.status,attempt_count:num(d.attempt_count),http_status:d.last_http_status ?? null,error:d.last_error ?? null,
      created_at:iso(d.created_at),delivered_at:iso(d.delivered_at),updated_at:iso(d.updated_at),included_share_link:includedShareLink};
  });
  return j({
    requirement_id: requirement.id, requirement_code:requirement.requirement_code, builder_reference:requirement.external_id,
    title:requirement.title, received_at:iso(requirement.created_at), delivery_location:requirement.delivery_address,
    rfq_id:rfq.id, rfq_number:rfq.rfq_number, revision:num(rfq.revision)||1,status:rfq.status,
    rfq_share_url:await integrationShareLink(rfq,requirement), items,
    quotes:quotes.map(q=>({id:q.id,quote_number:q.quote_number,revision_number:num(q.revision_number)||1,
      previous_quote_id:q.previous_quote_id ?? null,status:q.status,total_paise:num(q.total_paise),
      vendor_name:q.vendor_name || "Supplier",created_at:iso(q.created_at)})),
    deliveries:events
  });
}

export async function updateIntegrationConfig(user: SessionUser, body: any) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const intg = await getOrCreateOrgIntegration(org);

  const updates: string[] = [];
  const params: any[] = [];
  if (body.display_name !== undefined && String(body.display_name).trim()) {
    params.push(String(body.display_name).trim());
    updates.push(`display_name = $${params.length}`);
  }
  if (body.provider !== undefined && String(body.provider).trim()) {
    params.push(String(body.provider).trim().toLowerCase().slice(0, 50));
    updates.push(`provider = $${params.length}`);
  }
  if (body.is_enabled !== undefined) {
    params.push(Boolean(body.is_enabled));
    updates.push(`is_enabled = $${params.length}`);
  }
  if (body.comparison_window_minutes !== undefined) {
    const minutes = Math.trunc(num(body.comparison_window_minutes));
    if (minutes < 0 || minutes > MAX_COMPARISON_WINDOW_MINUTES) {
      return errResp(422, `comparison_window_minutes must be between 0 and ${MAX_COMPARISON_WINDOW_MINUTES}.`);
    }
    params.push(minutes);
    updates.push(`comparison_window_minutes = $${params.length}`);
  }
  if (updates.length > 0) {
    updates.push(`updated_at = now()`);
    params.push(intg.id);
    const updated = await sqlOne<any>(
      `update integrations set ${updates.join(", ")} where id = $${params.length} returning *`,
      params
    );
    await auditIntegration("INTEGRATION_CONFIG_UPDATED", "integration", intg.id, {
      orgId: org.id,
      userId: user.id,
      details: body,
    });
    return j({
      id: updated.id,
      provider: updated.provider,
      display_name: updated.display_name,
      is_enabled: Boolean(updated.is_enabled),
      comparison_window_minutes: num(updated.comparison_window_minutes),
    });
  }
  return j({
    id: intg.id,
    provider: intg.provider,
    display_name: intg.display_name,
    is_enabled: Boolean(intg.is_enabled),
    comparison_window_minutes: num(intg.comparison_window_minutes),
  });
}

async function issueIntegrationApiKey(org: any, intg: any, userId: string, label: string, replaceId?: string) {
  const keyMode = (process.env.INTEGRATION_KEY_MODE || process.env.NANJIL_INTEGRATION_KEY_MODE || '').trim().toLowerCase();
  const isLiveKeyMode = keyMode === 'live' || process.env.VERCEL_ENV === 'production';
  const keyPrefixEnv = isLiveKeyMode ? 'nb_live_' : 'nb_test_';
  const rawKey = keyPrefixEnv + crypto.randomBytes(24).toString('base64url');
  const keyPrefix = rawKey.slice(0, 16);
  const keyHash = hashApiKey(rawKey);
  const keyLabel = label ? String(label).trim().slice(0, 100) || null : null;

  const params = [newId("icr"), org.id, intg.id, intg.provider, `key_${crypto.randomBytes(8).toString("hex")}`,
    keyPrefix, keyHash, null, keyLabel, userId];
  const rotation = replaceId ? `with revoked as (
    update integration_credentials set is_active=false, revoked_at=now(), api_key_encrypted=null, updated_at=now()
    where id=$11 and org_id=$2 and integration_id=$3 and is_active and revoked_at is null returning id
  )` : "";
  if (replaceId) params.push(replaceId);
  const cred = await sqlOne<any>(
    `${rotation} insert into integration_credentials
      (id, org_id, integration_id, integration_name, client_id, secret_key, key_prefix, api_key_hash, api_key_encrypted, key_label, created_by, is_active, created_at, updated_at)
     select $1, $2, $3, $4, $5, '[bearer_hashed_only]', $6, $7, $8, $9, $10, true, now(), now()
     ${replaceId ? "from revoked" : ""} returning *`, params, {readOnly:false}
  );
  if (!cred) return null;

  await auditIntegration("INTEGRATION_KEY_CREATED", "integration_credential", cred.id, {
    orgId: org.id,
    userId,
    details: { key_prefix: keyPrefix, label: label || "" },
  });

  return { cred, rawKey, keyPrefix };
}

export async function createIntegrationApiKey(user: SessionUser, body: any) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const intg = await getOrCreateOrgIntegration(org);

  const label = typeof body?.label === "string" ? body.label.trim() : "";
  if (!label) return errResp(422, "API key name is required.");
  if (label.length > 100) return errResp(422, "API key name must be 100 characters or fewer.");

  const { cred, rawKey, keyPrefix } = await issueIntegrationApiKey(org, intg, user.id, label);

  return j({
    id: cred.id,
    key_prefix: keyPrefix,
    label,
    api_key: rawKey,
    created_at: iso(cred.created_at),
    warning: "Copy this key now. It is shown only once and cannot be retrieved again.",
  });
}

export async function regenerateIntegrationApiKey(user: SessionUser, keyId: string) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const intg = await getOrCreateOrgIntegration(org);

  const existing = await sqlOne<any>(
    `select * from integration_credentials where id = $1 and org_id = $2`,
    [keyId, org.id]
  );
  if (!existing) return errResp(404, "API key not found");

  const label = existing.key_label || "Rotated key";
  const replacement = await issueIntegrationApiKey(org, intg, user.id, label, keyId);
  if (!replacement) return errResp(409, "Cannot regenerate a revoked key.");
  const { cred, rawKey, keyPrefix } = replacement;

  await auditIntegration("INTEGRATION_KEY_REGENERATED", "integration_credential", cred.id, {
    orgId: org.id,
    userId: user.id,
    details: {
      previous_key_id: keyId,
      previous_key_prefix: existing.key_prefix || existing.client_id,
      previous_key_revoked: true,
    },
  });

  return j({
    id: cred.id,
    key_prefix: keyPrefix,
    api_key: rawKey,
    created_at: iso(cred.created_at),
    replaced_key_id: keyId,
    replaced_key_revoked: true,
    label,
    warning: "Copy this key now and store it securely. It is shown only once; the previous key has been revoked.",
  });
}

export async function revokeIntegrationApiKey(user: SessionUser, keyId: string) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const updated = await sqlOne<any>(
    `update integration_credentials
     set is_active = false, revoked_at = now(), api_key_encrypted = null, updated_at = now()
     where id = $1 and org_id = $2
     returning *`,
    [keyId, org.id]
  );
  if (!updated) return errResp(404, "API key not found");
  await auditIntegration("INTEGRATION_KEY_REVOKED", "integration_credential", keyId, {
    orgId: org.id,
    userId: user.id,
    details: { key_prefix: updated.key_prefix || updated.client_id },
  });
  return j({ status: "revoked", id: updated.id });
}

export async function configureIntegrationWebhook(user: SessionUser, body: any) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const intg = await getOrCreateOrgIntegration(org);

  const cleanUrl = String(body?.url || "").trim();
  if (!isValidWebhookUrl(cleanUrl)) {
    return errResp(422, "Webhook URL must be a public HTTPS endpoint.");
  }
  try {
    await validateOutboundWebhookUrl(cleanUrl);
  } catch {
    return errResp(422, "Webhook URL must be a public HTTPS endpoint.");
  }

  const suppliedSecret = body?.signing_secret;
  const customSecret = suppliedSecret === null || suppliedSecret === undefined ? null : suppliedSecret;
  if (customSecret !== null) {
    if (typeof customSecret !== "string" || !customSecret.trim() ||
        Buffer.byteLength(customSecret, "utf8") < 16 || Buffer.byteLength(customSecret, "utf8") > 512 ||
        Array.from(customSecret).some((ch: string) => {
          const code = ch.codePointAt(0) || 0;
          return code < 32 || code === 127 || (code >= 0xD800 && code <= 0xDFFF);
        })) {
      return errResp(422, "Custom signing secret must be 16–512 UTF-8 bytes with no control characters.");
    }
    if (body?.rotate_secret) {
      return errResp(422, "Choose either a custom signing secret or automatic rotation, not both.");
    }
  }

  const rawEvents = Array.isArray(body?.subscribed_events) ? body.subscribed_events : [];
  let events = rawEvents.filter((e: any) => ALLOWED_WEBHOOK_EVENTS.has(String(e)));
  if (events.length === 0) events = ALL_WEBHOOK_EVENTS;
  const isEnabled = body?.is_enabled !== false;

  const existing = await sqlOne<any>(`select * from webhook_endpoints where integration_id = $1 limit 1`, [intg.id]);
  let plaintextSecret: string | null = null;
  let ep: any;

  if (!existing) {
    plaintextSecret = customSecret ?? `whsec_${crypto.randomBytes(24).toString("hex")}`;
    ep = await sqlOne<any>(
      `insert into webhook_endpoints
        (id, integration_id, org_id, url, signing_secret_encrypted, secret_prefix, subscribed_events, is_enabled, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, now(), now())
       returning *`,
      [
        newId("whe"),
        intg.id,
        org.id,
        cleanUrl,
        encryptWebhookSecret(plaintextSecret),
        customSecret !== null ? "custom" : plaintextSecret.slice(0, 14),
        JSON.stringify(events),
        isEnabled,
      ]
    );
  } else {
    if (customSecret !== null || body?.rotate_secret) {
      plaintextSecret = customSecret ?? `whsec_${crypto.randomBytes(24).toString("hex")}`;
      ep = await sqlOne<any>(
        `update webhook_endpoints
         set url = $1, subscribed_events = $2, is_enabled = $3,
             signing_secret_encrypted = $4, secret_prefix = $5, updated_at = now()
         where id = $6 returning *`,
        [cleanUrl, JSON.stringify(events), isEnabled, encryptWebhookSecret(plaintextSecret), customSecret !== null ? "custom" : plaintextSecret.slice(0, 14), existing.id]
      );
    } else {
      ep = await sqlOne<any>(
        `update webhook_endpoints
         set url = $1, subscribed_events = $2, is_enabled = $3, updated_at = now()
         where id = $4 returning *`,
        [cleanUrl, JSON.stringify(events), isEnabled, existing.id]
      );
    }
  }

  await auditIntegration("WEBHOOK_ENDPOINT_UPDATED", "webhook_endpoint", ep.id, {
    orgId: org.id,
    userId: user.id,
    details: { url: cleanUrl, events, is_enabled: isEnabled, rotated: Boolean(plaintextSecret) },
  });

  const resp: any = {
    id: ep.id,
    url: ep.url,
    secret_prefix: ep.secret_prefix,
    subscribed_events: events,
    is_enabled: Boolean(ep.is_enabled),
  };
  // The caller already knows a supplied secret; never echo it or expose any of its characters.
  if (plaintextSecret && customSecret === null) resp.signing_secret = plaintextSecret;
  if (customSecret !== null) resp.custom_secret_saved = true;
  return j(resp);
}

export async function testIntegrationWebhook(user: SessionUser) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const intg = await getOrCreateOrgIntegration(org);
  const ep = await sqlOne<any>(`select * from webhook_endpoints where integration_id = $1 and is_enabled = true limit 1`, [intg.id]);
  if (!ep) return errResp(400, "No enabled webhook endpoint configured for this organisation.");

  const ids = await emitIntegrationEventBestEffort({
    orgId: org.id,
    eventType: "webhook.test",
    entityType: "integration",
    entityId: intg.id,
    extraData: { message: "Connect and Build test webhook delivery" },
  });
  const deliv = ids.length > 0 ? await sqlOne<any>(`select * from webhook_deliveries where id = $1`, [ids[0]]) : null;
  return j({
    status: deliv?.status || "skipped",
    delivery_id: deliv?.id || null,
    http_status: deliv?.last_http_status === null || deliv?.last_http_status === undefined ? null : num(deliv.last_http_status),
    error: deliv?.last_error || null,
  });
}

async function claimRetry(delivery: any) {
  return sqlOne<any>(`update webhook_deliveries set status = 'sending', updated_at = now()
     where id = $1 and attempt_count = $2 and
       (status in ('failed','retrying','failed_permanent') or
        (status in ('pending','sending') and updated_at < now() - interval '10 minutes'))
       and (left(event_id,19) <> 'evt_job_whj_digest_' or exists (
          select 1 from rfq_digest_checkpoints c join rfqs r on r.id = c.rfq_id
          where c.job_id = substring(split_part(webhook_deliveries.event_id, ':', 1) from 9)
            and c.generation = r.collection_generation and c.status not in ('delivered','cancelled','superseded')
       ))
     returning *`, [delivery.id, delivery.attempt_count], { readOnly: false });
}

export async function retryIntegrationWebhookDelivery(user: SessionUser, deliveryId: string) {
  const org = await ensureBuilderOrg(user);
  if (!org) return errResp(403, "Builder or administrator organization required.");
  const deliv = await sqlOne<any>(`select * from webhook_deliveries where id = $1 and org_id = $2`, [deliveryId, org.id]);
  if (!deliv) return errResp(404, "Webhook delivery record not found");
  const ep = await sqlOne<any>(`select * from webhook_endpoints where id = $1`, [deliv.webhook_endpoint_id]);
  if (!ep) return errResp(404, "Webhook endpoint no longer exists");
  if (!ep.is_enabled) return errResp(409, "Webhook endpoint disabled");
  const claimed = await claimRetry(deliv);
  if (!claimed) return errResp(409, "Delivery is complete, superseded or already in progress.");
  const updated = await attemptDelivery(claimed, ep);
  await auditIntegration("WEBHOOK_DELIVERY_RETRIED", "webhook_delivery", updated.id, {
    orgId: org.id,
    userId: user.id,
    details: { status: updated.status, attempt_count: num(updated.attempt_count) },
  });
  return j({
    id: updated.id,
    status: updated.status,
    attempt_count: num(updated.attempt_count),
    last_http_status: updated.last_http_status === null ? null : num(updated.last_http_status),
    last_error: updated.last_error || null,
  });
}

/* ------------------ Machine-to-Machine Builder API ------------------ */

async function authenticateIntegrationRequest(req: NextRequest): Promise<{ cred: any; intg: any; orgId: string } | NextResponse> {
  const authHeader = req.headers.get("authorization") || "";
  if (!authHeader.toLowerCase().startsWith("bearer ")) {
    return errResp(401, "Missing or invalid Authorization: Bearer <API_KEY> header.");
  }
  const rawKey = authHeader.slice(7).trim();
  if (!rawKey || rawKey.length < 16) {
    return errResp(401, "Invalid API key format.");
  }

  const keyHash = hashApiKey(rawKey);
  const cred = await sqlOne<any>(`select * from integration_credentials where api_key_hash = $1`, [keyHash]);
  if (!cred || !cred.is_active || cred.revoked_at) {
    return errResp(401, "API key is invalid or revoked.");
  }

  const intg = cred.integration_id
    ? await sqlOne<any>(`select * from integrations where id = $1`, [cred.integration_id])
    : await sqlOne<any>(`select * from integrations where org_id = $1`, [cred.org_id]);

  if (!intg || !intg.is_enabled || String(intg.org_id || "") !== String(cred.org_id || "")) {
    return errResp(403, "Integration is disabled for this organisation.");
  }
  const org = await sqlOne<any>(`select * from organizations where id = $1`, [cred.org_id]);
  if (!org || org.is_active === false || org.org_type === "vendor") {
    return errResp(403, "Organisation is inactive.");
  }

  const now = Date.now();
  const bucket = (rateBuckets.get(cred.id) || []).filter((ts) => now - ts <= RATE_WINDOW_MS);
  if (bucket.length >= RATE_MAX_REQUESTS) {
    rateBuckets.set(cred.id, bucket);
    return errResp(429, "Rate limit exceeded.");
  }
  bucket.push(now);
  rateBuckets.set(cred.id, bucket);

  await sql(`update integration_credentials set last_used_at = now() where id = $1`, [cred.id]).catch(() => undefined);
  return { cred, intg, orgId: cred.org_id };
}

// Machine-to-machine auth probe: no procurement records or secret material returned.
export async function handleIntegrationAuthCheck(req: NextRequest) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  return NextResponse.json({status:"authenticated",organization_id:auth.orgId,key_name:auth.cred.key_label || null},
    {headers:{"Cache-Control":"no-store"}});
}

async function resolveProjectForOrgReadOnly(
  orgId: string,
  projectInput: any,
  projectCode: string | undefined,
  deliveryLocation: string,
  externalProjectId?: string
): Promise<{ projectId?: string; project?: any }> {
  const candidates = [projectCode, projectInput?.code, projectInput?.id, projectInput?.external_id, externalProjectId]
    .map((c) => String(c || "").trim())
    .filter(Boolean);
  for (const c of candidates) {
    const rows = await sql<any>(
      `select * from projects where org_id = $1 and (project_code = $2 or id = $2)`,
      [orgId, c]
    );
    const match = (rows || []).find((p) => String(p.project_code || "") === c || String(p.id || "") === c);
    if (match) return { projectId: match.id };
  }
  if (projectCode || projectInput?.code || projectInput?.name || projectInput?.external_id || externalProjectId) {
    const code = String(projectCode || projectInput?.code || projectInput?.external_id || externalProjectId || `PRJ-${crypto.randomBytes(3).toString("hex").toUpperCase()}`).trim().slice(0, 50);
    return {
      project: {
        id: newId("prj"),
        name: String(projectInput?.name || code).slice(0, 255),
        project_code: code,
        site_address: deliveryLocation.slice(0, 255),
        town: "",
        pincode: "",
      },
    };
  }
  const code = "PRJ-DIRECT-" + crypto.createHash("sha256").update(orgId).digest("hex").slice(0, 24).toUpperCase();
  const oldCode = "PRJ-DIRECT-" + (orgId.replace(/[^a-z0-9]/gi, "").slice(-8).toUpperCase() || "ORG");
  const direct = await sqlOne<any>(
    `select * from projects where org_id = $1 and project_code in ($2, $3, 'PRJ-DIRECT')
     order by created_at, id limit 1`, [orgId, code, oldCode]);
  if (direct) return { projectId: direct.id };
  return {
    project: {
      id: newId("prj"),
      name: "Direct Requisitions (No Project)",
      project_code: code,
      site_address: deliveryLocation || "India",
      town: "Nagercoil",
      pincode: "629001",
    },
  };
}

export async function verifiedProductPaths(materialId: string) {
  return sql<any>(`select p.id product_id, p.name product_name, b.id brand_id, b.name brand_name,
      v.id variant_id, v.variant_name, o.id orderable_id, o.display_label, o.sku_code
    from catalogue_products p
    left join catalogue_brands b on b.id=p.brand_id and b.is_active and lower(b.verification_status)='verified'
    left join catalogue_product_variants v on v.product_id=p.id and v.is_active and lower(v.verification_status)='verified'
    left join catalogue_orderable_variants o on o.variant_id=v.id and o.product_id=p.id and o.material_id=p.material_id
      and o.is_active and o.is_orderable and lower(o.verification_status)='verified'
    where p.material_id=$1 and p.is_active and lower(p.verification_status)='verified'
      and (p.brand_id is null or b.id is not null)
    order by b.name, p.name, v.variant_name, o.display_label`, [materialId]);
}

async function resolveCatalogRef(item: any) {
  let matId: string | null = null;
  let svcId: string | null = null;
  let resolvedName = String(item.material || item.material_name || "").trim();
  let resolvedSubcat = String(item.subcategory_name || "General").trim() || "General";

  const matRef = String(item.material_id || item.material_code || "").trim();
  if (matRef) {
    const mat = await sqlOne<any>(
      `select m.*, s.name as subcat_name from materials m
       left join material_subcategories s on s.id = m.subcategory_id
       where m.id = $1 or m.material_code = $1`,
      [matRef]
    );
    if (mat) {
      matId = mat.id;
      if (!resolvedName) resolvedName = mat.name;
      if (resolvedSubcat === "General" && mat.subcat_name) resolvedSubcat = mat.subcat_name;
    }
  }

  const svcRef = String(item.service_id || item.service_code || "").trim();
  if (svcRef) {
    const svc = await sqlOne<any>(
      `select s.*, sc.name as cat_name from services s
       left join service_categories sc on sc.id = s.service_category_id
       where s.id = $1 or s.service_code = $1 or s.slug = $1`,
      [svcRef]
    );
    if (svc) {
      svcId = svc.id;
      if (!resolvedName) resolvedName = svc.name;
      if (resolvedSubcat === "General" && svc.cat_name) resolvedSubcat = svc.cat_name;
    }
  }

  if (!matRef && !svcRef && resolvedName) {
    const names = await sql<any>(
      `select m.*, s.name as subcat_name from materials m
       left join material_subcategories s on s.id = m.subcategory_id
       where lower(m.name) = lower($1) limit 2`,
      [resolvedName]
    );
    const exact = names.length === 1 ? names[0] : null;
    if (exact) {
      matId = exact.id;
      if (resolvedSubcat === "General" && exact.subcat_name) resolvedSubcat = exact.subcat_name;
    } else if (!names.length) {
      const aliases = await sql<any>(
        `select m.*, s.name as subcat_name from material_aliases ma
         join materials m on m.id = ma.material_id
         left join material_subcategories s on s.id = m.subcategory_id
         where lower(ma.alias_name) = lower($1) order by m.id`,
        [resolvedName]
      );
      const alias = new Set(aliases.map(a => a.id)).size === 1 ? aliases[0] : null;
      if (alias) {
        matId = alias.id;
        if (resolvedSubcat === "General" && alias.subcat_name) resolvedSubcat = alias.subcat_name;
      }
    }
  }

  const ids = {
    brand_id: item.brand_id || null, product_id: item.product_id || null,
    product_variant_id: item.product_variant_id || null, orderable_variant_id: item.orderable_variant_id || null,
  };
  if ((matRef && !matId) || (svcRef && !svcId) || (matId && svcId) || !resolvedName) return null;
  if (Object.values(ids).some(Boolean)) {
    if (!matId || (ids.product_variant_id && !ids.product_id) || (ids.orderable_variant_id && !ids.product_variant_id)) return null;
    const matches = await verifiedProductPaths(matId);
    if (!matches.some(row => (!ids.brand_id || row.brand_id === ids.brand_id)
        && (!ids.product_id || row.product_id === ids.product_id)
        && (!ids.product_variant_id || row.variant_id === ids.product_variant_id)
        && (!ids.orderable_variant_id || row.orderable_id === ids.orderable_variant_id))) return null;
  }
  return { matId, svcId, resolvedName, resolvedSubcat, ids };
}

async function peekNextSeqCode(prefix: string, table: string, column: string, width: number): Promise<string> {
  const rows = await sql<any>(`select ${column} as code from ${table} where ${column} like $1`, [`${prefix}%`]);
  let max = 0;
  for (const r of rows || []) {
    const s = String(r.code || "");
    if (s.startsWith(prefix)) {
      const suf = s.slice(prefix.length);
      if (/^\d+$/.test(suf)) max = Math.max(max, parseInt(suf, 10));
    }
  }
  const digits = String(max + 1);
  return `${prefix}${digits.length >= width ? digits : digits.padStart(width, "0")}`;
}

// The inbound SQL function stores a response snapshot without timestamps.
// Replays return the original issue window even after a subsequent extension.
async function replayRequirement(orgId: string, stored: any) {
  const rfq = await sqlOne<any>(
    `select created_at, collection_original_deadline, collection_deadline, id, org_id, status, submission_deadline, requirement_id, submission_closes_at
     from rfqs where id = $1 and org_id = $2`, [stored.rfq_id, orgId]
  );
  const fields = collectionFields(rfq);
  return j({
    detail: "Duplicate idempotency key; returning existing requirement.", duplicate: true, ...stored,
    ...fields, collection_deadline: fields.collection_original_deadline ?? fields.collection_deadline,
    rfq_share_url: rfq ? await integrationShareLink(rfq) : null,
    items: rfq ? await inboundLines(stored.rfq_id) : [],
  }, 200);
}

// An opaque, case-sensitive partner line ID; no implicit trimming, renaming or name matching.
function validateExternalItemIds(items: any[], requireAll = false): Response | null {
  const supplied = items.some(item => item?.external_item_id !== undefined && item?.external_item_id !== null);
  if (!supplied && !requireAll) return null;
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i++) {
    const value = items[i]?.external_item_id;
    if (typeof value !== "string" || !value || value !== value.trim() ||
        Array.from(value).length > 128 ||
        Array.from(value).some(ch => { const n = ch.codePointAt(0)!; return n < 32 || n === 127 || (n >= 0xd800 && n <= 0xdfff); })) {
      return errResp(422, `Item #${i + 1}: external_item_id must be a nonblank string of 1–128 characters without surrounding spaces or control characters; provide it for every item when mapping is enabled.`);
    }
    if (seen.has(value)) return errResp(422, "Duplicate external_item_id in this RFQ revision.");
    seen.add(value);
  }
  return null;
}

export async function handleInboundRequirement(req: NextRequest, body: any) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { intg, orgId } = auth;

  const idemKey = String(req.headers.get("idempotency-key") || "").trim();
  if (!idemKey) return errResp(422, "Idempotency-Key header is required.");
  if (idemKey.length > 128) return errResp(422, "Idempotency-Key exceeds 128 characters.");

  const builderRef = String(body?.builder_reference || body?.external_po_id || "").trim();
  if (!builderRef) return errResp(422, "builder_reference (or external_po_id) is required.");
  if (builderRef.length > 100) return errResp(422, "builder_reference exceeds 100 characters.");
  const delivLoc = String(body?.delivery_location || "").trim();
  if (!delivLoc) return errResp(422, "delivery_location is required.");
  const items = Array.isArray(body?.items) ? body.items : [];
  if (items.length === 0) return errResp(422, "At least one material or service item is required.");
  const itemIdError = validateExternalItemIds(items);
  if (itemIdError) return itemIdError;

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    const hasRef = Boolean(String(it?.material || it?.material_name || it?.material_id || it?.material_code || it?.service_id || it?.service_code || "").trim());
    if (!hasRef) return errResp(422, `Item #${i + 1}: material name or code is required.`);
    const qty = Number(it?.quantity);
    if (!Number.isFinite(qty) || qty <= 0) return errResp(422, `Item #${i + 1}: quantity must be greater than zero.`);
    if (!Number.isInteger(qty)) {
      return errResp(422, `Item #${i + 1}: quantity ${it?.quantity} is not a whole number. It cannot be stored without changing the requested quantity; split or adjust the line item before sending.`);
    }
    const unitRaw = String(it?.unit ?? "").trim();
    if (!unitRaw) return errResp(422, `Item #${i + 1}: unit is required.`);
    if (unitRaw.length > 50) return errResp(422, `Item #${i + 1}: unit must be 50 characters or fewer.`);
    const suppliedName = String(it?.material || it?.material_name || "").trim();
    if (suppliedName.length > 255) return errResp(422, `Item #${i + 1}: material name must be 255 characters or fewer.`);
  }

  const KNOWN_TOP_LEVEL = new Set([
    "builder_reference", "external_po_id", "external_project_id", "po_number", "source_system",
    "builder", "builder_identity", "project", "project_code", "project_name", "delivery_location",
    "delivery_date", "required_by", "submission_deadline", "submission_hours", "submission_closes_at", "instructions", "title", "items",
    "nanjil_vendor_ids", "external_vendors", "comparison_window_minutes", "notes", "currency",
  ]);
  const KNOWN_ITEM_KEYS = new Set([
    "external_item_id", "material", "material_name", "material_id", "material_code", "service_id", "service_code",
    "brand_id", "product_id", "product_variant_id", "orderable_variant_id",
    "subcategory_name", "quantity", "unit", "duration_text", "capacity_or_workers", "target_price_paise",
    "specifications", "spec_notes", "size", "size_dimensions", "dimensions", "grade", "grade_type",
    "type", "material_type", "brand", "manufacturer", "rate", "unit_rate", "unit_rate_paise",
    "gst", "gst_rate", "gst_percent", "hsn_code", "notes", "note", "remarks", "delivery_date", "expected_delivery_date",
  ]);
  const mappedItemFields = [
    ["size_dimensions", ["size_dimensions", "size"]],
    ["dimensions", ["dimensions"]],
    ["grade_type", ["grade_type", "grade"]],
    ["type", ["type", "material_type"]],
    ["brand", ["brand"]],
    ["manufacturer", ["manufacturer"]],
    ["rate", ["unit_rate", "rate"]],
    ["rate_paise", ["unit_rate_paise"]],
    ["gst", ["gst_percent", "gst_rate", "gst"]],
    ["hsn_code", ["hsn_code"]],
    ["notes", ["notes", "note", "remarks"]],
    ["expected_delivery_date", ["expected_delivery_date", "delivery_date"]],
  ] as const;
  const formatIncomingVal = (v: any): string => {
    if (v === null || v === undefined) return "";
    if (typeof v === "object") return JSON.stringify(v);
    return String(v).trim();
  };
  const unmappedFields: string[] = [];
  for (const key of Object.keys(body || {})) {
    if (!KNOWN_TOP_LEVEL.has(key)) unmappedFields.push(key);
  }
  items.forEach((it: any, idx: number) => {
    for (const key of Object.keys(it || {})) {
      if (!KNOWN_ITEM_KEYS.has(key)) unmappedFields.push(`items[${idx}].${key}`);
    }
  });

  const reqHash = crypto.createHash("sha256").update(JSON.stringify(canonicalSortJson(body)), "utf8").digest("hex");

  const existingIdem = await sqlOne<any>(
    `select * from inbound_idempotency_records where integration_id = $1 and idempotency_key = $2`,
    [intg.id, idemKey]
  );
  if (existingIdem) {
    if (existingIdem.request_hash !== reqHash) {
      return errResp(409, "Idempotency-Key reused with a different request payload.");
    }
    if (
      num(existingIdem.response_status) === 102 ||
      !existingIdem.response_body ||
      String(existingIdem.response_body).trim() === "{}"
    ) {
      return errResp(409, "A request with this Idempotency-Key is already in progress.");
    }
    const stored = JSON.parse(existingIdem.response_body || "{}");
    return replayRequirement(orgId, stored);
  }

  const existingExt = await sqlOne<any>(
    `select * from requirements where org_id = $1 and external_id = $2`,
    [orgId, builderRef]
  );
  if (existingExt) {
    const existingRfq = await sqlOne<any>(
      `select * from rfqs where requirement_id = $1 order by revision desc limit 1`,
      [existingExt.id]
    );
    return j(
      {
        detail: "Duplicate builder_reference; returning existing requirement.",
        duplicate: true,
        nanjil_requirement_id: existingExt.requirement_code || existingExt.id,
        requirement_id: existingExt.id,
        nanjil_rfq_id: existingRfq?.rfq_number || null,
        rfq_id: existingRfq?.id || null,
        status: existingExt.status,
      },
      409
    );
  }

  let submissionClosesAt: string;
  try {
    submissionClosesAt = resolveRfqSubmissionClosesAt(body || {}, body?.required_by || body?.delivery_date);
  } catch (err: any) { return errResp(422, err.message || "Invalid RFQ submission deadline."); }

  const externalProjectId = String(body?.external_project_id || body?.project?.external_id || "").trim() || undefined;
  const projectInput = body?.project || (body?.project_name ? { name: body.project_name } : undefined);
  const orgUser = await sqlOne<any>(`select * from users where org_id = $1 order by created_at asc limit 1`, [orgId]);
  if (!orgUser) return errResp(422, "No active user account exists in the builder organisation.");

  const reqTitle = String(body?.title || "").trim() || (body?.po_number ? `PO ${String(body.po_number).trim()}` : `${String(intg.provider).toUpperCase()} Indent ${builderRef}`);

  const resolvedItems: any[] = [];
  for (const item of items) {
    const ref = await resolveCatalogRef(item);
    if (!ref) return errResp(422, "Missing or incompatible catalogue reference.");
    const baseSpec = formatIncomingVal(item?.specifications ?? item?.spec_notes ?? undefined);
    const specLines: string[] = [];
    if (baseSpec) specLines.push(baseSpec);
    for (const [label, keys] of mappedItemFields) {
      let value = "";
      for (const key of keys) {
        const candidate = formatIncomingVal(item?.[key]);
        if (candidate) {
          value = candidate;
          break;
        }
      }
      if (value) {
        const line = `${label}: ${value}`;
        if (!specLines.includes(line)) specLines.push(line);
      }
    }
    const durationText = formatIncomingVal(item?.duration_text) || null;
    const capacity = formatIncomingVal(item?.capacity_or_workers) || null;
    const targetPriceRaw = item?.target_price_paise;
    const targetPrice =
      targetPriceRaw !== undefined && targetPriceRaw !== null && Number.isFinite(Number(targetPriceRaw))
        ? Math.round(Number(targetPriceRaw))
        : null;
    resolvedItems.push({
      externalItemId: item.external_item_id ?? null,
      ids: ref.ids,
      materialId: ref.matId,
      serviceId: ref.svcId,
      materialName: ref.resolvedName.slice(0, 255),
      subcategoryName: ref.resolvedSubcat.slice(0, 255),
      quantity: Number(item.quantity),
      unit: String(item.unit).trim(),
      specNotes: specLines.length > 0 ? specLines.join("\n") : null,
      durationText,
      capacity,
      targetPrice,
    });
  }

  const nanjilVendorIds: string[] = [];
  const seenNanjil = new Set<string>();
  for (const vidRaw of Array.isArray(body?.nanjil_vendor_ids) ? body.nanjil_vendor_ids : []) {
    const vid = String(vidRaw).trim();
    if (!vid || seenNanjil.has(vid)) continue;
    const v = await sqlOne<any>(`select id from vendors where id = $1 and is_active = true and is_public_directory = true`, [vid]);
    if (v && !seenNanjil.has(v.id)) {
      seenNanjil.add(v.id);
      nanjilVendorIds.push(v.id);
    }
  }

  const extByRef = new Map<string, { vendor_ref: string; vendor_name: string; contact_hint: string | null }>();
  for (const extIn of Array.isArray(body?.external_vendors) ? body.external_vendors : []) {
    const refRaw = String(extIn?.vendor_ref || "").trim();
    if (!refRaw) continue;
    const ref = refRaw.slice(0, 100);
    if (extByRef.has(ref)) continue;
    const name = String(extIn?.name || refRaw || "External Supplier").trim().slice(0, 255);
    const hint = extIn?.contact_hint ? String(extIn.contact_hint).trim().slice(0, 255) : null;
    extByRef.set(ref, { vendor_ref: ref, vendor_name: name, contact_hint: hint });
  }

  const rfqWindowRaw = body?.comparison_window_minutes;
  const rfqWindow =
    rfqWindowRaw !== undefined && rfqWindowRaw !== null && String(rfqWindowRaw).trim() !== ""
      ? Math.min(Math.max(0, Math.trunc(num(rfqWindowRaw))), MAX_COMPARISON_WINDOW_MINUTES)
      : null;
  const receivedAt = new Date().toISOString();
  const externalPoId = String(body?.external_po_id || builderRef);
  const poNumber = body?.po_number ? String(body.po_number) : null;
  const sourceSystem = String(body?.source_system || intg.provider || "generic");

  let created: any = null;
  const maxAttempts = 10;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const requirementId = newId("req");
    const rfqId = newId("rfq");
    const reqCode = await peekNextSeqCode(todayCode("REQ"), "requirements", "requirement_code", 3);
    const rfqNum = await peekNextSeqCode(yearPrefix("RFQ-NGL"), "rfqs", "rfq_number", 4);
    const projectRef = await resolveProjectForOrgReadOnly(orgId, projectInput, body?.project_code, delivLoc, externalProjectId);
    const payload = {
      claim_id: newId("iir"),
      integration_id: intg.id,
      org_id: orgId,
      idempotency_key: idemKey,
      builder_ref: builderRef,
      request_hash: reqHash,
      requirement_id: requirementId,
      requirement_code: reqCode,
      title: reqTitle.slice(0, 255),
      provider: intg.provider,
      delivery_location: delivLoc,
      delivery_date: body?.required_by || body?.delivery_date ? String(body.required_by || body.delivery_date) : "",
      created_by: orgUser.id,
      project_id: projectRef.projectId || "",
      project: projectRef.project || null,
      rfq_id: rfqId,
      rfq_number: rfqNum,
      rfq_title: `RFQ: ${reqTitle}`.slice(0, 255),
      submission_deadline: body?.submission_deadline || "",
      submission_hours: body?.submission_hours ?? null,
      submission_closes_at: body?.submission_closes_at ? submissionClosesAt : "",
      instructions: String(body?.instructions || "Please submit unit rates, GST %, and delivery timeline.").trim(),
      comparison_window_minutes: rfqWindow === null ? null : rfqWindow,
      items: resolvedItems.map((it) => ({
        id: newId("rli"),
        external_item_id: it.externalItemId,
        ...it.ids,
        material_id: it.materialId || "",
        service_id: it.serviceId || "",
        material_name: it.materialName,
        subcategory_name: it.subcategoryName,
        quantity: it.quantity,
        unit: it.unit,
        spec_notes: it.specNotes,
        duration_text: it.durationText,
        capacity_or_workers: it.capacity,
        target_price_paise: it.targetPrice,
        rfq_line_item_id: newId("rfl"),
      })),
      nanjil_vendors: nanjilVendorIds.map((vendor_id) => ({
        vendor_id,
        invitation_id: newId("rvi"),
      })),
      external_vendors: Array.from(extByRef.values()).map((ext) => ({
        ...ext,
        shadow_vendor_id: newId("vnd"),
        evr_id: newId("evr"),
        invitation_id: newId("rvi"),
      })),
      raw_payload: body,
      amal_log_id: newId("aml"),
      unmapped_fields: unmappedFields,
      received_at: receivedAt,
      external_po_id: externalPoId,
      external_project_id: externalProjectId || "",
      po_number: poNumber || "",
      source_system: sourceSystem,
      audit_id: newId("aud"),
    };
    try {
      const row = await sqlOne<any>(
        `select nanjil_inbound_create_requirement($1::jsonb) as result`,
        [JSON.stringify(payload)], { readOnly: false }
      );
      let parsed = row?.result;
      if (typeof parsed === "string") parsed = JSON.parse(parsed);
      if (!parsed) return errResp(500, "Inbound requirement transaction returned no result.");
      created = parsed;
      break;
    } catch (error: any) {
      if (
        isUniqueViolation(error, ["project_code", "ix_projects_project_code", "requirement_code", "ix_requirements_requirement_code", "rfq_number", "ix_rfqs_rfq_number"]) &&
        attempt < maxAttempts - 1
      ) {
        continue;
      }
      if (isUniqueViolation(error, ["project_code", "ix_projects_project_code"])) return errResp(409, "Project code unavailable.");
      throw error;
    }
  }
  if (!created) return errResp(503, "Could not allocate a unique requirement/RFQ reference. Retry the request.");

  if (created.outcome === "project_conflict") return errResp(409, "Project code unavailable.");
  if (created.outcome === "existing") {
    const existing = created.existing || {};
    if (existing.request_hash !== reqHash) {
      return errResp(409, "Idempotency-Key reused with a different request payload.");
    }
    if (num(existing.response_status) === 102 || !existing.response_body || String(existing.response_body).trim() === "{}") {
      return errResp(409, "A request with this Idempotency-Key is already in progress.");
    }
    const stored = typeof existing.response_body === "string" ? JSON.parse(existing.response_body || "{}") : existing.response_body;
    return replayRequirement(orgId, stored);
  }
  if (created.outcome === "duplicate_ref") {
    return j(
      {
        detail: "Duplicate builder_reference; returning existing requirement.",
        duplicate: true,
        nanjil_requirement_id: created.requirement_code || created.requirement_id,
        requirement_id: created.requirement_id,
        nanjil_rfq_id: created.rfq_number || null,
        rfq_id: created.rfq_id || null,
        status: created.status,
      },
      409
    );
  }
  if (created.outcome !== "created") {
    return errResp(500, "Unexpected inbound requirement transaction result.");
  }

  const newReq = created.requirement;
  const newRfq = created.rfq;
  const respPayload = created.response;
  const shareUrl = await integrationShareLink(newRfq, newReq);

  await emitIntegrationEventBestEffort({
    orgId,
    eventType: "rfq.created",
    entityType: "rfq",
    entityId: newRfq.id,
    rfq: newRfq,
    reqRow: newReq,
    extraData: { rfq_share_url: shareUrl },
  });

  await scheduleComparisonWindowIfConfigured(orgId, newRfq);

  return j({ ...respPayload, ...collectionFields(newRfq), rfq_share_url: shareUrl, items: await inboundLines(newRfq.id) }, 200);
}

export async function handleReviseRfq(req: NextRequest, rfqRef: string, body: any) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;

  const oldRfq = await sqlOne<any>(
    `select * from rfqs where org_id = $1 and (id = $2 or rfq_number = $2)`,
    [orgId, rfqRef]
  );
  if (!oldRfq) return errResp(404, "RFQ not found");
  if (["closed", "awarded", "cancelled"].includes(String(oldRfq.status || "").toLowerCase())) {
    return errResp(400, `Cannot create a new revision for RFQ in status '${oldRfq.status}'.`);
  }

  const reqRow = await sqlOne<any>(`select * from requirements where id = $1`, [oldRfq.requirement_id]);
  if (!reqRow) return errResp(404, "Parent requirement not found");

  const rawItems = Array.isArray(body?.items) && body.items.length > 0 ? body.items : [];
  if (rawItems.length) {
    const previousLines = await inboundLines(oldRfq.id);
    const itemIdError = validateExternalItemIds(rawItems, previousLines.some(row => row.external_item_id !== null));
    if (itemIdError) return itemIdError;
  }
  const revisedItems: any[] = [];
  for (let i = 0; i < rawItems.length; i++) {
    const item = rawItems[i];
    const qty = Number(item?.quantity);
    if (!Number.isFinite(qty) || !Number.isInteger(qty) || qty <= 0) {
      return errResp(422, `Revised item #${i + 1} requires a positive whole-number quantity.`);
    }
    const ref = await resolveCatalogRef(item);
    if (!ref) return errResp(422, "Missing or incompatible catalogue reference.");
    const itemName = String(ref.resolvedName || "").trim();
    if (!itemName) return errResp(422, `Revised item #${i + 1} requires a material or service reference.`);
    revisedItems.push({
      id: newId("rli"),
      external_item_id: item.external_item_id ?? null,
      ...ref.ids,
      material_id: ref.matId || "",
      service_id: ref.svcId || "",
      material_name: itemName.slice(0, 255),
      subcategory_name: String(ref.resolvedSubcat || "General").slice(0, 255),
      quantity: qty,
      unit: String(item.unit || "Unit").trim().slice(0, 50),
      spec_notes: String(item.specifications || item.spec_notes || "").trim() || null,
    });
  }

  const newRevision = (num(oldRfq.revision) || 1) + 1;
  const windowRaw = body?.comparison_window_minutes !== undefined ? body.comparison_window_minutes : oldRfq.comparison_window_minutes;
  const rfqWindow =
    windowRaw !== undefined && windowRaw !== null && String(windowRaw).trim() !== ""
      ? Math.min(Math.max(0, Math.trunc(num(windowRaw))), MAX_COMPARISON_WINDOW_MINUTES)
      : null;
  const title = String(body?.title || oldRfq.title || "").slice(0, 255);
  // A revision preserves the existing explicit closing date/time unless the
  // caller chooses a new duration. A new revision never changes the old RFQ.
  const newTiming = body?.submission_deadline || body?.submission_closes_at || body?.submission_hours !== undefined
    ? body : oldRfq.submission_deadline ? { submission_deadline: iso(oldRfq.submission_deadline)?.slice(0,10) }
    : oldRfq.submission_closes_at ? { submission_closes_at: rfqSubmissionClosesAt(oldRfq) } : {};
  let revisedClosesAt: string;
  try {
    revisedClosesAt = resolveRfqSubmissionClosesAt(newTiming, reqRow.delivery_date);
  } catch (err: any) { return errResp(422, err.message || "Invalid RFQ submission deadline."); }
  const submissionDeadline = newTiming.submission_deadline || "";
  const deliveryAddress = body?.delivery_location || oldRfq.delivery_address || "";
  const instructions = body?.instructions || oldRfq.instructions || "";
  const rfqLineItemIds = revisedItems.map(() => newId("rfl"));

  let revised: any = null;
  const maxAttempts = 10;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const rfqNum = await peekNextSeqCode(yearPrefix("RFQ-NGL"), "rfqs", "rfq_number", 4);
    const payload = {
      old_rfq_id: oldRfq.id,
      org_id: orgId,
      requirement_id: reqRow.id,
      new_rfq_id: newId("rfq"),
      rfq_number: rfqNum,
      revision: newRevision,
      title,
      submission_deadline: submissionDeadline ? String(submissionDeadline) : "",
      submission_hours: newTiming.submission_hours ?? null,
      submission_closes_at: newTiming.submission_closes_at ? revisedClosesAt : "",
      delivery_address: deliveryAddress ? String(deliveryAddress) : "",
      instructions: instructions ? String(instructions) : "",
      comparison_window_minutes: rfqWindow === null ? null : rfqWindow,
      items: revisedItems,
      rfq_line_item_ids: rfqLineItemIds,
    };
    try {
      const row = await sqlOne<any>(
        `select nanjil_revise_rfq($1::jsonb) as result`,
        [JSON.stringify(payload)], { readOnly: false }
      );
      let parsed = row?.result;
      if (typeof parsed === "string") parsed = JSON.parse(parsed);
      if (!parsed) return errResp(500, "RFQ revision transaction returned no result.");
      revised = parsed;
      break;
    } catch (error: any) {
      if (isUniqueViolation(error, ["rfq_number", "ix_rfqs_rfq_number"]) && attempt < maxAttempts - 1) {
        continue;
      }
      throw error;
    }
  }
  if (!revised) return errResp(503, "Could not allocate a unique RFQ revision number. Retry the request.");

  if (revised.outcome === "not_found") return errResp(404, "RFQ not found");
  if (revised.outcome === "requirement_not_found") return errResp(404, "Parent requirement not found");
  if (revised.outcome === "invalid_status") {
    return errResp(400, `Cannot create a new revision for RFQ in status '${revised.status}'.`);
  }
  if (revised.outcome !== "revised") {
    return errResp(500, "Unexpected RFQ revision transaction result.");
  }

  const newRfq = revised.rfq;
  const newReq = revised.requirement || reqRow;
  const shareUrl = await integrationShareLink(newRfq, newReq);

  await emitIntegrationEventBestEffort({
    orgId,
    eventType: "rfq.created",
    entityType: "rfq",
    entityId: newRfq.id,
    rfq: newRfq,
    reqRow: newReq,
    extraData: { rfq_share_url: shareUrl },
  });

  await scheduleComparisonWindowIfConfigured(orgId, newRfq);

  return j({
    status: "revised",
    rfq_share_url: shareUrl,
    previous_rfq_id: oldRfq.id,
    ...collectionFields(newRfq),
    rfq_id: newRfq.id,
    nanjil_rfq_id: newRfq.rfq_number,
    revision: newRevision,
    items: await inboundLines(newRfq.id),
  });
}

function catalogueIds(row: any) {
  return {
    material_id: row.material_id || null, service_id: row.service_id || null,
    category_id: row.category_id || null, subcategory_id: row.subcategory_id || null,
    brand_id: row.brand_id || null, product_id: row.product_id || null,
    product_variant_id: row.product_variant_id || null, orderable_variant_id: row.orderable_variant_id || null,
  };
}

async function inboundLines(rfqId: string) {
  const rows = await sql<any>(
    `select rfi.id as rfq_line_item_id, rli.* from rfq_line_items rfi
     join requirement_line_items rli on rli.id = rfi.requirement_line_item_id
     where rfi.rfq_id = $1 order by rfi.issue_order, rli.id`, [rfqId]);
  return rows.map(row => ({
    ...catalogueIds(row), requirement_line_item_id: row.id, rfq_line_item_id: row.rfq_line_item_id,
    external_item_id: row.external_item_id ?? null,
    material: row.material_name, quantity: num(row.quantity), unit: row.unit, specifications: row.spec_notes,
  }));
}

export async function handleIntegrationGetRequirement(req: NextRequest, reqRef: string) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;

  const row = await sqlOne<any>(
    `select * from requirements where org_id = $1 and (id = $2 or requirement_code = $2 or external_id = $2)`,
    [orgId, reqRef]
  );
  if (!row) return errResp(404, "Requirement not found");
  const rfqs = await sql<any>(`select * from rfqs where requirement_id = $1 order by revision desc`, [row.id]);
  return j({
    requirement_id: row.id,
    nanjil_requirement_id: row.requirement_code,
    builder_reference: row.external_id,
    project_id: row.project_id,
    delivery_location: row.delivery_address,
    required_by: row.delivery_date,
    items: rfqs.length ? await inboundLines(rfqs[0].id) : [],
    title: row.title,
    status: row.status,
    rfqs: rfqs.map((q) => ({
      rfq_id: q.id,
      nanjil_rfq_id: q.rfq_number,
      ...collectionFields(q),
      revision: num(q.revision) || 1,
      status: q.status,
    })),
  });
}

export async function handleIntegrationGetRfq(req: NextRequest, rfqRef: string) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;

  const rfq = await sqlOne<any>(
    `select * from rfqs where org_id = $1 and (id = $2 or rfq_number = $2)`,
    [orgId, rfqRef]
  );
  if (!rfq) return errResp(404, "RFQ not found");
  const invs = await sql<any>(
    `select i.vendor_id, v.name as vendor_name, evr.external_vendor_ref, i.id, i.status, i.token_nonce, i.revoked_at, i.token_expires_at
     from rfq_vendor_invitations i
     left join vendors v on v.id = i.vendor_id
     left join external_vendor_references evr on evr.org_id = $2 and evr.shadow_vendor_id = i.vendor_id
     where i.rfq_id = $1`,
    [rfq.id, orgId]
  );
  return j({
    rfq_id: rfq.id,
    nanjil_rfq_id: rfq.rfq_number,
    revision: num(rfq.revision) || 1,
    parent_rfq_id: rfq.parent_rfq_id || null,
    ...collectionFields(rfq),
    status: rfq.status,
    title: rfq.title,
    delivery_location: rfq.delivery_address,
    items: await inboundLines(rfq.id),
    purchase_orders: await sql<any>(
      `select id as po_id, po_number, status, quote_id from purchase_orders where org_id = $1 and rfq_id = $2 order by created_at`,
      [orgId, rfq.id]),
    quote_links: buildBoundQuoteLinks(rfq.id, invs),
    rfq_share_url: await integrationShareLink(rfq),
  });
}

export async function handleIntegrationGetRfqQuotes(req: NextRequest, rfqRef: string) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;

  const rfq = await sqlOne<any>(
    `select * from rfqs where org_id = $1 and (id = $2 or rfq_number = $2)`,
    [orgId, rfqRef]
  );
  if (!rfq) return errResp(404, "RFQ not found");
  return j(await buildRfqComparisonData(rfq));
}


type DigestStage = "15" | "30" | "45" | "final";

function digestStageSequence(stage: DigestStage): number {
  return stage === "15" ? 1 : stage === "30" ? 2 : stage === "45" ? 3 : 4;
}

function digestStageEventId(rfqId: string, generation: number, stage: DigestStage): string {
  return `evt_digest_${rfqId}_g${generation}_${stage}`;
}

function digestStageJobRequestId(rfqId: string, generation: number, stage: DigestStage): string {
  return `whj_digest_${rfqId}_g${generation}_${stage}`;
}

function computeDigestSchedule(collectionDeadlineIso: string | null, nowMs = Date.now()): Array<{ stage: DigestStage; scheduledFor: string }> {
  const now = new Date(nowMs);
  const deadline = collectionDeadlineIso ? new Date(collectionDeadlineIso) : null;
  const deadlineMs = deadline && Number.isFinite(deadline.getTime()) ? deadline.getTime() : null;
  const clamp = (ms: number) => {
    const v = deadlineMs !== null ? Math.min(ms, deadlineMs) : ms;
    return new Date(Math.max(v, nowMs)).toISOString();
  };
  const finalMs = deadlineMs !== null ? Math.max(deadlineMs, nowMs) : nowMs + 60 * 60 * 1000;
  return [
    { stage: "15", scheduledFor: clamp(nowMs + 15 * 60 * 1000) },
    { stage: "30", scheduledFor: clamp(nowMs + 30 * 60 * 1000) },
    { stage: "45", scheduledFor: clamp(nowMs + 45 * 60 * 1000) },
    { stage: "final", scheduledFor: new Date(finalMs).toISOString() },
  ];
}

export async function scheduleCollectionDigestCheckpoints(opts: {
  orgId: string;
  integrationId: string;
  rfqId: string;
  generation: number;
  collectionDeadline: string | null;
}): Promise<any[]> {
  if (!dbConfigured()) return [];
  const generation = Math.max(1, Math.trunc(num(opts.generation) || 1));
  const schedule = computeDigestSchedule(opts.collectionDeadline);
  const scheduled: any[] = [];

  const rfqRow = await sqlOne<any>(
    `select collection_generation from rfqs where id = $1`,
    [opts.rfqId]
  );
  const currentGeneration = Math.max(1, Math.trunc(num(rfqRow?.collection_generation) || 1));
  if (rfqRow && generation !== currentGeneration) {
    const existingRows = await sql<any>(
      `select id, stage, generation, status, scheduled_for, event_id, job_id from rfq_digest_checkpoints
       where rfq_id = $1 and generation = $2 order by sequence asc`,
      [opts.rfqId, generation]
    );
    for (const cp of existingRows || []) {
      const jobId = String(cp.job_id || digestStageJobRequestId(opts.rfqId, generation, cp.stage));
      const existingJob = await sqlOne<any>(`select * from webhook_scheduled_jobs where id = $1`, [jobId]);
      scheduled.push({
        stage: cp.stage,
        generation: Number(cp.generation || generation),
        checkpoint_id: cp.id || null,
        event_id: String(cp.event_id || digestStageEventId(opts.rfqId, generation, cp.stage)),
        job_id: jobId,
        scheduled_for: iso(existingJob?.scheduled_for) || iso(cp.scheduled_for),
        status: existingJob?.status || cp.status || "scheduled",
        deduped: true,
      });
    }
    return scheduled;
  }

  for (const item of schedule) {
    const eventId = digestStageEventId(opts.rfqId, generation, item.stage);
    const jobId = digestStageJobRequestId(opts.rfqId, generation, item.stage);
    const checkpoint = await sqlOne<any>(
      `insert into rfq_digest_checkpoints
        (id, org_id, integration_id, rfq_id, stage, generation, status, sequence, scheduled_for, event_id, job_id,
         last_quote_created_at, last_quote_id, cumulative_count, new_count, attempts, created_at, updated_at)
       values ($1,$2,$3,$4,$5,$6,'scheduled',$7,$8::timestamptz,$9,$10,null,null,0,0,0,now(),now())
       on conflict (rfq_id, stage, generation) do nothing
       returning *`,
      [newId("rdc"), opts.orgId, opts.integrationId, opts.rfqId, item.stage, generation, digestStageSequence(item.stage), item.scheduledFor, eventId, jobId]
    );

    const existingCheckpoint = checkpoint || await sqlOne<any>(
      `select * from rfq_digest_checkpoints where rfq_id = $1 and stage = $2 and generation = $3`,
      [opts.rfqId, item.stage, generation]
    );
    const effectiveJobId = String(existingCheckpoint?.job_id || jobId);
    const effectiveEventId = String(existingCheckpoint?.event_id || eventId);
    const cpStatus = String(existingCheckpoint?.status || "scheduled").toLowerCase();
    const terminalCheckpoint = cpStatus === "delivered" || cpStatus === "superseded" || cpStatus === "cancelled";

    let existingJob: any = null;
    if (!terminalCheckpoint) {
      const job = await sqlOne<any>(
        `insert into webhook_scheduled_jobs
          (id, org_id, integration_id, rfq_id, event_type, scheduled_for, status, created_at, updated_at)
         values ($1,$2,$3,$4,'rfq.comparison_ready',$5::timestamptz,'pending',now(),now())
         on conflict (id) do nothing
         returning *`,
        [effectiveJobId, opts.orgId, opts.integrationId, opts.rfqId, existingCheckpoint?.scheduled_for || item.scheduledFor]
      );
      existingJob = job || await sqlOne<any>(`select * from webhook_scheduled_jobs where id = $1`, [effectiveJobId]);
      if (existingCheckpoint && !existingCheckpoint.job_id) {
        await sqlOne<any>(
          `update rfq_digest_checkpoints set job_id = $1, event_id = coalesce(event_id, $2), updated_at = now() where id = $3 returning id`,
          [effectiveJobId, effectiveEventId, existingCheckpoint.id]
        ).catch(() => undefined);
      }
    } else {
      existingJob = await sqlOne<any>(`select * from webhook_scheduled_jobs where id = $1`, [effectiveJobId]).catch(() => null);
    }

    scheduled.push({
      stage: item.stage,
      generation,
      checkpoint_id: existingCheckpoint?.id || null,
      event_id: effectiveEventId,
      job_id: effectiveJobId,
      scheduled_for: iso(existingJob?.scheduled_for) || item.scheduledFor,
      status: existingJob?.status || existingCheckpoint?.status || "scheduled",
      deduped: !checkpoint,
    });
  }
  return scheduled;
}

export async function handleExtendCollection(req: NextRequest, rfqRef: string, body: any) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  return extendCollectionForOrg(req, rfqRef, body, auth.orgId, auth.intg.id);
}

export async function extendBuilderCollection(req: NextRequest, ref: string, body: any, orgId: string, actorId: string) {
  const config = await sqlOne<any>(
    `select i.id from rfqs r join requirements q on q.id = r.requirement_id and q.org_id = r.org_id
     left join integrations i on i.org_id = r.org_id and i.is_enabled
       and (q.integration_id is null or q.integration_id = i.id)
     where r.org_id = $1 and r.id = $2 order by i.created_at, i.id limit 1`, [orgId, ref]
  );
  if (!config) return errResp(404, "RFQ not found");
  return extendCollectionForOrg(req, ref, body, orgId, config.id, actorId);
}

async function extendCollectionForOrg(req: NextRequest, rfqRef: string, body: any, orgId: string, integrationId: string | null, actorId?: string) {

  const requestKey = String(req.headers.get("idempotency-key") || body?.request_key || "").trim();
  if (!requestKey) return errResp(422, "Idempotency-Key header (or request_key) is required.");
  if (requestKey.length > 128) return errResp(422, "request_key must be at most 128 characters.");

  const minutesRaw = body?.extension_minutes ?? body?.minutes;
  const extensionMinutes = typeof minutesRaw === "number" ? minutesRaw : NaN;
  if (!Number.isFinite(extensionMinutes) || !Number.isInteger(extensionMinutes) || extensionMinutes < 1 || extensionMinutes > 1440) {
    return errResp(422, "extension_minutes must be an integer between 1 and 1440.");
  }

  const row = await sqlOne<any>(
    `select nanjil_extend_collection_v2($1::jsonb) as result`,
    [JSON.stringify({
      org_id: orgId,
      rfq_id: String(rfqRef || "").trim(),
      extension_minutes: extensionMinutes,
      actor_user_id: actorId,
      request_key: requestKey,
      audit_id: newId("aud"),
    })], { readOnly: false }
  );
  let result = row?.result;
  if (typeof result === "string") {
    try { result = JSON.parse(result); } catch { return errResp(500, "Invalid extension result."); }
  }
  if (!result || typeof result !== "object") return errResp(500, "Extension operation returned no result.");

  const outcome = String(result.outcome || "");
  if (outcome === "not_found") return errResp(404, "RFQ not found");
  if (outcome === "request_key_conflict") return errResp(409, "Idempotency key was already used for a different request.");
  if (outcome === "invalid_status") {
    return errResp(409, `RFQ cannot be extended from status '${String(result.status || "unknown")}'.`);
  }
  if (outcome !== "extended") {
    return errResp(500, "Unexpected extension result.");
  }

  if (result.replay) {
    try {
      const hist = await sqlOne<any>(
        `select * from rfq_collection_extensions where request_key = $1 limit 1`,
        [requestKey]
      );
      if (hist) {
        result.previous_deadline = hist.previous_deadline;
        result.collection_deadline = hist.new_deadline;
        result.generation = Number(hist.generation || result.generation || 1);
        const cnt = await sqlOne<any>(
          `select count(*)::int as c from rfq_collection_extensions where rfq_id = $1 and generation <= $2`,
          [String(result.rfq_id), Number(result.generation || 1)]
        );
        result.collection_extended_count = Number(cnt?.c ?? result.collection_extended_count ?? 0);
      }
    } catch {
      // Keep the database function result if history normalization is unavailable.
    }
  } else {
    try {
      await sql(
        `update webhook_scheduled_jobs
            set status = 'cancelled', updated_at = now()
          where rfq_id = $1 and status in ('pending', 'processing')
            and id in (select job_id from rfq_digest_checkpoints
                         where rfq_id = $1 and generation < $2)`,
        [String(result.rfq_id), Number(result.generation || 1)]
      );
    } catch {
      // Superseding old digest jobs is best-effort; dispatch also guards on generation.
    }
  }

  let storedMinutes = extensionMinutes;
  try {
    const auditRows = await sql<any>(
      `select details from audit_logs
        where org_id = $1 and action = 'RFQ_COLLECTION_EXTENDED'
          and entity_type = 'rfq' and entity_id = $2
        order by created_at desc limit 50`,
      [orgId, String(result.rfq_id)]
    );
    for (const auditRow of auditRows || []) {
      let details: any = auditRow?.details;
      if (typeof details === "string") {
        try { details = JSON.parse(details); } catch { details = null; }
      }
      if (details && details.request_key === requestKey) {
        const parsedMinutes = Number(details.extension_minutes);
        if (Number.isFinite(parsedMinutes) && parsedMinutes > 0) {
          storedMinutes = Math.trunc(parsedMinutes);
          break;
        }
      }
    }
  } catch {
    // Fall back to the request minutes when the audit payload is unavailable.
  }

  const rfq = await sqlOne<any>(`select * from rfqs where id = $1 and org_id = $2`, [String(result.rfq_id), orgId]);
  const reqRow = rfq?.requirement_id ? await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id]) : null;

  const generation = Number(result.generation || 1);
  let scheduled: any[] = [];
  let scheduleWarning: string | null = null;
  try {
    if (integrationId) scheduled = await scheduleCollectionDigestCheckpoints({
      orgId,
      integrationId,
      rfqId: String(result.rfq_id),
      generation,
      collectionDeadline: result.collection_deadline ? new Date(result.collection_deadline).toISOString() : null,
    });
  } catch {
    if (result.replay) {
      try {
        const rows = await sql<any>(
          `select stage,generation,event_id,job_id,scheduled_for,status from rfq_digest_checkpoints where rfq_id = $1 and generation = $2 order by sequence asc`,
          [String(result.rfq_id), generation]
        );
        scheduled = (rows || []).map((r: any) => ({
          stage: r.stage, generation: Number(r.generation || 1), event_id: r.event_id, job_id: r.job_id,
          scheduled_for: iso(r.scheduled_for), status: r.status, deduped: true,
        }));
      } catch {
        scheduled = [];
      }
    } else {
      scheduleWarning = "Extension persisted but checkpoint scheduling failed; retry the same request with the same Idempotency-Key.";
    }
  }
  if (result.replay) {
    scheduled = (scheduled || []).map((r: any) => ({ ...r, deduped: true }));
  }

  const previousDeadlineIso = result.previous_deadline ? new Date(result.previous_deadline).toISOString() : null;
  const collectionDeadlineIso = result.collection_deadline ? new Date(result.collection_deadline).toISOString() : null;
  const originalDeadlineIso = result.collection_original_deadline ? new Date(result.collection_original_deadline).toISOString() : null;
  const extendedCount = Number(result.collection_extended_count || 0);

  try {
    await emitIntegrationEventBestEffort({
      orgId,
      eventType: "rfq.collection_extended",
      entityType: "rfq",
      entityId: String(result.rfq_id),
      eventId: collectionExtendedEventId(orgId, String(result.rfq_id), generation, requestKey),
      rfq: rfq || { id: result.rfq_id, rfq_number: result.rfq_number, org_id: orgId, status: result.status },
      reqRow,
      extraData: {
        extension_minutes: storedMinutes,
        request_key: requestKey,
        generation,
        collection_generation: generation,
        rfq_reference: result.rfq_number || result.rfq_id,
        previous_deadline: previousDeadlineIso,
        collection_deadline: collectionDeadlineIso,
        new_deadline: collectionDeadlineIso,
        collection_original_deadline: originalDeadlineIso,
        original_deadline: originalDeadlineIso,
        collection_extended_count: extendedCount,
        extension_count: extendedCount,
        replay: false,
      },
    });
  } catch {
    // Extension committed; event is best-effort and deduped by stable eventId.
  }

  return j({
    status: "success",
    outcome: "extended",
    replay: Boolean(result.replay),
    request_key: requestKey,
    rfq_id: result.rfq_id,
    rfq_number: result.rfq_number,
    status_value: result.status,
    previous_deadline: previousDeadlineIso,
    collection_deadline: collectionDeadlineIso,
    collection_original_deadline: originalDeadlineIso,
    collection_extended_count: extendedCount,
    extension_count: extendedCount,
    extension_minutes: storedMinutes,
    generation,
    scheduled_checkpoints: scheduled,
    ...(scheduleWarning ? { warning: scheduleWarning } : {}),
  });
}

export async function handleDigestStatus(req: NextRequest, rfqRef: string) {
  // Production BFF for GET /api/v1/integrations/rfqs/{ref}/digest-status.
  // Mirrors the FastAPI read endpoint: integration API-key auth + organization
  // isolation, read-only, and never reports an undelivered checkpoint as delivered.
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  return digestStatusForOrg(auth.orgId, rfqRef);
}

export async function digestStatusForOrg(orgId: string, rfqRef: string) {
  const ref = String(rfqRef || "").trim();
  if (!ref) return errResp(422, "RFQ reference is required.");

  const rfq = await sqlOne<any>(
    `select id, rfq_number, org_id, status, collection_deadline, collection_original_deadline,
            collection_extended_count, collection_generation
       from rfqs
      where org_id = $1 and (id = $2 or rfq_number = $2)`,
    [orgId, ref]
  );
  // Cross-organization and missing RFQs are intentionally indistinguishable (404).
  if (!rfq) return errResp(404, "RFQ not found");

  const rfqId = String(rfq.id);
  const generation = Number(rfq.collection_generation || 1);
  const isoOr = (v: any) => (v ? iso(v) : null);

  const checkpoints = await sql<any>(
    `select stage, generation, sequence, status, scheduled_for, delivered_at, event_id, job_id,
            cumulative_count, new_count, revised_count, last_quote_created_at, last_quote_id, last_error
       from rfq_digest_checkpoints
      where rfq_id = $1
      order by generation asc, sequence asc, stage asc`,
    [rfqId]
  );
  // NOTE: webhook_scheduled_jobs.attempts/last_error arrive with migration 0035 and may
  // not be deployed to the live TS/PG schema yet, so the production read path selects
  // only pre-existing job columns. Checkpoint retry/error fields (0029) are included.
  const jobs = await sql<any>(
    `select id, event_type, status, scheduled_for, dispatched_at, delivery_ids_json
       from webhook_scheduled_jobs
      where rfq_id = $1
      order by scheduled_for asc`,
    [rfqId]
  );

  const extensions = await sql<any>(
    `select generation, previous_deadline, new_deadline, created_at
       from rfq_collection_extensions where org_id = $1 and rfq_id = $2 order by generation`,
    [orgId, rfqId]
  );
  const cps = checkpoints || [];
  const delivered = cps.filter(
    (c: any) => String(c.status || "").toLowerCase() === "delivered" || c.delivered_at
  );
  const withTs = delivered.filter((c: any) => c.delivered_at);
  const lastCp = withTs.length
    ? withTs.reduce((a: any, b: any) =>
        new Date(b.delivered_at).getTime() > new Date(a.delivered_at).getTime() ? b : a
      )
    : delivered[0] || null;

  return j({
    status: "success",
    rfq_id: rfqId,
    rfq_number: rfq.rfq_number,
    generation,
    collection_deadline: isoOr(rfq.collection_deadline),
    collection_original_deadline: isoOr(rfq.collection_original_deadline),
    extension_count: Number(rfq.collection_extended_count || 0),
    extensions,
    server_time: new Date().toISOString(),
    rfq_status: rfq.status,
    last_successful_digest: lastCp ? isoOr(lastCp.delivered_at) : null,
    current_generation_checkpoints: cps.filter(
      (c: any) => Number(c.generation || 1) === generation
    ).length,
    checkpoints: cps.map((c: any) => ({
      stage: c.stage,
      generation: Number(c.generation || 1),
      sequence: Number(c.sequence || 0),
      status: c.status,
      scheduled_for: isoOr(c.scheduled_for),
      delivered_at: isoOr(c.delivered_at),
      event_id: c.event_id,
      job_id: c.job_id,
      cumulative_count: Number(c.cumulative_count || 0),
      new_count: Number(c.new_count || 0),
      revised_count: c.revised_count == null ? null : Number(c.revised_count),
      last_quote_created_at: isoOr(c.last_quote_created_at),
      last_quote_id: c.last_quote_id,
      last_error: c.last_error ?? null,
    })),
    scheduled_jobs: (jobs || []).map((job: any) => ({
      id: job.id,
      event_type: job.event_type,
      status: job.status,
      scheduled_for: isoOr(job.scheduled_for),
      dispatched_at: isoOr(job.dispatched_at),
      delivery_ids_json: job.delivery_ids_json ?? null,
    })),
  });
}

export async function handleIntegrationSelectQuotation(req: NextRequest, rfqRef: string, body: any) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { cred, orgId } = auth;

  const idemKey = String(req.headers.get("idempotency-key") || "").trim();
  if (idemKey.length > 128) return errResp(422, "Idempotency-Key exceeds 128 characters.");
  const requestHash = crypto
    .createHash("sha256")
    .update(JSON.stringify(canonicalSortJson({ rfq: rfqRef, body })), "utf8")
    .digest("hex");

  if (idemKey) {
    const existingIdem = await sqlOne<any>(
      `select * from inbound_idempotency_records where integration_id = $1 and idempotency_key = $2`,
      [cred.integration_id, idemKey]
    );
    if (existingIdem) {
      if (existingIdem.request_hash !== requestHash) {
        return errResp(409, "Idempotency-Key reused with a different request payload.");
      }
      const stored = JSON.parse(existingIdem.response_body || "{}");
      return j({ detail: "Duplicate idempotency key; returning the existing selection.", duplicate: true, ...stored }, 200);
    }
  }

  const rfq = await sqlOne<any>(
    `select * from rfqs where org_id = $1 and (id = $2 or rfq_number = $2)`,
    [orgId, rfqRef]
  );
  if (!rfq) return errResp(404, "RFQ not found");

  const quoteRef = String(
    body?.quotation_reference || body?.quote_reference || body?.quotation_id || body?.quote_id || body?.quote_number || ""
  ).trim();
  if (!quoteRef) return errResp(422, "quotation_reference (quote number or quote id) is required.");

  const quote = await sqlOne<any>(
    `select * from quotes where (id = $1 or quote_number = $1) and rfq_id = $2`,
    [quoteRef, rfq.id]
  );
  if (!quote) return errResp(404, "Quotation not found for this RFQ.");

  const existingPo = await sqlOne<any>(
    `select id, po_number, status from purchase_orders
     where org_id = $1 and (quote_id = $2 or (rfq_id = $3 and lower(status) <> 'cancelled'))
     order by created_at asc limit 1`,
    [orgId, quote.id, rfq.id]
  );
  if (existingPo) {
    return j(
      {
        detail: "A Purchase Order already exists for this RFQ or quotation.",
        status: "already_awarded",
        po_id: existingPo.id,
        po_number: existingPo.po_number,
        po_status: existingPo.status,
        nanjil_rfq_id: rfq.rfq_number,
        quotation_reference: quote.quote_number,
      },
      409
    );
  }

  let actorUserId = cred.created_by ? String(cred.created_by) : "";
  if (actorUserId) {
    const actor = await sqlOne<any>(
      `select id from users where id = $1 and org_id = $2 and is_active = true`,
      [actorUserId, orgId]
    );
    if (!actor) actorUserId = "";
  }
  if (!actorUserId) {
    const fallback = await sqlOne<any>(
      `select id from users where org_id = $1 and is_active = true order by created_at asc limit 1`,
      [orgId]
    );
    actorUserId = fallback?.id ? String(fallback.id) : "";
  }
  if (!actorUserId) return errResp(422, "No active user account exists in the builder organisation.");

  let awarded: any;
  try {
    awarded = await awardQuoteCore({
      quoteId: quote.id,
      actorUserId,
      actorOrgId: orgId,
      isAdmin: false,
      notes: body?.notes ? String(body.notes) : null,
      creditFirstApproval: false,
    });
  } catch (error: any) {
    if (error instanceof PurchaseAwardError) return errResp(error.status, error.message);
    throw error;
  }

  const respPayload = {
    ...awarded,
    rfq_id: rfq.id,
    nanjil_rfq_id: rfq.rfq_number,
    quotation_reference: quote.quote_number,
    quotation_id: quote.id,
    vendor_id: quote.vendor_id,
    requires_manual_approval: awarded.po_status === "pending_approval",
  };

  if (idemKey) {
    await sql(
      `insert into inbound_idempotency_records
        (id, integration_id, org_id, idempotency_key, request_hash, requirement_id, rfq_id, response_status, response_body, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, 200, $8, now(), now())`,
      [newId("iir"), cred.integration_id, orgId, idemKey, requestHash, rfq.requirement_id, rfq.id, JSON.stringify(respPayload)]
    );
  }

  await auditIntegration("INTEGRATION_QUOTATION_SELECTED", "purchase_order", awarded.po_id, {
    orgId,
    userId: actorUserId,
    details: {
      rfq_number: rfq.rfq_number,
      quote_number: quote.quote_number,
      po_number: awarded.po_number,
      po_status: awarded.po_status,
      required_approvals: awarded.required_approvals,
      source: "builder_api",
    },
  });

  try {
    const poRow = await sqlOne<any>(`select * from purchase_orders where id = $1`, [awarded.po_id]);
    const reqRow = rfq.requirement_id
      ? await sqlOne<any>(`select * from requirements where id = $1`, [rfq.requirement_id])
      : null;
    if (poRow) {
      await emitIntegrationEventBestEffort({
        orgId,
        eventType: "purchase_order.created",
        entityType: "purchase_order",
        entityId: poRow.id,
        rfq,
        reqRow,
        po: poRow,
      });
    }
  } catch {
    // Outbound integration events are best-effort and must never block a selection.
  }

  return j(respPayload, 200);
}

export async function handleIntegrationListPurchaseOrders(req: NextRequest) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;
  const pos = await sql<any>(
    `select po.id, po.po_number, po.rfq_id, po.status, po.total_paise, po.expected_delivery_date, po.created_at,
            rfq.rfq_number, v.name as vendor_name
     from purchase_orders po
     left join rfqs rfq on rfq.id = po.rfq_id
     left join vendors v on v.id = po.vendor_id
     where po.org_id = $1
     order by po.created_at desc`,
    [orgId]
  );
  return j({
    purchase_orders: (pos || []).map((po: any) => ({
      po_id: po.id,
      po_number: po.po_number,
      rfq_id: po.rfq_id,
      nanjil_rfq_id: po.rfq_number || null,
      status: po.status,
      vendor_name: po.vendor_name || "Supplier",
      total_paise: num(po.total_paise),
      expected_delivery_date: po.expected_delivery_date ? String(po.expected_delivery_date).slice(0, 10) : null,
      created_at: iso(po.created_at),
    })),
  });
}

export async function handleIntegrationGetPurchaseOrder(req: NextRequest, poRef: string) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;
  const po = await sqlOne<any>(
    `select po.*, rfq.rfq_number, v.name as vendor_name
     from purchase_orders po
     left join rfqs rfq on rfq.id = po.rfq_id
     left join vendors v on v.id = po.vendor_id
     where po.org_id = $1 and (po.id = $2 or po.po_number = $2)`,
    [orgId, poRef]
  );
  if (!po) return errResp(404, "Purchase order not found");
  const items = await sql<any>(
    `select * from purchase_order_items where purchase_order_id = $1 order by id`,
    [po.id]
  );
  return j({
    po_id: po.id,
    po_number: po.po_number,
    rfq_id: po.rfq_id,
    nanjil_rfq_id: po.rfq_number || null,
    status: po.status,
    vendor_name: po.vendor_name || "Supplier",
    total_paise: num(po.total_paise),
    delivery_address: po.delivery_address || "",
    expected_delivery_date: po.expected_delivery_date ? String(po.expected_delivery_date).slice(0, 10) : null,
    pdf_url: `/api/v1/integrations/purchase-orders/${po.id}/pdf`,
    items: (items || []).map((it: any) => ({
      material_name: it.material_name,
      quantity: num(it.quantity),
      unit: it.unit,
      unit_price_paise: num(it.unit_price_paise),
      tax_rate_bps: num(it.tax_rate_bps),
      tax_paise: num(it.tax_paise),
      total_paise: num(it.total_paise),
    })),
  });
}

export async function handleIntegrationGetPurchaseOrderPdf(req: NextRequest, poRef: string) {
  const auth = await authenticateIntegrationRequest(req);
  if (auth instanceof Response) return auth;
  const { orgId } = auth;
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
     where po.org_id = $1 and (po.id = $2 or po.po_number = $2)`,
    [orgId, poRef]
  );
  if (!po) return errResp(404, "Purchase order not found");
  const items = await sql<any>(
    `select * from purchase_order_items where purchase_order_id = $1 order by id`,
    [po.id]
  );
  const pdfBuffer = buildPurchaseOrderPdf({
    po_number: po.po_number,
    status: po.status,
    issued_date: (iso(po.created_at) || new Date().toISOString()).split("T")[0],
    delivery_date: po.delivery_date ? String(iso(po.delivery_date) || po.delivery_date).split("T")[0] : (po.expected_delivery_date ? String(po.expected_delivery_date).slice(0,10) : null),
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
    items: (items || []).map((it: any) => ({
      material_name: it.material_name,
      quantity: num(it.quantity),
      unit: it.unit,
      unit_price_paise: num(it.unit_price_paise),
      tax_rate_bps: num(it.tax_rate_bps),
      tax_paise: num(it.tax_paise),
      total_paise: num(it.total_paise),
    })),
  });
  return new Response(new Uint8Array(pdfBuffer), {
    status: 200,
    headers: {
      "Content-Type": "application/pdf",
      "Content-Disposition": `attachment; filename="${po.po_number}.pdf"`,
      "Cache-Control": "private, no-store",
    },
  });
}
