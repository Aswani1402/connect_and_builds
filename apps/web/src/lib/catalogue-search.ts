// Keep the same tiers in apps/api/src/core/catalogue_search.py. Search never
// rewrites catalogue names or uses a normalized name as a record identifier.
export interface SearchRow {
  id: string;
  name: string;
  category_id: string;
  subcategory_id: string;
  category_name?: string;
  subcategory_name?: string;
  spec?: string;
  grade_variant?: string;
  material_code?: string;
  aliases?: string[];
  product_id?: string;
  product_name?: string;
  product_type?: string;
  model_name?: string;
  brand_name?: string;
  manufacturer_name?: string;
  brand_aliases?: string;
  product_aliases?: string;
  product_specs?: string;
  description?: string;
  variant_id?: string;
  variant_name?: string;
  variant_specs?: string;
  display_label?: string;
  sku_code?: string;
}

function normalize(value?: string) {
  return (value || "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

const binderSections = new Set([
  "cement binders and concrete products",
  "concrete and cementitious materials",
]);

const expansions = new Map([
  ["opc", "ordinary portland cement"],
  ["ppc", "portland pozzolana cement"],
  ["psc", "portland slag cement"],
]);

function terms(value: string) {
  return value.split(" ").flatMap(word => (expansions.get(word) || word).split(" "));
}

export function searchTerms(query: string) {
  const phrase = normalize(query);
  const words = phrase === "construction cement" ? ["cement"] : [...new Set(terms(phrase))].filter(Boolean);
  // SQL only narrows candidates. Include abbreviated spellings of the anchor.
  const anchor = words.reduce((a, b) => a.length >= b.length ? a : b, "");
  const anchors = [anchor];
  for (const [short, long] of expansions) {
    if (long.split(" ").includes(anchor)) anchors.push(short);
  }
  return { phrase, words, anchors: anchors.map(s => s.endsWith("s") && s.length > 3 ? s.slice(0, -1) : s) };
}

type Query = ReturnType<typeof searchTerms>;

function score(q: Query, row: SearchRow) {
  let best = { score: 0, reason: "" };
  const offer = (score: number, reason: string) => {
    if (score > best.score) best = { score, reason };
  };
  const matches = (word: string, token: string) =>
    word === token || word + "s" === token || token + "s" === word;
  const covers = (tokens: string[]) => q.words.every(word => tokens.some(t => matches(word, t)));
  const isCement = q.words.length === 1 && q.words[0] === "cement";

  for (const [label, field] of [
    ["product", row.product_name], ["name", row.name], ["type", row.product_type],
  ] as const) {
    const name = normalize(field);
    if (!name) continue;
    if (name === q.phrase) {
      offer(label === "type" ? 950 : 1000, "exact_" + label);
      continue;
    }
    const tokens = terms(name);
    if (!covers(tokens)) {
      // Keep partial-word autocomplete without interior substring matches.
      if (q.words.length === 1 && !isCement && q.phrase.length >= 2 &&
          tokens.some(t => t.startsWith(q.phrase))) offer(80, "prefix");
      continue;
    }
    const head = tokens[tokens.length - 1];
    if (isCement) {
      // "Cement" in a tile or pavement name describes its composition.
      const binder = head === "cement" && (tokens.includes("portland") ||
        binderSections.has(normalize(row.subcategory_name)));
      if (binder) {
        const common = tokens.includes("ordinary") ? 3 : tokens.includes("pozzolana") ? 2 :
          tokens.includes("slag") ? 1 : 0;
        offer(900 + common, "cement_type");
      } else {
        offer(160, "related_name");
      }
    } else {
      const endsWithTerm = matches(q.words[q.words.length - 1], head);
      offer(800 + (endsWithTerm ? 50 : 0) + (name.includes(q.phrase) ? 10 : 0), label);
    }
  }

  // Require every term on a single material/product/variant path. A term
  // contributed by a weaker field sets the tier for a mixed query.
  const seen: string[] = [];
  const tier = (points: number, reason: string, ...fields: (string | undefined)[]) => {
    for (const field of fields) if (field) seen.push(...terms(normalize(field)));
    if (seen.length && covers(seen)) offer(points, reason);
  };
  if (!isCement) tier(750, "product_type", row.name, row.product_name, row.product_type, row.model_name);
  tier(600, "brand", row.brand_name, row.manufacturer_name, row.brand_aliases);
  tier(400, "specification", row.material_code, row.spec, row.grade_variant, row.product_specs,
    row.variant_name, row.variant_specs, row.display_label, row.sku_code);
  tier(200, "category", row.subcategory_name, row.category_name);
  tier(100, "keyword", ...(row.aliases || []), row.product_aliases, row.description);
  if (q.phrase === "construction cement" && best.score < 900) return { score: 0, reason: "" };
  return best;
}

export function rankMaterials<T extends SearchRow>(query: string, rows: T[]) {
  const q = searchTerms(query);
  if (!q.words.length) return [];
  const winners = new Map<string, { row: T; score: number; reason: string }>();
  const contexts = new Map<string, Set<string>>();
  for (const row of rows) {
    const match = score(q, row);
    if (!match.score) continue;
    const key = normalize(row.name);
    if (!contexts.has(key)) contexts.set(key, new Set());
    contexts.get(key)!.add(JSON.stringify([row.category_id, row.subcategory_id]));
    const prev = winners.get(row.id);
    if (!prev || match.score > prev.score) {
      winners.set(row.id, { row, ...match });
    } else if (match.score === prev.score && row.variant_id !== prev.row.variant_id) {
      // A tie across variants is a product-level match. Do not imply the first
      // variant is the one the buyer asked for.
      prev.row = { ...prev.row, variant_id: undefined, variant_name: undefined };
    }
  }
  const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
  return Array.from(winners.values())
    .sort((a, b) => b.score - a.score ||
      compare(normalize(a.row.name), normalize(b.row.name)) || compare(a.row.id, b.row.id))
    .map(({ row, score, reason }) => ({
      ...row,
      match_score: score,
      match_reason: reason,
      same_name_different_context: contexts.get(normalize(row.name))!.size > 1,
    }));
}
