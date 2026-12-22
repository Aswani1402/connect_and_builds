"""Read-only catalogue ranking. Keep tiers in sync with web/lib/catalogue-search.ts."""
import re
from collections import defaultdict

from sqlalchemy import and_, func, or_, select
from sqlalchemy.orm import Session

from packages.db.models import (
    Category, Subcategory, Material, MaterialAlias, Manufacturer, Brand, BrandAlias,
    CatalogueProduct as Product, CatalogueProductAlias, CatalogueProductSpec as Spec,
    CatalogueProductVariant as Variant, CatalogueOrderableVariant as Orderable,
)

BINDER_SECTIONS = {"cement binders and concrete products", "concrete and cementitious materials"}
EXPANSIONS = {
    "opc": "ordinary portland cement",
    "ppc": "portland pozzolana cement",
    "psc": "portland slag cement",
}


def normalize(value):
    return re.sub(r"[\W_]+", " ", (value or "").lower()).strip()


def terms(value):
    return [term for word in value.split() for term in EXPANSIONS.get(word, word).split()]


def matches(word, token):
    return word == token or word + "s" == token or token + "s" == word


def relevance(phrase, words, row):
    """Require all terms within one product/variant path, never across siblings."""
    def covers(tokens):
        return all(any(matches(word, token) for token in tokens) for word in words)

    cement = words == ["cement"]
    best = (0, "")
    for label, field in (("product", "product_name"), ("name", "name"), ("type", "product_type")):
        name = normalize(row.get(field))
        if not name:
            continue
        if name == phrase:
            score, reason = (950 if label == "type" else 1000), "exact_" + label
        else:
            tokens = terms(name)
            if not covers(tokens):
                if (len(words) == 1 and not cement and len(phrase) >= 2 and best[0] < 80
                        and any(t.startswith(phrase) for t in tokens)):
                    best = 80, "prefix"
                continue
            if cement:
                binder = tokens[-1] == "cement" and (
                    normalize(row.get("subcategory_name")) in BINDER_SECTIONS or "portland" in tokens
                )
                common = 3 if "ordinary" in tokens else 2 if "pozzolana" in tokens else 1 if "slag" in tokens else 0
                score, reason = (900 + common, "cement_type") if binder else (160, "related_name")
            else:
                score = 800 + 50 * matches(words[-1], tokens[-1]) + 10 * (phrase in name)
                reason = label
        if score > best[0]:
            best = score, reason

    if phrase == "construction cement" and best[0] < 900:
        return 0, ""

    # The weakest field needed to complete a mixed query determines its tier.
    seen = []
    for score, reason, fields in (
        (750, "product_type", ("name", "product_name", "product_type", "model_name")),
        (600, "brand", ("brand_name", "manufacturer_name", "brand_aliases")),
        (400, "specification", ("material_code", "spec", "grade_variant", "product_specs",
                                "variant_name", "variant_specs", "display_label", "sku_code")),
        (200, "category", ("subcategory_name", "category_name")),
        (100, "keyword", ("material_aliases", "product_aliases", "description")),
    ):
        if best[0] >= score:
            break
        if cement and reason == "product_type":
            continue
        for field in fields:
            seen.extend(terms(normalize(row.get(field))))
        if covers(seen):
            return score, reason
    return best


def _aggregate(key, value):
    return select(key.label("owner"), func.aggregate_strings(value, " ").label("words")).group_by(key).subquery()


def _join_text(*fields):
    text = func.coalesce(fields[0], "")
    for field in fields[1:]:
        text = text + " " + func.coalesce(field, "")
    return text


def _product_join(query, brand_id, product_id, brand, include_unverified):
    on = and_(Product.material_id == Material.id, Product.is_active.is_(True))
    if not include_unverified:
        on = and_(on, func.lower(Product.verification_status) == "verified")
    query = (query.outerjoin(Product, on)
             .outerjoin(Brand, and_(Brand.id == Product.brand_id, Brand.is_active.is_(True))))
    if brand_id:
        query = query.where(Brand.id == brand_id)
    if product_id:
        query = query.where(Product.id == product_id)
    if brand:
        query = query.where(Brand.name.icontains(brand, autoescape=True))
    return query


def _paths(query, words):
    ma = _aggregate(MaterialAlias.material_id, MaterialAlias.alias_name)
    pa = _aggregate(CatalogueProductAlias.product_id, CatalogueProductAlias.alias_name)
    ba = _aggregate(BrandAlias.brand_id, BrandAlias.alias_name)
    specs = _aggregate(Spec.product_id, _join_text(Spec.spec_key, Spec.spec_value, Spec.unit))
    fields = {
        "material_aliases": ma.c.words, "brand_name": Brand.name, "brand_aliases": ba.c.words,
        "manufacturer_name": Manufacturer.name, "product_name": Product.name,
        "product_type": Product.product_type, "description": Product.description,
        "model_name": Product.model_name, "product_aliases": pa.c.words, "product_specs": specs.c.words,
        "variant_name": Variant.variant_name,
        "variant_specs": _join_text(Variant.grade, Variant.size_label, Variant.thickness,
                                    Variant.finish, Variant.color, Variant.pack_size),
        "display_label": Orderable.display_label, "sku_code": Orderable.sku_code,
    }
    query = (query.add_columns(Product.id.label("product_id"), Variant.id.label("variant_id"),
                               Orderable.id.label("orderable_id"), *(v.label(k) for k, v in fields.items()))
             .outerjoin(Manufacturer, and_(Manufacturer.id == func.coalesce(Product.manufacturer_id, Brand.manufacturer_id),
                                           Manufacturer.is_active.is_(True)))
             .outerjoin(Variant, and_(Variant.product_id == Product.id, Variant.is_active.is_(True)))
             .outerjoin(Orderable, and_(Orderable.variant_id == Variant.id, Orderable.product_id == Product.id,
                                        Orderable.material_id == Material.id, Orderable.is_active.is_(True)))
             .outerjoin(ma, ma.c.owner == Material.id).outerjoin(pa, pa.c.owner == Product.id)
             .outerjoin(ba, ba.c.owner == Brand.id).outerjoin(specs, specs.c.owner == Product.id))
    if words:
        # Only a candidate filter. Whole words, abbreviations and tiers are checked above.
        anchor = max(words, key=len)
        anchors = [anchor] + [k for k, v in EXPANSIONS.items() if anchor in v.split()]
        searchable = [Material.name, Material.spec, Material.grade_variant, Material.material_code,
                      Category.name, Subcategory.name, *fields.values()]
        query = query.where(or_(*(field.ilike("%" + (a[:-1] if len(a) > 3 and a.endswith("s") else a) + "%")
                                  for a in anchors for field in searchable)))
    return query.order_by(Material.id, Product.id, Variant.id, Orderable.id)


def find_materials(db: Session, q, category_id, subcategory_id, brand_id, product_id, brand,
                   include_unverified, page, limit, detailed=False):
    query = (select(Material.id, Material.material_code, Material.name, Material.unit, Material.spec,
                    Material.grade_variant, Material.category_id, Material.subcategory_id,
                    Category.name.label("category_name"), Subcategory.name.label("subcategory_name"))
             .select_from(Material).join(Category, Category.id == Material.category_id)
             .join(Subcategory, and_(Subcategory.id == Material.subcategory_id,
                                     Subcategory.category_id == Category.id))
             .where(Material.is_active.is_(True)))
    if category_id:
        query = query.where(Material.category_id == category_id)
    if subcategory_id:
        query = query.where(Material.subcategory_id == subcategory_id)
    brand = (brand or "").strip()
    phrase = normalize(q)
    words = ["cement"] if phrase == "construction cement" else list(dict.fromkeys(terms(phrase)))
    start = (page - 1) * limit
    if (q or "").strip() and not words:
        return {"total": 0, "items": [], "page": page, "limit": limit, "pages": 0}
    if words or detailed or brand_id or product_id or brand:
        query = _product_join(query, brand_id, product_id, brand, include_unverified)
    if not words and not detailed:
        query = query.distinct()
        total = db.scalar(select(func.count()).select_from(query.subquery()))
        items = db.execute(query.order_by(Material.id).offset(start).limit(limit)).mappings().all()
    else:
        winners = {}
        contexts = defaultdict(set)
        public = [col.key for col in query.selected_columns] + [
            "product_type", "brand_name", "product_name", "product_id", "variant_name", "variant_id"
        ]
        for row in db.execute(_paths(query, words)).mappings():
            score, reason = relevance(phrase, words, row) if words else (0, "")
            if words and not score:
                continue
            mid = row["id"]
            contexts[normalize(row["name"])].add((row["category_id"], row["subcategory_id"]))
            if mid not in winners or score > winners[mid]["match_score"]:
                winners[mid] = {**{k: row[k] for k in public}, "match_score": score, "match_reason": reason}
            elif score == winners[mid]["match_score"] and row["variant_id"] != winners[mid]["variant_id"]:
                # A tied product-level result has no single matching variant.
                winners[mid].update(variant_id=None, variant_name=None)
        ranked = sorted(winners.values(), key=lambda r: (-r["match_score"], normalize(r["name"]), r["id"]))
        total = len(ranked)
        items = ranked[start:start + limit]
        for item in items:
            item["same_name_different_context"] = len(contexts[normalize(item["name"])]) > 1
        if detailed and items:
            # Preserve ranked endpoint counts across all eligible products, including
            # siblings that did not themselves match the free text.
            ids = [r["id"] for r in items]
            branches = db.execute(_paths(query.where(Material.id.in_(ids)), [])).mappings()
            summary = defaultdict(lambda: defaultdict(set))
            for row in branches:
                for key in ("brand_name", "product_id", "orderable_id"):
                    if row[key]:
                        summary[row["id"]][key].add(row[key])
            for item in items:
                counts = summary[item["id"]]
                item.update(brands=sorted(counts["brand_name"])[:10], product_count=len(counts["product_id"]),
                            orderable_variant_count=len(counts["orderable_id"]))
    return {"total": total, "items": items, "page": page, "limit": limit, "pages": (total + limit - 1) // limit}
