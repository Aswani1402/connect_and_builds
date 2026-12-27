import { iso, money, num, sql } from "@/lib/neon";

/**
 * Public (unauthenticated) vendor serialization.
 *
 * Every public vendor response is built from these allowlists so internal
 * columns (org_id, claim metadata, verification records, consent, review
 * notes, source URLs) can never reach anonymous callers, even when a query
 * selects `v.*`.
 */

export function maskVendorPhone(phone: unknown): string {
  return String(phone ?? "").trim();
}

export function isPublicVendorRow(row: any): boolean {
  return Boolean(row?.is_active) && Boolean(row?.is_public_directory);
}

// Both forms of contact proof are bound to the vendor's current phone number.
export const VENDOR_PHONE_OTP_PREFIX = "vendor_verify:";
const CURRENT_PHONE_DIGITS = "regexp_replace(coalesce(v.phone,''), '[^0-9]','','g')";
const BUILDER_PHONE_MATCH = `vpc.vendor_id = v.id and vpc.status = 'confirmed' and vpc.invalidated_at is null
    and vpc.confirmed_after_call = true
    and length(right(regexp_replace(coalesce(vpc.phone_normalized,''), '[^0-9]','','g'),10)) = 10
    and right(regexp_replace(coalesce(vpc.phone_normalized,''), '[^0-9]','','g'),10)
      = right(${CURRENT_PHONE_DIGITS},10)`;
export const VENDOR_BUILDER_VERIFIED_SQL = `exists (
  select 1 from vendor_phone_confirmations vpc where ${BUILDER_PHONE_MATCH}
)`;
export const VENDOR_BUILDER_CONFIRMED_AT_SQL = `(
  select max(vpc.created_at) from vendor_phone_confirmations vpc where ${BUILDER_PHONE_MATCH}
)`;
export const VENDOR_SELF_VERIFIED_SQL = `exists (
  select 1 from whatsapp_otps wot
  where wot.purpose = '${VENDOR_PHONE_OTP_PREFIX}' || v.id
    and wot.delivery_status = 'verified' and wot.consumed_at is not null
    and wot.provider_message_id is not null and wot.provider_message_id not like 'wamid.mock.%'
    and wot.phone = '+91' || right(${CURRENT_PHONE_DIGITS},10)
    and ${CURRENT_PHONE_DIGITS} ~ '^(0091|91|0)?[6-9][0-9]{9}$'
)`;

/** Fetch contact evidence for a matched set in one query without exposing OTPs or private notes. */
export async function loadVendorContactProofs(vendorIds: string[]) {
  const ids = [...new Set(vendorIds)];
  if (!ids.length) return [];
  const placeholders = ids.map((_, i) => '$' + (i + 1)).join(',');
  return sql<any>(`select v.id, ${VENDOR_BUILDER_VERIFIED_SQL} as phone_confirmed_by_builder,
    ${VENDOR_SELF_VERIFIED_SQL} as phone_confirmed_by_vendor, v.phone
    from vendors v where v.id in (${placeholders})`, ids);
}

function hasPhoneConfirmedBadge(row: any): boolean {
  // Never infer shared verification from a favourite or a stale/partial contact record.
  return row.phone_confirmed_by_builder === true;
}

/** Fields allowed on a public vendor card (directory listing / detail header). */
export function serializePublicVendor(row: any) {
  const businessVerified = Boolean(row.is_verified) || String(row.verification_status || "") === "verified";
  const phoneConfirmed = hasPhoneConfirmedBadge(row);
  return {
    id: row.id,
    name: row.name,
    address: row.address ?? null,
    town: row.town ?? null,
    pincode: row.pincode ?? null,
    district: row.district ?? null,
    state: row.state ?? null,
    products_summary: row.products_summary ?? null,
    description: row.description ?? null,
    logo_url: row.logo_url ?? null,
    whatsapp_number: row.whatsapp_number ?? null,
    is_verified: businessVerified,
    business_verified: businessVerified,
    phone_confirmed_by_builder: phoneConfirmed,
    phone_confirmed_by_vendor: (row.phone_confirmed_by_vendor === true),
    display_verified: businessVerified || phoneConfirmed || (row.phone_confirmed_by_vendor === true),
    phone_confirmed_at: row.phone_confirmed_at || null,
    phone: maskVendorPhone(row.phone),
  };
}

/** Fields allowed on a public vendor match result (material/service/requirement matching). */
export function serializePublicVendorMatch(row: any) {
  const verification = serializePublicVendor(row);
  return {
    vendor_id: row.id,
    name: row.name,
    town: row.town ?? null,
    district: row.district ?? null,
    state: row.state ?? null,
    pincode: row.pincode ?? null,
    products_summary: row.products_summary ?? null,
    description: row.description ?? null,
    logo_url: row.logo_url ?? null,
    is_verified: Boolean(row.is_verified),
    business_verified: verification.business_verified,
    phone_confirmed_by_builder: verification.phone_confirmed_by_builder,
    phone_confirmed_by_vendor: verification.phone_confirmed_by_vendor,
    display_verified: verification.display_verified,
    phone_masked: maskVendorPhone(row.phone),
  };
}

export function serializePublicMaterialMapping(row: any) {
  return {
    material_id: row.material_id,
    material_code: row.material_code ?? null,
    material_name: row.material_name ?? null,
    unit: row.vendor_unit ?? null,
  };
}

export function serializePublicServiceMapping(row: any) {
  return {
    service_id: row.service_id,
    service_code: row.service_code ?? null,
    service_name: row.service_name ?? null,
    pricing_unit: row.service_unit ?? null,
  };
}

export function serializePublicVendorDetail(
  row: any,
  extras: { categories?: any[]; materialMappings?: any[]; serviceMappings?: any[] } = {}
) {
  return {
    ...serializePublicVendor(row),
    categories: (extras.categories || []).map((c: any) => ({
      category: c.category_name,
      subcategory: c.subcategory_name,
    })),
    material_mappings: (extras.materialMappings || []).map(serializePublicMaterialMapping),
    service_mappings: (extras.serviceMappings || []).map(serializePublicServiceMapping),
  };
}

function parsePublicListingLocations(raw: any): string[] {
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

/** Public product listing: review internals and import provenance are stripped. */
export function serializePublicProductListing(r: any) {
  const paise =
    r.unit_price_paise !== null && r.unit_price_paise !== undefined ? num(r.unit_price_paise) : null;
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
    delivery_locations: parsePublicListingLocations(r.delivery_locations),
    listing_status: r.listing_status,
    is_active: Boolean(r.is_active),
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
}
