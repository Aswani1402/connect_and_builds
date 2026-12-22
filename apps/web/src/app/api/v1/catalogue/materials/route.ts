import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, num, sql, sqlOne } from "@/lib/neon";
import { fallbackMaterials } from "@/lib/public-fallback";
import { rankMaterials, searchTerms, type SearchRow } from "../../../../../lib/catalogue-search";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const materialFields = `m.id, m.material_code, m.name, m.category_id, m.subcategory_id, m.unit,
  m.spec, m.grade_variant, s.name as subcategory_name, c.name as category_name`;
const materialTables = `from materials m
  join material_subcategories s on s.id = m.subcategory_id and s.category_id = m.category_id
  join material_categories c on c.id = m.category_id`;

// Aggregate independent one-to-many fields before joining a variant path.
const hierarchy = (verified: boolean) => `
  left join catalogue_products p on p.material_id = m.id and p.is_active = true
    ${verified ? "and lower(p.verification_status) = 'verified'" : ""}
  left join catalogue_brands b on b.id = p.brand_id and b.is_active = true
  left join catalogue_manufacturers f on f.id = coalesce(p.manufacturer_id, b.manufacturer_id) and f.is_active = true
  left join catalogue_product_variants v on v.product_id = p.id and v.is_active = true
  left join catalogue_orderable_variants o on o.variant_id = v.id and o.product_id = p.id
    and o.material_id = m.id and o.is_active = true
  left join (select product_id, string_agg(concat_ws(' ', spec_key, spec_value, unit), ' ') as specs
             from catalogue_product_specs group by product_id) ps on ps.product_id = p.id
  left join (select brand_id, string_agg(alias_name, ' ') as names
             from catalogue_brand_aliases group by brand_id) ba on ba.brand_id = b.id
  left join (select product_id, string_agg(alias_name, ' ') as names
             from catalogue_product_aliases group by product_id) pa on pa.product_id = p.id`;

const fields = {
  product_id: "p.id", product_name: "p.name", product_type: "p.product_type",
  model_name: "p.model_name", description: "p.description", brand_name: "b.name",
  manufacturer_name: "f.name", brand_aliases: "ba.names", product_aliases: "pa.names",
  product_specs: "ps.specs", variant_id: "v.id", variant_name: "v.variant_name",
  variant_specs: "concat_ws(' ', v.grade, v.size_label, v.thickness, v.finish, v.color, v.pack_size)",
  display_label: "o.display_label", sku_code: "o.sku_code",
};

type Row = SearchRow & { unit: string; match_score?: number; match_reason?: string;
  same_name_different_context?: boolean; material_aliases?: string };

export async function GET(request: NextRequest) {
  const params = new URL(request.url).searchParams;
  if (!dbConfigured()) return NextResponse.json(fallbackMaterials(params));
  try {
    const q = params.get("q")?.trim() || "";
    const page = Math.max(1, parseInt(params.get("page") || "1", 10) || 1);
    const limit = Math.min(200, Math.max(1, parseInt(params.get("limit") || "30", 10) || 30));
    const offset = (page - 1) * limit;
    const values: (string | number)[] = [];
    const bind = (value: string | number) => "$" + values.push(value);
    const filters = ["m.is_active = true"];
    for (const key of ["category_id", "subcategory_id"]) {
      const value = params.get(key)?.trim();
      if (value) filters.push(`m.${key} = ${bind(value)}`);
    }
    const brand = params.get("brand")?.trim();
    const brandId = params.get("brand_id")?.trim();
    const productId = params.get("product_id")?.trim();
    const productFilter = !!(brand || brandId || productId);
    if (brand) filters.push(`lower(b.name) like ${bind("%" + brand.toLowerCase().replace(/[!_%]/g, "!$&") + "%")} escape '!'`);
    if (brandId) filters.push(`b.id = ${bind(brandId)}`);
    if (productId) filters.push(`p.id = ${bind(productId)}`);
    const verified = params.get("include_unverified_products") === "false";
    const joins = hierarchy(verified);
    let rows: Row[];
    let total: number;
    if (q) {
      const { anchors, words } = searchTerms(q);
      if (!words.length) return NextResponse.json({ items: [], total: 0, page, limit, pages: 0 });
      const searchable = ["m.name", "m.spec", "m.material_code", "m.grade_variant", "s.name",
        "c.name", "ma.names", ...Object.values(fields)];
      const haystack = `lower(concat_ws(' ', ${searchable.join(", ")}))`;
      filters.push("(" + anchors.map(a => `${haystack} like ${bind("%" + a + "%")}`).join(" or ") + ")");
      const candidates = await sql<Row>(
        `select ${materialFields}, ma.names as material_aliases,
           ${Object.entries(fields).map(([label, expression]) => expression + " as " + label).join(", ")}
         ${materialTables} ${joins}
         left join (select material_id, string_agg(alias_name, ' ') as names
                    from material_aliases group by material_id) ma on ma.material_id = m.id
         where ${filters.join(" and ")} order by m.id, p.id, v.id, o.id`, values);
      const ranked = rankMaterials(q, candidates.map(row => ({
        ...row, aliases: row.material_aliases ? [row.material_aliases] : [],
      })));
      total = ranked.length;
      rows = ranked.slice(offset, offset + limit);
    } else {
      const source = `${materialTables} ${productFilter ? joins : ""} where ${filters.join(" and ")}`;
      const count = await sqlOne<{ total: number }>(`select count(distinct m.id) as total ${source}`, values);
      total = num(count?.total);
      if (!total && filters.length === 1) return NextResponse.json(fallbackMaterials(params));
      rows = await sql<Row>(
        `select distinct ${materialFields} ${source}
         order by m.name, m.id limit ${bind(limit)} offset ${bind(offset)}`, values);
    }

    const aliases = new Map<string, string[]>();
    if (rows.length) {
      const names = await sql<{ material_id: string; alias_name: string }>(
        `select material_id, alias_name from material_aliases where material_id in
         (${rows.map((_, i) => "$" + (i + 1)).join(", ")}) order by alias_name`, rows.map(r => r.id));
      for (const a of names) {
        if (!aliases.has(a.material_id)) aliases.set(a.material_id, []);
        aliases.get(a.material_id)!.push(a.alias_name);
      }
    }
    const items = rows.map(m => ({
      id: m.id, material_code: m.material_code, name: m.name, category_id: m.category_id,
      subcategory_id: m.subcategory_id, category_name: m.category_name,
      subcategory_name: m.subcategory_name, unit: m.unit, spec: m.spec, grade_variant: m.grade_variant,
      aliases: aliases.get(m.id) || [],
      match_score: m.match_score, match_reason: m.match_reason,
      same_name_different_context: m.same_name_different_context,
      product_type: m.product_type, brand_name: m.brand_name, product_name: m.product_name,
      variant_name: m.variant_name, product_id: m.product_id, variant_id: m.variant_id,
    }));
    return NextResponse.json({ items, total, page, limit, pages: Math.ceil(total / limit) });
  } catch {
    return NextResponse.json(fallbackMaterials(params));
  }
}
