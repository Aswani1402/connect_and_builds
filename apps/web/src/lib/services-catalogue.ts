import { NextRequest, NextResponse } from "next/server";
import { num, sql, sqlOne } from "@/lib/neon";
import { loadVendorContactProofs, serializePublicVendorMatch } from "@/lib/public-vendor";
import {
  fallbackServiceCategories,
  fallbackServices,
} from "@/lib/public-fallback";
import { type SessionUser } from "@/lib/server-auth";

function j(data: any, status = 200) {
  return NextResponse.json(data, { status });
}

export async function listCategorySubcategories(catId: string) {
  const cat = await sqlOne<any>(
    `select id, name, slug from material_categories where id = $1 or slug = $1`,
    [catId]
  );
  if (!cat) return j({ detail: "Category not found" }, 404);

  const subcats = await sql<any>(
    `select s.id, s.name, s.slug, count(m.id)::int as material_count
     from material_subcategories s
     left join materials m on m.subcategory_id = s.id and m.is_active = true
     where s.category_id = $1
     group by s.id, s.name, s.slug
     order by s.name asc`,
    [cat.id]
  );

  return j({
    category: { id: cat.id, name: cat.name, slug: cat.slug },
    subcategories: subcats.map((s) => ({
      id: s.id,
      name: s.name,
      slug: s.slug,
      material_count: num(s.material_count),
    })),
  });
}

export async function listServiceCategories() {
  const cats = await sql<any>(
    `select id, name, slug, description, sort_order
     from service_categories
     where is_active = true
     order by sort_order asc, name asc`
  );
  if (cats.length === 0) {
    return j(fallbackServiceCategories());
  }
  const results: any[] = [];
  for (const c of cats) {
    const svcCountRow = await sqlOne<any>(
      `select count(*)::int as c from services where service_category_id = $1 and is_active = true`,
      [c.id]
    );
    const verifiedRow = await sqlOne<any>(
      `select count(distinct vsm.vendor_id)::int as c
       from vendor_services vsm
       join services s on s.id = vsm.service_id
       join vendors v on v.id = vsm.vendor_id
       where s.service_category_id = $1
         and s.is_active = true
         and vsm.is_active = true
         and vsm.mapping_status = 'verified'
         and v.is_active = true
         and v.is_public_directory = true
         and v.is_verified = true`,
      [c.id]
    );
    const mappedRow = await sqlOne<any>(
      `select count(distinct vsm.vendor_id)::int as c
       from vendor_services vsm
       join services s on s.id = vsm.service_id
       join vendors v on v.id = vsm.vendor_id
       where s.service_category_id = $1
         and s.is_active = true
         and vsm.is_active = true
         and v.is_active = true
         and v.is_public_directory = true`,
      [c.id]
    );
    results.push({
      id: c.id,
      name: c.name,
      slug: c.slug,
      description: c.description,
      sort_order: num(c.sort_order),
      services_count: num(svcCountRow?.c),
      verified_providers_count: num(verifiedRow?.c),
      mapped_providers_count: num(mappedRow?.c),
    });
  }
  return j(results);
}

export async function listServices(req: NextRequest) {
  const url = new URL(req.url);
  const q = (url.searchParams.get("q") || "").trim();
  const categoryId = (url.searchParams.get("category_id") || "").trim();
  const providerType = (url.searchParams.get("provider_type") || "").trim();
  const page = Math.max(1, parseInt(url.searchParams.get("page") || "1", 10));
  const limit = Math.min(200, Math.max(1, parseInt(url.searchParams.get("limit") || "50", 10)));

  const params: any[] = [];
  const where: string[] = ["s.is_active = true"];
  if (categoryId) {
    params.push(categoryId);
    where.push(`s.service_category_id = $${params.length}`);
  }
  if (providerType) {
    params.push(providerType);
    where.push(`s.provider_type = $${params.length}`);
  }
  if (q) {
    params.push(`%${q}%`);
    where.push(`(s.name ilike $${params.length} or coalesce(s.description, '') ilike $${params.length})`);
  }
  const whereSql = `where ${where.join(" and ")}`;

  const totalRow = await sqlOne<any>(`select count(*)::int as c from services s ${whereSql}`, params);
  const total = num(totalRow?.c);
  if (total === 0 && !q && !categoryId && !providerType) {
    const sourceRow = await sqlOne<any>(
      `select count(*)::int as c from services s where s.is_active = true`
    );
    if (num(sourceRow?.c) === 0) {
      console.warn("[services] services source is empty; using bundled public fallback");
      return j(fallbackServices(url.searchParams));
    }
  }

  const listParams = [...params, limit, (page - 1) * limit];
  const rows = await sql<any>(
    `select s.*, sc.name as category_name
     from services s
     left join service_categories sc on sc.id = s.service_category_id
     ${whereSql}
     order by s.service_code asc, s.name asc
     limit $${listParams.length - 1} offset $${listParams.length}`,
    listParams
  );

  const items: any[] = [];
  for (const s of rows) {
    const cntRow = await sqlOne<any>(
      `select count(distinct vsm.vendor_id)::int as c
       from vendor_services vsm
       join vendors v on v.id = vsm.vendor_id
       where vsm.service_id = $1 and vsm.is_active = true and v.is_active = true and v.is_public_directory = true`,
      [s.id]
    );
    items.push({
      id: s.id,
      service_code: s.service_code,
      service_category_id: s.service_category_id,
      category_name: s.category_name || "Services",
      name: s.name,
      slug: s.slug,
      provider_type: s.provider_type,
      description: s.description,
      pricing_unit: s.pricing_unit,
      rfq_details_prompt: s.rfq_details_prompt,
      mapped_providers_count: num(cntRow?.c),
    });
  }

  return j({
    total,
    page,
    limit,
    pages: Math.max(1, Math.ceil(total / limit)),
    items,
  });
}

export async function getServiceDetail(serviceRef: string) {
  const svc = await sqlOne<any>(
    `select s.*, sc.id as cat_id, sc.name as cat_name, sc.slug as cat_slug
     from services s
     left join service_categories sc on sc.id = s.service_category_id
     where s.id = $1 or s.service_code = $1 or s.slug = $1`,
    [serviceRef]
  );
  if (!svc) return j({ detail: "Service not found" }, 404);

  const cntRow = await sqlOne<any>(
    `select count(distinct vsm.vendor_id)::int as c
     from vendor_services vsm
     join vendors v on v.id = vsm.vendor_id
     where vsm.service_id = $1 and vsm.is_active = true and v.is_active = true and v.is_public_directory = true`,
    [svc.id]
  );

  return j({
    id: svc.id,
    service_code: svc.service_code,
    name: svc.name,
    slug: svc.slug,
    provider_type: svc.provider_type,
    description: svc.description,
    pricing_unit: svc.pricing_unit,
    rfq_details_prompt: svc.rfq_details_prompt,
    category: svc.cat_id ? { id: svc.cat_id, name: svc.cat_name, slug: svc.cat_slug } : null,
    mapped_providers_count: num(cntRow?.c),
  });
}

export async function getServiceVendors(req: NextRequest, serviceRef: string) {
  const url = new URL(req.url);
  const townFilter = (url.searchParams.get("town") || "").trim().toLowerCase();
  const verifiedOnly = url.searchParams.get("verified_only") === "true";

  const svc = await sqlOne<any>(
    `select s.*, sc.name as cat_name
     from services s
     left join service_categories sc on sc.id = s.service_category_id
     where s.id = $1 or s.service_code = $1 or s.slug = $1`,
    [serviceRef]
  );
  if (!svc) return j({ detail: "Service not found" }, 404);

  const vsmRows = await sql<any>(
    `select vsm.mapping_status, vsm.mapping_source, vsm.service_unit, vsm.service_area,
            v.id, v.name, v.town, v.district, v.state, v.pincode, v.phone,
            v.verification_status, v.is_verified, v.products_summary
     from vendor_services vsm
     join vendors v on v.id = vsm.vendor_id
     where vsm.service_id = $1
       and vsm.is_active = true
       and vsm.mapping_status <> 'rejected'
       and v.is_active = true
       and v.is_public_directory = true`,
    [svc.id]
  );

  const matched = new Map<string, any>();
  for (const r of vsmRows) {
    const matchType = r.mapping_status === "verified" ? "verified_mapping" : "candidate_mapping";
    matched.set(r.id, {
      vendor: r,
      service_unit: r.service_unit || svc.pricing_unit,
      service_area: r.service_area || `${r.town}, ${r.district}`,
      mapping_status: r.mapping_status,
      match_types: [matchType],
      explanations: [`${matchType === "verified_mapping" ? "Verified" : "Candidate"} provider for ${svc.name}`],
    });
  }

  // Fallback category & keyword candidates if fewer than 20 direct mappings
  if (matched.size < 20 && svc.cat_name) {
    const catRows = await sql<any>(
      `select v.* from vendors v
       join vendor_categories vc on vc.vendor_id = v.id
       where v.is_active = true and v.is_public_directory = true
         and (vc.subcategory_name ilike $1 or vc.category_name ilike $1)`,
      [`%${svc.cat_name}%`]
    );
    for (const v of catRows) {
      if (!matched.has(v.id)) {
        matched.set(v.id, {
          vendor: v,
          service_unit: svc.pricing_unit,
          service_area: `${v.town}, ${v.district}`,
          mapping_status: "candidate",
          match_types: ["category_candidate"],
          explanations: [`Category affinity '${svc.cat_name}'`],
        });
      }
    }
  }

  if (matched.size < 15) {
    const kws = Array.from(
      new Set(
        (String(svc.name || "").match(/[a-zA-Z0-9]+/g) || [])
          .map((w) => w.toLowerCase())
          .filter((w) => w.length >= 4 && !["service", "services", "rental", "hire", "work", "works", "testing", "contract", "unit"].includes(w))
      )
    ).slice(0, 4);
    if (kws.length > 0) {
      const p: any[] = [];
      const cond = kws.map((k) => {
        p.push(`%${k}%`);
        return `v.products_summary ilike $${p.length}`;
      });
      const kwRows = await sql<any>(
        `select v.* from vendors v where v.is_active = true and v.is_public_directory = true and (${cond.join(" or ")}) limit 20`,
        p
      );
      for (const v of kwRows) {
        if (!matched.has(v.id)) {
          const hits = kws.filter((k) => String(v.products_summary || "").toLowerCase().includes(k));
          if (hits.length > 0) {
            matched.set(v.id, {
              vendor: v,
              service_unit: svc.pricing_unit,
              service_area: `${v.town}, ${v.district}`,
              mapping_status: "candidate",
              match_types: ["keyword_candidate"],
              explanations: [`Directory profile mentions: ${hits.join(", ")}`],
            });
          }
        }
      }
    }
  }

  // Directory-wide contact verification is independent of approval of this specific service.
  for (const proof of await loadVendorContactProofs(Array.from(matched.keys()))) {
    const entry = matched.get(proof.id);
    if (entry) Object.assign(entry.vendor, proof);
  }

  const results: any[] = [];
  let verifiedCount = 0;
  let candidateCount = 0;

  for (const entry of matched.values()) {
    const v = entry.vendor;
    if (townFilter && !String(v.town || "").toLowerCase().includes(townFilter)) continue;
    const publicVendor = serializePublicVendorMatch(v);
    if (verifiedOnly && !publicVendor.display_verified) continue;
    if (publicVendor.display_verified) verifiedCount++;
    else candidateCount++;

    results.push({
      ...publicVendor,
      service_unit: entry.service_unit,
      service_area: entry.service_area,
      mapping_status: entry.mapping_status,
      match_type: entry.match_types[0],
      match_types: entry.match_types,
      match_explanation: entry.explanations.join("; "),
    });
  }

  results.sort((a, b) => {
    const score = (r: any) =>
      (r.match_type === "verified_mapping" ? 20 : r.match_type === "candidate_mapping" ? 10 : 0) + (r.display_verified ? 5 : 0);
    const diff = score(b) - score(a);
    return diff !== 0 ? diff : String(a.name).localeCompare(String(b.name));
  });

  const approvedVendors = results.filter((r) => r.mapping_status === "verified" && r.is_verified);
  const candidateVendors = results.filter((r) => !(r.mapping_status === "verified" && r.is_verified));
  return j({
    service_id: svc.id,
    service_code: svc.service_code,
    service_name: svc.name,
    pricing_unit: svc.pricing_unit,
    total_matched: results.length,
    verified_count: verifiedCount,
    candidate_count: candidateCount,
    approved_count: approvedVendors.length,
    approved_vendors: approvedVendors,
    candidate_vendors: candidateVendors,
    vendors: results,
  });
}

export async function listAdminMappings(req: NextRequest) {
  const url = new URL(req.url);
  const statusFilter = url.searchParams.get("mapping_status") || "candidate";
  const typeFilter = url.searchParams.get("mapping_type") || "";
  const limit = Math.min(300, Math.max(1, parseInt(url.searchParams.get("limit") || "100", 10)));
  const items: any[] = [];

  if (!typeFilter || typeFilter === "material") {
    const rows = await sql<any>(
      `select vm.*, v.name as vendor_name, m.name as target_name
       from vendor_materials vm
       left join vendors v on v.id = vm.vendor_id
       left join materials m on m.id = vm.material_id
       where ($1 = '' or vm.mapping_status = $1)
       limit $2`,
      [statusFilter, limit]
    );
    for (const r of rows) {
      items.push({
        id: r.id,
        mapping_type: "material",
        vendor_id: r.vendor_id,
        vendor_name: r.vendor_name || "Unknown",
        target_id: r.material_id,
        target_name: r.target_name || r.material_id,
        mapping_status: r.mapping_status,
        mapping_source: r.mapping_source,
        unit: r.vendor_unit,
        notes: r.notes,
      });
    }
  }

  if (!typeFilter || typeFilter === "service") {
    const rows = await sql<any>(
      `select vs.*, v.name as vendor_name, s.name as target_name
       from vendor_services vs
       left join vendors v on v.id = vs.vendor_id
       left join services s on s.id = vs.service_id
       where ($1 = '' or vs.mapping_status = $1)
       limit $2`,
      [statusFilter, limit]
    );
    for (const r of rows) {
      items.push({
        id: r.id,
        mapping_type: "service",
        vendor_id: r.vendor_id,
        vendor_name: r.vendor_name || "Unknown",
        target_id: r.service_id,
        target_name: r.target_name || r.service_id,
        mapping_status: r.mapping_status,
        mapping_source: r.mapping_source,
        unit: r.service_unit,
        notes: r.notes,
      });
    }
  }

  return j({ total: items.length, mappings: items });
}

export async function reviewAdminMapping(user: SessionUser, body: any) {
  const mType = String(body?.mapping_type || "");
  const mId = String(body?.mapping_id || "");
  const decision = String(body?.decision || "");
  if (!["verified", "rejected", "candidate"].includes(decision)) {
    return j({ detail: "Decision must be verified, rejected, or candidate" }, 400);
  }
  const table = mType === "material" ? "vendor_materials" : mType === "service" ? "vendor_services" : null;
  if (!table) return j({ detail: "mapping_type must be material or service" }, 400);

  const updated = await sqlOne<any>(
    `update ${table} set mapping_status = $1, notes = coalesce($2, notes), updated_at = now() where id = $3 returning *`,
    [decision, body?.notes ?? null, mId]
  );
  if (!updated) return j({ detail: "Mapping record not found" }, 404);
  return j({ id: updated.id, mapping_type: mType, mapping_status: updated.mapping_status });
}

export async function listDuplicateReviews() {
  const rows = await sql<any>(
    `select id, name, town, phone, lead_origin, duplicate_review_status, is_verified, products_summary
     from vendors
     where duplicate_review_status = 'needs_review'
     order by name asc`
  );
  return j({
    total: rows.length,
    vendors: rows.map((v) => ({
      id: v.id,
      name: v.name,
      town: v.town,
      phone: v.phone,
      lead_origin: v.lead_origin || "legacy_directory",
      duplicate_review_status: v.duplicate_review_status || "clear",
      is_verified: Boolean(v.is_verified),
      products_summary: v.products_summary,
    })),
  });
}
