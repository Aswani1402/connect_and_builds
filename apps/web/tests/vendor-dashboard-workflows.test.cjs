const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const WEB_ROOT = path.resolve(__dirname, "..");
const read = (...parts) => fs.readFileSync(path.join(WEB_ROOT, ...parts), "utf8");

const authPage = read("src", "app", "auth", "page.tsx");
const portalPage = read("src", "app", "portal", "vendor", "page.tsx");
const vendorDetail = read("src", "app", "vendors", "[id]", "page.tsx");
const vendorsPage = read("src", "app", "vendors", "page.tsx");
const publicVendor = read("src", "lib", "public-vendor.ts");
const route = read("src", "app", "api", "v1", "[...path]", "route.ts");
const registerRoute = read("src", "app", "api", "v1", "auth", "register", "route.ts");
const procurementHistoryRoute = read("src", "app", "api", "v1", "procurement", "history", "route.ts");

describe("vendor self-registration UI", () => {
  it("collects every required vendor business field", () => {
    for (const token of [
      "Business / Store Name",
      "Contact Person",
      "Business Phone",
      "WhatsApp Number",
      "District",
      "Town / City",
      "Pincode",
      "Business Address",
      "GSTIN (optional)",
      "Business Description",
      "Business Logo (optional, max 1 MB)",
    ]) {
      assert.ok(authPage.includes(token), `missing registration field: ${token}`);
    }
  });

  it("validates vendor phone, WhatsApp, PIN, GSTIN and logo before submit", () => {
    assert.match(authPage, /business phone number \(10-15 digits\)/);
    assert.match(authPage, /WhatsApp number \(10-15 digits\)/);
    assert.match(authPage, /PIN code must be 6 digits/);
    assert.match(authPage, /Enter a valid 15-character GSTIN, or leave blank/);
    assert.match(authPage, /handleVendorLogoFile/);
    assert.match(authPage, /startsWith\('image\/'\)/);
    assert.match(authPage, /1024 \* 1024/);
    assert.match(authPage, /Logo must be an image file \(PNG, JPG, SVG or WebP\)/);
    assert.match(authPage, /errors\.whatsappNumber/);
    assert.match(authPage, /errors\.vendorLogoUrl/);
  });

  it("submits contact person, business phone, WhatsApp, GST, description and logo", () => {
    assert.match(authPage, /payload\.contact_person = blankVendor\(contactPerson\)/);
    assert.match(authPage, /payload\.business_phone = blankVendor\(businessPhone\)/);
    assert.match(authPage, /payload\.whatsapp_number = blankVendor\(whatsappNumber\)/);
    assert.match(authPage, /payload\.district = blankVendor\(district\)/);
    assert.match(authPage, /payload\.state = blankVendor\(state\)/);
    assert.match(authPage, /payload\.gstin = vendorGstin/);
    assert.match(authPage, /payload\.description = blankVendor\(vendorDescription\)/);
    assert.match(authPage, /payload\.logo_url = blankVendor\(vendorLogoUrl\)/);
  });
});

describe("vendor dashboard profile, verification and states", () => {
  it("loads and saves persistent profile fields including logo, description and GSTIN", () => {
    assert.match(portalPage, /v\.description \|\| v\.products_summary/);
    assert.match(portalPage, /v\.logo_url \|\| v\.logo/);
    assert.match(portalPage, /v\.latest_verification/);
    assert.match(portalPage, /whatsapp_number: storeData\.whatsapp_number/);
    assert.match(portalPage, /district: storeData\.district/);
    assert.match(portalPage, /gstin: storeData\.gstin/);
    assert.match(portalPage, /description: storeData\.description/);
    assert.match(portalPage, /logo_url: storeData\.logo_url/);
    assert.match(portalPage, /Store profile and catalog details saved successfully\./);
    assert.match(portalPage, /Could not save store profile/);
  });

  it("shows inline success/error states and logo preview controls", () => {
    assert.match(portalPage, /role="status"[\s\S]{0,200}\{storeSaveMessage\}/);
    assert.match(portalPage, /role="alert"[\s\S]{0,200}\{storeSaveError\}/);
    assert.match(portalPage, /handleStoreLogoFile/);
    assert.match(portalPage, /Logo image must be 1 MB or smaller/);
    assert.match(portalPage, /alt="Store logo"/);
    assert.match(portalPage, /Remove Logo|Remove logo/);
  });

  it("supports verification document submission and displays reviewer/rejection status", () => {
    assert.match(portalPage, /handleSubmitVerification/);
    assert.match(portalPage, /fetchApi\(`\/vendors\/\$\{storeData\.id\}\/verification`/);
    assert.match(portalPage, /Verification documents submitted\. Admin review is pending\./);
    assert.match(portalPage, /storeData\.latest_verification\.status/);
    assert.match(portalPage, /storeData\.latest_verification\.rejection_reason/);
    assert.match(portalPage, /storeData\.latest_verification\.reviewer_notes/);
    assert.match(portalPage, /Submit Verification Documents/);
  });

  it("keeps dashboard navigation, loading and empty states", () => {
    for (const tab of ["rfqs", "products", "services", "store", "quotes", "orders", "whatsapp"]) {
      assert.match(portalPage, new RegExp(`activeTab === "${tab}"`));
    }
    assert.match(portalPage, /Loading marketplace RFQs/);
    assert.match(portalPage, /No quotations submitted yet/);
    assert.match(portalPage, /No Purchase Orders issued to your store yet/);
  });
});

describe("public vendor business contact information", () => {
  it("renders clickable telephone links with the vendor's actual public phone", () => {
    assert.match(vendorDetail, /function telHref\(phone: unknown\)/);
    assert.match(vendorDetail, /return digits \? `tel:\$\{digits\}` : ""/);
    assert.match(vendorDetail, /href=\{telHref\(vendor\.phone\)\}/);
    assert.match(vendorDetail, /\{vendor\.phone\}/);
    assert.match(vendorDetail, /Public Business Phone/);
    assert.match(vendorsPage, /href=\{`tel:\$\{String\(v\.phone\)\.replace/);
  });

  it("renders logo, description, mapped materials and mapped services", () => {
    assert.match(vendorDetail, /vendor\.logo_url/);
    assert.match(vendorDetail, /vendor\.description \|\| vendor\.products_summary/);
    assert.match(vendorDetail, /vendor\.mapped_materials \|\| vendor\.material_mappings/);
    assert.match(vendorDetail, /vendor\.mapped_services \|\| vendor\.service_mappings/);
    assert.match(vendorDetail, /m\.material_name \|\| m\.name/);
    assert.match(vendorDetail, /s\.service_name \|\| s\.name/);
    assert.match(vendorDetail, /vendor\.whatsapp_number/);
  });

  it("never leaks private contact snapshots or internals in public vendor serializers", () => {
    assert.equal(publicVendor.includes("contact_person"), false);
    assert.equal(publicVendor.includes("contact_name"), false);
    assert.equal(publicVendor.includes("contact_phone"), false);
    assert.match(publicVendor, /phone: maskVendorPhone\(row\.phone\)/);
    assert.match(publicVendor, /description: row\.description \?\? null/);
    assert.match(publicVendor, /logo_url: row\.logo_url \?\? null/);
    assert.match(publicVendor, /whatsapp_number: row\.whatsapp_number \?\? null/);
  });
});

describe("vendor BFF persistence, validation and ownership", () => {
  it("persists and validates the new vendor profile columns", () => {
    for (const field of [
      "district: \"district\"",
      "state: \"state\"",
      "gstin: \"gstin\"",
      "description: \"description\"",
      "logo_url: \"logo_url\"",
      "whatsapp_number: \"whatsapp_number\"",
    ]) {
      assert.ok(route.includes(field), `missing BFF editable column: ${field}`);
    }
    assert.match(route, /PIN code must be 6 digits/);
    assert.match(route, /Invalid GSTIN format/);
    assert.match(route, /Logo must be an http\(s\) URL or an uploaded image/);
    assert.match(route, /Valid WhatsApp number|valid WhatsApp number \(10-15 digits\)/);
    assert.match(route, /VENDOR_IDENTITY_CHANGE_REJECTED/);
    assert.match(route, /VENDOR_PROFILE_UPDATED/);
    assert.match(route, /Not authorized to update this vendor profile/);
    assert.match(route, /Only the owning supplier organisation or an administrator may submit verification documents/);
  });

  it("persists vendor registration fields and validates them in the Next registration route", () => {
    for (const column of ["gstin", "description", "logo_url", "whatsapp_number"]) {
      assert.ok(registerRoute.includes(column), `register route missing ${column}`);
    }
    assert.match(registerRoute, /contactPersonV/);
    assert.match(registerRoute, /businessPhoneV/);
    assert.match(registerRoute, /PIN code must be 6 digits/);
    assert.match(registerRoute, /Invalid GSTIN format/);
    assert.match(registerRoute, /Logo must be an http\(s\) URL or an uploaded image/);
  });

  it("exposes role-scoped procurement history and renders it in the vendor dashboard", () => {
    assert.match(route, /procurement\/purchase-orders/);
    assert.match(portalPage, /fetchApi\("\/procurement\/history\?limit=100"/);
    assert.match(portalPage, /Procurement History/);
    assert.match(portalPage, /Loading procurement history\.\.\./);
    assert.match(portalPage, /No procurement history yet/);
    assert.ok(portalPage.includes("loadProcurementHistory(storedToken)"));

    assert.match(procurementHistoryRoute, /export async function GET/);
    assert.match(procurementHistoryRoute, /getAuthUser\(request\)/);
    assert.match(procurementHistoryRoute, /Could not validate credentials/);
    assert.match(procurementHistoryRoute, /isVendor\(user\)/);
    assert.match(procurementHistoryRoute, /from vendors where org_id = \$1/);
    assert.ok(procurementHistoryRoute.includes("po.vendor_id = $${params.length}"));
    assert.ok(procurementHistoryRoute.includes("po.org_id = $${params.length}"));
    assert.match(procurementHistoryRoute, /scopedVendorId && vendorIdFilter !== scopedVendorId/);
    assert.match(procurementHistoryRoute, /purchase_order_events/);
    assert.match(procurementHistoryRoute, /purchase_order_delivery_events/);
    assert.match(procurementHistoryRoute, /goods_receipt_notes/);
    assert.match(procurementHistoryRoute, /po_invoices/);
    assert.match(procurementHistoryRoute, /po_payments/);
  });
});
