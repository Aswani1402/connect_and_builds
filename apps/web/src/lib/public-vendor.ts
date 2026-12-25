import { iso, money, num } from "@/lib/neon";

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

function normalizePhone(raw: unknown): string {
  return String(raw ?? "").replace(/[^0-9]/g, "").slice(-10);
}

function hasPhoneConfirmedBadge(row: any): boolean {
  if (typeof row.phone_confirmed_by_builder === "boolean") return row.phone_confirmed_by_builder;
  const current = normalizePhone(row.phone);
  const confirmed = normalizePhone(row.confirmed_phone_normalized || row.confirmed_phone);
  return Boolean(row.phone_confirmed_at && current && confirmed && current === confirmed && String(row.phone_confirmed_status || "") === "confirmed");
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
    phone_confirmed_by_vendor: Boolean(row.phone_confirmed_by_vendor),
    display_verified: businessVerified || phoneConfirmed || Boolean(row.phone_confirmed_by_vendor),
    phone_confirmed_at: row.phone_confirmed_at || null,
    phone: maskVendorPhone(row.phone),
  };
}

/** Fields allowed on a public vendor match result (material/service/requirement matching). */
export function serializePublicVendorMatch(row: any) {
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
    display_verified: serializePublicVendor(row).display_verified,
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
