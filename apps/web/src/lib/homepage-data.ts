import { unstable_cache } from "next/cache";
import fs from "fs";
import path from "path";
import catalogueJson from "@/data/catalogue.json";
import { dbConfigured, num, sql, sqlOne } from "@/lib/neon";

export interface HomeCategorySummary {
  id: string;
  name: string;
  materials_count: number;
}

export interface HomepageStatsData {
  vendorsCount: number;
  materialsCount: number;
  subcategoriesCount: number;
  categoriesCount: number;
  servicesCount: number;
  categories: HomeCategorySummary[];
  source: "database" | "catalogue_seed";
}

function readJsonArrayLength(filePath: string): number | null {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf-8"));
    return Array.isArray(parsed) ? parsed.length : null;
  } catch {
    return null;
  }
}

function getSeedFallbackData(): HomepageStatsData {
  const cats = Array.isArray((catalogueJson as any).categories) ? (catalogueJson as any).categories : [];
  const subcats = Array.isArray((catalogueJson as any).subcategories) ? (catalogueJson as any).subcategories : [];
  const mats = Array.isArray((catalogueJson as any).materials) ? (catalogueJson as any).materials : [];

  const countByCat = new Map<string, number>();
  for (const m of mats) {
    countByCat.set(m.category_id, (countByCat.get(m.category_id) || 0) + 1);
  }

  const seedRoots = [
    path.resolve(process.cwd(), "..", "..", "packages", "seed", "data"),
    path.resolve(process.cwd(), "packages", "seed", "data"),
  ];
  let vendorsCount = 272;
  let servicesCount = 0;

  for (const dir of seedRoots) {
    const vLen = readJsonArrayLength(path.join(dir, "vendors.json"));
    const sLen = readJsonArrayLength(path.join(dir, "services.json"));
    if (vLen !== null) vendorsCount = vLen;
    if (sLen !== null) servicesCount = sLen;
    if (vLen !== null || sLen !== null) break;
  }

  const categories: HomeCategorySummary[] = cats
    .map((c: any) => ({
      id: String(c.id),
      name: String(c.name),
      materials_count: countByCat.get(c.id) || 0,
    }))
    .sort((a: HomeCategorySummary, b: HomeCategorySummary) => b.materials_count - a.materials_count);

  return {
    vendorsCount,
    materialsCount: mats.length,
    subcategoriesCount: subcats.length,
    categoriesCount: cats.length,
    servicesCount,
    categories,
    source: "catalogue_seed",
  };
}

async function loadHomepageStatsFromDatabase(): Promise<HomepageStatsData> {
  const [vRow, mRow, sRow, cRow, catRows, svcRow] = await Promise.all([
    sqlOne<any>(
      `select count(*)::int as c from vendors where coalesce(is_active, true) = true and coalesce(is_public_directory, true) = true`
    ),
    sqlOne<any>(`select count(*)::int as c from materials where coalesce(is_active, true) = true`),
    sqlOne<any>(`select count(*)::int as c from material_subcategories`),
    sqlOne<any>(`select count(*)::int as c from material_categories`),
    sql<any>(
      `select c.id, c.name, count(m.id)::int as materials_count
       from material_categories c
       left join materials m on m.category_id = c.id and coalesce(m.is_active, true) = true
       group by c.id, c.name
       order by materials_count desc, c.name asc`
    ),
    sqlOne<any>(`select count(*)::int as c from services where coalesce(is_active, true) = true`),
  ]);
  const servicesCount = num(svcRow?.c);

  return {
    vendorsCount: num(vRow?.c),
    materialsCount: num(mRow?.c),
    subcategoriesCount: num(sRow?.c),
    categoriesCount: num(cRow?.c),
    servicesCount,
    categories: catRows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      materials_count: num(r.materials_count),
    })),
    source: "database",
  };
}

// Global counts only: no user, organization, authentication or private records.
const getCachedHomepageStats = unstable_cache(loadHomepageStatsFromDatabase, ["public-homepage-stats-v1"], { revalidate: 30 });
export async function getHomepageStatsData(): Promise<HomepageStatsData> {
  if (!dbConfigured()) return getSeedFallbackData();
  try { return await getCachedHomepageStats(); }
  catch { return getSeedFallbackData(); }
}
