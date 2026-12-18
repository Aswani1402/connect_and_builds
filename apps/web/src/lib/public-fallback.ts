import catalogueJson from "../data/catalogue.json";
import vendorsJson from "../data/vendors.json";
import servicesJson from "../data/services.json";
import serviceCategoriesJson from "../data/service-categories.json";
import { num } from "@/lib/neon";

/**
 * Read-only bundled directory used only when the deployment database is not
 * configured or a read-only public query fails. Authenticated and mutating
 * routes never use this fallback.
 */

type AnyRecord = Record<string, any>;

const catalogue: AnyRecord = catalogueJson as AnyRecord;
const categories: AnyRecord[] = Array.isArray(catalogue.categories) ? catalogue.categories : [];
const subcategories: AnyRecord[] = Array.isArray(catalogue.subcategories)
  ? catalogue.subcategories
  : [];
const materials: AnyRecord[] = Array.isArray(catalogue.materials) ? catalogue.materials : [];
const vendors: AnyRecord[] = Array.isArray((vendorsJson as AnyRecord).vendors)
  ? (vendorsJson as AnyRecord).vendors
  : [];
const services: AnyRecord[] = Array.isArray(servicesJson) ? (servicesJson as AnyRecord[]) : [];
const serviceCategories: AnyRecord[] = Array.isArray(serviceCategoriesJson)
  ? (serviceCategoriesJson as AnyRecord[])
  : [];

const categoryById = new Map(categories.map((c) => [String(c.id), c]));
const subcategoryById = new Map(subcategories.map((s) => [String(s.id), s]));
const serviceCategoryById = new Map(serviceCategories.map((c) => [String(c.id), c]));

function includesTerm(value: unknown, term: string) {
  return String(value ?? "").toLowerCase().includes(term);
}

function paginate<T>(items: T[], page: number, limit: number) {
  const start = (page - 1) * limit;
  return {
    items: items.slice(start, start + limit),
    total: items.length,
    page,
    limit,
    pages: Math.max(1, Math.ceil(items.length / limit)),
  };
}

function maskPhone(phone: unknown, _verified: boolean) {
  return String(phone || "");
}

function serializeMaterial(material: AnyRecord) {
  const category = categoryById.get(String(material.category_id));
  const subcategory = subcategoryById.get(String(material.subcategory_id));
  return {
    id: material.id,
    material_code: material.material_code || null,
    name: material.name,
    category_id: material.category_id,
    subcategory_id: material.subcategory_id,
    category_name: category?.name || null,
    subcategory_name: subcategory?.name || null,
    unit: material.unit || "Unit",
    spec: material.spec || null,
    grade_variant: material.grade_variant || null,
    aliases: Array.isArray(material.aliases) ? material.aliases : [],
  };
}

export function fallbackCategories() {
  return categories
    .map((category) => {
      const categoryMaterials = materials.filter(
        (material) => String(material.category_id) === String(category.id)
      );
      return {
        id: category.id,
        name: category.name,
        slug: category.slug || null,
        material_count: categoryMaterials.length,
        subcategory_count: subcategories.filter(
          (subcategory) => String(subcategory.category_id) === String(category.id)
        ).length,
      };
    })
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));
}

export function fallbackCategorySubcategories(categoryRef: string) {
  const category =
    categoryById.get(String(categoryRef)) ||
    categories.find((c) => String(c.slug) === String(categoryRef));
  if (!category) return null;

  const rows = subcategories
    .filter((subcategory) => String(subcategory.category_id) === String(category.id))
    .map((subcategory) => ({
      id: subcategory.id,
      name: subcategory.name,
      slug: subcategory.slug || null,
      material_count: materials.filter(
        (material) => String(material.subcategory_id) === String(subcategory.id)
      ).length,
    }))
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  return {
    category: { id: category.id, name: category.name, slug: category.slug || null },
    subcategories: rows,
  };
}

export function fallbackMaterials(params: URLSearchParams) {
  const q = (params.get("q") || "").trim().toLowerCase();
  const categoryId = (params.get("category_id") || "").trim();
  const subcategoryId = (params.get("subcategory_id") || "").trim();
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));
  const limit = Math.min(200, Math.max(1, parseInt(params.get("limit") || "30", 10)));

  const filtered = materials.filter((material) => {
    if (categoryId && String(material.category_id) !== categoryId) return false;
    if (subcategoryId && String(material.subcategory_id) !== subcategoryId) return false;
    if (!q) return true;
    const aliases = Array.isArray(material.aliases) ? material.aliases.join(" ") : "";
    return [material.name, material.spec, material.material_code, material.grade_variant, aliases].some(
      (value) => includesTerm(value, q)
    );
  });

  return paginate(filtered.map(serializeMaterial), page, limit);
}

export function fallbackMaterialDetail(materialRef: string) {
  const material =
    materials.find((item) => String(item.id) === String(materialRef)) ||
    materials.find((item) => String(item.material_code || "") === String(materialRef));
  if (!material) return null;
  return {
    ...serializeMaterial(material),
    category: {
      id: material.category_id,
      name: categoryById.get(String(material.category_id))?.name || null,
    },
    subcategory: {
      id: material.subcategory_id,
      name: subcategoryById.get(String(material.subcategory_id))?.name || null,
    },
  };
}

function serializeVendor(vendor: AnyRecord) {
  return {
    id: vendor.id,
    name: vendor.name,
    phone: maskPhone(vendor.phone, Boolean(vendor.is_verified)),
    contact_person: vendor.contact_person || null,
    address: vendor.address || null,
    town: vendor.town || null,
    pincode: vendor.pincode || null,
    district: vendor.district || null,
    state: vendor.state || null,
    products_summary: vendor.products_summary || null,
    is_verified: Boolean(vendor.is_verified),
    verification_status: vendor.verification_status || "unverified",
    whatsapp_opt_in: Boolean(vendor.whatsapp_opt_in),
    lead_origin: vendor.lead_origin || "bundled_directory",
    duplicate_review_status: vendor.duplicate_review_status || "clear",
  };
}

export function fallbackVendors(params: URLSearchParams) {
  const q = (params.get("q") || "").trim().toLowerCase();
  const town = (params.get("town") || "").trim().toLowerCase();
  const verifiedOnly = params.get("verified_only") === "true";
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));
  const limit = Math.min(100, Math.max(1, parseInt(params.get("limit") || "50", 10)));

  const filtered = vendors
    .filter((vendor) => {
      if (verifiedOnly && !vendor.is_verified) return false;
      if (town && !includesTerm(vendor.town, town)) return false;
      if (!q) return true;
      return [vendor.name, vendor.address, vendor.products_summary].some((value) =>
        includesTerm(value, q)
      );
    })
    .sort((a, b) => Number(Boolean(b.is_verified)) - Number(Boolean(a.is_verified)) || String(a.name).localeCompare(String(b.name)));

  return paginate(filtered.map(serializeVendor), page, limit);
}

export function fallbackVendorDetail(vendorId: string) {
  const vendor = vendors.find((item) => String(item.id) === String(vendorId));
  if (!vendor) return null;
  return {
    ...serializeVendor(vendor),
    org_id: null,
    source_url: vendor.source_url || null,
    is_active: true,
    claimed_by_user_id: null,
    claimed_at: null,
    latest_verification: null,
    categories: [],
    material_mappings: [],
    service_mappings: [],
  };
}

export function fallbackServiceCategories() {
  return serviceCategories
    .map((category) => ({
      id: category.id,
      name: category.name,
      slug: category.slug || null,
      description: category.description || null,
      sort_order: num(category.sort_order),
      services_count: services.filter(
        (service) => String(service.service_category_id) === String(category.id)
      ).length,
      verified_providers_count: 0,
      mapped_providers_count: 0,
    }))
    .sort((a, b) => a.sort_order - b.sort_order || String(a.name).localeCompare(String(b.name)));
}

function serializeService(service: AnyRecord) {
  const category = serviceCategoryById.get(String(service.service_category_id));
  return {
    id: service.id,
    service_code: service.service_code || null,
    service_category_id: service.service_category_id,
    category_name: service.service_category_name || category?.name || "Services",
    name: service.name,
    slug: service.slug || null,
    provider_type: service.provider_type || "service_provider",
    description: service.description || null,
    pricing_unit: service.pricing_unit || "Job",
    rfq_details_prompt: service.rfq_details_prompt || null,
    mapped_providers_count: 0,
  };
}

export function fallbackServices(params: URLSearchParams) {
  const q = (params.get("q") || "").trim().toLowerCase();
  const categoryId = (params.get("category_id") || "").trim();
  const providerType = (params.get("provider_type") || "").trim();
  const page = Math.max(1, parseInt(params.get("page") || "1", 10));
  const limit = Math.min(200, Math.max(1, parseInt(params.get("limit") || "50", 10)));

  const filtered = services
    .filter((service) => {
      if (categoryId && String(service.service_category_id) !== categoryId) return false;
      if (providerType && String(service.provider_type) !== providerType) return false;
      if (!q) return true;
      return [service.name, service.description, service.service_code].some((value) =>
        includesTerm(value, q)
      );
    })
    .sort((a, b) => String(a.name).localeCompare(String(b.name)));

  return paginate(filtered.map(serializeService), page, limit);
}

export function fallbackServiceDetail(serviceRef: string) {
  const service =
    services.find((item) => String(item.id) === String(serviceRef)) ||
    services.find((item) => String(item.service_code || "") === String(serviceRef)) ||
    services.find((item) => String(item.slug || "") === String(serviceRef));
  if (!service) return null;
  const category = serviceCategoryById.get(String(service.service_category_id));
  return {
    ...serializeService(service),
    category: category
      ? { id: category.id, name: category.name, slug: category.slug || null }
      : null,
  };
}
