import argparse
import csv
import json
import os
import sqlite3
import sys
import hashlib
import datetime
from collections import defaultdict

ALLOWED_VERIFICATION = {"Verified", "Partially Verified", "Needs Verification", "Candidate", "Rejected", "Discontinued"}


def norm(s):
    return " ".join(str(s or "").strip().lower().split())


def now():
    return datetime.datetime.utcnow().isoformat(timespec="seconds")


def uid(prefix, key):
    h = hashlib.sha1(key.encode("utf-8")).hexdigest()[:24]
    return f"{prefix}_{h}"


def load_csv(path):
    with open(path, encoding="utf-8-sig", newline="") as f:
        return list(csv.DictReader(f))


def table_cols(cur, table):
    cur.execute(f"PRAGMA table_info({table})")
    return {r[1] for r in cur.fetchall()}


def ensure_table(cur, table):
    cur.execute("SELECT name FROM sqlite_master WHERE type='table' AND name=?", (table,))
    return cur.fetchone() is not None


def upsert(cur, table, key_cols, data, cols_cache):
    cols = cols_cache.setdefault(table, table_cols(cur, table))
    data = {k: v for k, v in data.items() if k in cols}
    keys = {k: data[k] for k in key_cols}
    where_parts = []
    params = []
    for k in key_cols:
        v = keys[k]
        if v is None:
            where_parts.append(f"{k} IS NULL")
        else:
            where_parts.append(f"{k}=?")
            params.append(v)
    where = " AND ".join(where_parts)
    cur.execute(f"SELECT rowid FROM {table} WHERE {where}", params)
    row = cur.fetchone()
    if row:
        set_cols = [k for k in data.keys() if k not in key_cols and k not in ("created_at",)]
        if set_cols:
            cur.execute(
                f"UPDATE {table} SET {', '.join([f'{k}=?' for k in set_cols])} WHERE {where}",
                [data[k] for k in set_cols] + params,
            )
        return "updated"
    colnames = list(data.keys())
    values = [data[k] for k in colnames]
    try:
        cur.execute(
            f"INSERT INTO {table} ({', '.join(colnames)}) VALUES ({', '.join(['?'] * len(colnames))})",
            values,
        )
        return "inserted"
    except Exception:
        cur.execute(f"SELECT rowid FROM {table} WHERE {where}", params)
        if cur.fetchone():
            set_cols = [k for k in data.keys() if k not in key_cols and k not in ("created_at",)]
            if set_cols:
                cur.execute(
                    f"UPDATE {table} SET {', '.join([f'{k}=?' for k in set_cols])} WHERE {where}",
                    [data[k] for k in set_cols] + params,
                )
            return "existing"
        raise


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--db", required=True, help="Target SQLite DB path (disposable copy)")
    ap.add_argument("--catalogue-dir", default="catalogue_implementation")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--apply", action="store_true")
    ap.add_argument("--include-unmatched-canonicals", action="store_true")
    args = ap.parse_args()
    if args.dry_run == args.apply:
        print("Specify exactly one of --dry-run or --apply", file=sys.stderr)
        sys.exit(2)

    base = args.catalogue_dir
    mapping = load_csv(os.path.join(base, "catalogue_db_material_mapping.csv"))
    canon = {r["canonical_material_id"]: r for r in load_csv(os.path.join(base, "catalogue_canonical_materials.csv"))}
    aliases = load_csv(os.path.join(base, "catalogue_aliases.csv"))
    brands = load_csv(os.path.join(base, "catalogue_brands.csv"))
    products = load_csv(os.path.join(base, "catalogue_products.csv"))
    evidence = load_csv(os.path.join(base, "catalogue_product_evidence.csv"))
    variants = load_csv(os.path.join(base, "catalogue_orderable_variants.csv"))

    report = {
        "mode": "apply" if args.apply else "dry-run",
        "db": args.db,
        "started_at": now(),
        "counts": defaultdict(int),
        "errors": [],
        "warnings": [],
    }

    if not os.path.exists(args.db):
        report["errors"].append(f"Target DB not found: {args.db}")
        print(json.dumps(report, indent=2))
        sys.exit(1)

    con = sqlite3.connect(args.db)
    con.execute("PRAGMA foreign_keys=ON")
    cur = con.cursor()
    cols_cache = {}

    def queue_review(source_record_type, source_record_key, canonical_entity_type, canonical_entity_id, mapping_status, notes):
        rec = {
            "id": uid("csm", f"review|{source_record_type}|{source_record_key}|{canonical_entity_type}|{canonical_entity_id}"),
            "source_system": "workbook_master_reconciliation",
            "source_record_type": source_record_type,
            "source_record_key": source_record_key,
            "canonical_entity_type": canonical_entity_type,
            "canonical_entity_id": canonical_entity_id,
            "mapping_status": mapping_status,
            "notes": notes,
            "created_at": now(),
            "updated_at": now(),
        }
        natural_key = ["source_system", "source_record_type", "source_record_key", "canonical_entity_type", "canonical_entity_id"]
        if args.apply:
            res = upsert(cur, "catalogue_source_mappings", natural_key, rec, cols_cache)
            report["counts"][f"review_{source_record_type}_{res}"] += 1
        else:
            report["counts"][f"review_{source_record_type}_would_upsert"] += 1

    required = [
        "materials", "material_aliases", "catalogue_brands", "catalogue_products",
        "catalogue_product_variants", "catalogue_orderable_variants", "catalogue_product_evidence",
        "catalogue_source_mappings", "catalogue_material_product_links",
    ]
    missing = [t for t in required if not ensure_table(cur, t)]
    if missing:
        report["errors"].append({"missing_tables": missing, "hint": "Run alembic upgrade on a disposable DB copy before import."})
        print(json.dumps(report, indent=2))
        con.close()
        sys.exit(1)

    cur.execute("SELECT id,name FROM materials")
    existing_materials = {r[0]: r[1] for r in cur.fetchall()}
    existing_material_name_by_norm = {}
    for mid, name in existing_materials.items():
        existing_material_name_by_norm.setdefault(norm(name), mid)

    seen_canon = set()
    seen_mat = set()
    for r in mapping:
        cid = r["canonical_material_id"]
        mid = r.get("existing_db_material_id") or ""
        status = r.get("mapping_status")
        if cid in seen_canon:
            report["errors"].append({"type": "duplicate_canonical_in_mapping", "canonical_material_id": cid})
        seen_canon.add(cid)
        if mid:
            if mid in seen_mat:
                report["errors"].append({"type": "duplicate_db_material_in_mapping", "material_id": mid})
            seen_mat.add(mid)
            if mid not in existing_materials:
                report["errors"].append({"type": "mapped_material_missing_in_db", "material_id": mid, "canonical_material_id": cid})
        if status == "matched_unique_preserve_id":
            if not mid:
                report["errors"].append({"type": "matched_without_material_id", "canonical_material_id": cid})
            report["counts"]["matched_mappings_seen"] += 1
        elif status == "unmatched_new_canonical_candidate":
            report["counts"]["unmatched_candidates_seen"] += 1
        else:
            report["warnings"].append({"type": "unknown_mapping_status", "status": status, "canonical_material_id": cid})

    name_to_material = {}
    mid_by_cid = {}
    for r in mapping:
        mid = r.get("existing_db_material_id")
        if not mid:
            continue
        cid = r["canonical_material_id"]
        mid_by_cid[cid] = mid
        c = canon.get(cid, {})
        name_to_material[norm(c.get("canonical_material_name", ""))] = mid

    # source mappings for matched materials
    for r in mapping:
        cid = r["canonical_material_id"]
        mid = r.get("existing_db_material_id") or None
        status = r.get("mapping_status")
        c = canon.get(cid, {})
        if mid and mid in existing_materials:
            rec = {
                "id": uid("csm", f"mapping|material|{cid}|{mid}"),
                "source_system": "workbook_master_reconciliation",
                "source_record_type": "canonical_material",
                "source_record_key": cid,
                "canonical_entity_type": "material",
                "canonical_entity_id": mid,
                "mapping_status": r.get("mapping_status") or "mapped",
                "notes": f"canonical_name={c.get('canonical_material_name','')}",
                "created_at": now(),
                "updated_at": now(),
            }
            if args.apply:
                res = upsert(cur, "catalogue_source_mappings", ["source_system", "source_record_type", "source_record_key", "canonical_entity_type", "canonical_entity_id"], rec, cols_cache)
                report["counts"][f"source_mapping_{res}"] += 1
            else:
                report["counts"]["source_mapping_would_upsert"] += 1
        else:
            report["counts"]["unmatched_canonical_kept_for_review"] += 1
            if status == "unmatched_new_canonical_candidate" and not mid:
                notes = json.dumps({
                    "canonical_material_id": cid,
                    "canonical_material_name": c.get("canonical_material_name") or r.get("canonical_material_name"),
                    "category": r.get("category"),
                    "subcategory": r.get("subcategory"),
                    "normalized_key": r.get("normalized_key"),
                    "review": "Unmatched canonical candidate kept review-only; no active material inserted without a safe existing DB ID and category resolution.",
                }, ensure_ascii=False)
                queue_review(
                    "canonical_material_candidate",
                    f"canonical:{cid}",
                    "material_candidate",
                    cid,
                    status,
                    notes,
                )
            if args.include_unmatched_canonicals:
                report["warnings"].append({"type": "unmatched_canonical_not_inserted_missing_safe_category_resolution", "canonical_material_id": cid, "name": c.get("canonical_material_name", "")})

    # brands
    brand_id_by_norm = {}
    for r in brands:
        name = (r.get("brand_name") or r.get("brand_or_manufacturer") or r.get("name") or "").strip()
        if not name:
            continue
        status = (r.get("verification_status") or r.get("evidence_status") or "Needs Verification").strip() or "Needs Verification"
        if status not in ALLOWED_VERIFICATION:
            report["errors"].append({"type": "invalid_brand_status", "name": name, "status": status})
            continue
        bid = uid("brd", f"brand|{norm(name)}|")
        brand_id_by_norm[norm(name)] = bid
        rec = {
            "id": bid,
            "manufacturer_id": None,
            "name": name,
            "normalized_name": norm(name),
            "slug": norm(name).replace(" ", "-")[:255],
            "origin_country": r.get("origin_country") or None,
            "website_url": None,
            "verification_status": status,
            "is_active": 1,
            "created_at": now(),
            "updated_at": now(),
        }
        if args.apply:
            res = upsert(cur, "catalogue_brands", ["normalized_name", "manufacturer_id"], rec, cols_cache)
            report["counts"][f"brand_{res}"] += 1
        else:
            report["counts"]["brand_would_upsert"] += 1
        brand_notes = json.dumps({
            "source_sheet": r.get("source_sheet"),
            "source_row": r.get("source_row"),
            "material_family": r.get("material_family"),
            "matching_terms": r.get("matching_terms"),
            "mapping_guardrail": r.get("mapping_guardrail"),
            "reference_urls": r.get("reference_urls"),
            "evidence_status": r.get("evidence_status"),
            "notes": r.get("notes"),
            "review": "Family-level candidate brand only; manufacturer, exact product line, grade, SKU and local availability require later verification.",
        }, ensure_ascii=False)
        queue_review(
            "brand_candidate",
            f"brand:{uid('brk', norm(r.get('material_family', '')) + '|' + norm(name))}",
            "brand",
            bid,
            status,
            brand_notes,
        )

    # products (candidate/needs verification only; require resolvable material)
    for r in products:
        pname = (r.get("product_name") or r.get("product_or_model") or r.get("name") or "").strip()
        if not pname:
            continue
        mat_name = r.get("material_name") or r.get("canonical_material_name") or r.get("material_family") or ""
        mid = name_to_material.get(norm(mat_name)) or name_to_material.get(norm(pname))
        if not mid:
            report["counts"]["product_skipped_unresolved_material"] += 1
            report["warnings"].append({"type": "product_unresolved_material", "product_name": pname, "material_name": mat_name})
            source_row = (r.get("source_row") or "").strip()
            bname = (r.get("brand_name") or r.get("brand_or_manufacturer") or r.get("manufacturer") or "").strip()
            evidence_status = (r.get("evidence_status") or "").strip() or None
            raw_verification = (r.get("verification_status") or "Needs Verification").strip() or "Needs Verification"
            product_key = f"product_evidence:{source_row}" if source_row else f"product_evidence:{uid('pev', norm(pname) + '|' + norm(mat_name))}"
            product_entity = f"pev_{source_row}" if source_row else uid("pev", norm(pname) + "|" + norm(mat_name))
            product_notes = json.dumps({
                "source_sheet": r.get("source_sheet"),
                "source_row": source_row,
                "material_family": mat_name,
                "brand_or_manufacturer": bname,
                "product_or_model": pname,
                "variant_or_spec_evidence": r.get("variant_or_spec_evidence"),
                "evidence_status": evidence_status,
                "evidence_verification_status": raw_verification,
                "what_remains_before_orderable_sku": r.get("what_remains_before_orderable_sku"),
                "source_url": r.get("source_url"),
                "notes": r.get("notes"),
                "queue_reason": "unresolved_product_material",
                "review": "Product evidence preserved review-only; no product, variant, SKU or material link was fabricated without a safe material match.",
            }, ensure_ascii=False)
            queue_review(
                "product_evidence_candidate",
                product_key,
                "product_evidence",
                product_entity,
                "Needs Verification",
                product_notes,
            )
            continue
        bname = (r.get("brand_name") or r.get("brand_or_manufacturer") or r.get("manufacturer") or "").strip()
        bid = brand_id_by_norm.get(norm(bname))
        if bname and not bid:
            bid = uid("brd", f"brand|{norm(bname)}|")
            brand_id_by_norm[norm(bname)] = bid
            brec = {"id": bid, "manufacturer_id": None, "name": bname, "normalized_name": norm(bname), "slug": norm(bname).replace(" ", "-")[:255], "origin_country": None, "website_url": None, "verification_status": "Needs Verification", "is_active": 1, "created_at": now(), "updated_at": now()}
            if args.apply:
                upsert(cur, "catalogue_brands", ["normalized_name", "manufacturer_id"], brec, cols_cache)
        status = (r.get("verification_status") or r.get("evidence_status") or "Needs Verification").strip() or "Needs Verification"
        if status not in ALLOWED_VERIFICATION:
            status = "Needs Verification"
        pid = uid("prd", f"product|{mid}|{norm(bname)}|{norm(pname)}")
        prec = {
            "id": pid, "material_id": mid, "brand_id": bid, "manufacturer_id": None,
            "name": pname, "normalized_name": norm(pname), "model_name": r.get("model_name") or None,
            "product_type": r.get("product_type") or None, "description": r.get("description") or None,
            "official_url": r.get("official_url") or None, "verification_status": status,
            "is_orderable": 0, "is_active": 1, "created_at": now(), "updated_at": now(),
        }
        if args.apply:
            res = upsert(cur, "catalogue_products", ["material_id", "brand_id", "normalized_name"], prec, cols_cache)
            report["counts"][f"product_{res}"] += 1
            link = {"id": uid("mpl", f"link|{mid}|{pid}|primary"), "material_id": mid, "product_id": pid, "relation_type": "primary", "verification_status": status, "created_at": now(), "updated_at": now()}
            upsert(cur, "catalogue_material_product_links", ["material_id", "product_id", "relation_type"], link, cols_cache)
        else:
            report["counts"]["product_would_upsert"] += 1

    # evidence (only when linked to product or brand and has payload)
    for r in evidence:
        pname = (r.get("product_name") or r.get("product_or_model") or "").strip()
        bname = (r.get("brand_name") or r.get("brand_or_manufacturer") or "").strip()
        mat_name = (r.get("material_name") or r.get("material_family") or "").strip()
        mid = name_to_material.get(norm(mat_name)) or name_to_material.get(norm(pname))
        pid = uid("prd", f"product|{mid}|{norm(bname)}|{norm(pname)}") if (pname and mid) else None
        bid = brand_id_by_norm.get(norm(bname)) if bname else None
        status = (r.get("verification_status") or r.get("evidence_status") or "Needs Verification").strip() or "Needs Verification"
        if status not in ALLOWED_VERIFICATION:
            status = "Needs Verification"
        url = (r.get("source_url") or "").strip() or None
        note = (r.get("evidence_note") or r.get("notes") or r.get("variant_or_spec_evidence") or "").strip() or None
        stype = (r.get("source_type") or "workbook").strip() or "workbook"
        if not (pid or bid) or not (url or note or r.get("source_title") or r.get("material_family")):
            report["counts"]["evidence_skipped_incomplete"] += 1
            continue
        if args.apply:
            cur.execute(
                """SELECT id FROM catalogue_product_evidence
                   WHERE coalesce(product_id,'')=? AND coalesce(brand_id,'')=? AND source_type=? AND coalesce(source_url,'')=? AND coalesce(evidence_note,'')=?""",
                (pid or "", bid or "", stype, url or "", note or ""),
            )
            if cur.fetchone():
                report["counts"]["evidence_existing"] += 1
            else:
                rec = {
                    "id": uid("evd", f"evidence|{pid or ''}|{bid or ''}|{stype}|{url or ''}|{norm(note)[:120]}"),
                    "product_id": pid, "brand_id": bid, "variant_id": None, "orderable_variant_id": None,
                    "source_type": stype, "source_title": (r.get("source_title") or r.get("material_family") or None), "source_url": url,
                    "evidence_note": note, "verification_status": status, "verified_by": r.get("verified_by") or None,
                    "verified_at": r.get("verified_at") or None, "created_at": now(), "updated_at": now(),
                }
                cols = cols_cache.setdefault("catalogue_product_evidence", table_cols(cur, "catalogue_product_evidence"))
                data = {k: v for k, v in rec.items() if k in cols}
                cur.execute(f"INSERT INTO catalogue_product_evidence ({', '.join(data.keys())}) VALUES ({', '.join(['?'] * len(data))})", list(data.values()))
                report["counts"]["evidence_inserted"] += 1
        else:
            report["counts"]["evidence_would_insert"] += 1

    # material aliases: preserve review candidates; activate only approved aliases.
    for r in aliases:
        alias = (r.get("alias_name") or "").strip()
        canon_name = (r.get("canonical_material_name") or "").strip()
        cid = (r.get("canonical_material_id") or "").strip()
        if not alias or not canon_name or not cid:
            report["counts"]["alias_invalid_rows"] += 1
            report["warnings"].append({"type": "invalid_alias_row", "row": dict(r)})
            continue
        mid = mid_by_cid.get(cid) or name_to_material.get(norm(canon_name))
        review_status = (r.get("review_status") or "review_recommended").strip() or "review_recommended"
        alias_notes = json.dumps({
            "canonical_material_id": cid,
            "canonical_material_name": canon_name,
            "category": r.get("category"),
            "subcategory": r.get("subcategory"),
            "alias_name": alias,
            "alias_type": r.get("alias_type"),
            "locale": r.get("locale") or "en",
            "review_status": review_status,
            "reason": r.get("reason"),
            "review": "Normalized spelling candidate preserved for review; not auto-verified as a semantic alias.",
        }, ensure_ascii=False)
        queue_review(
            "material_alias_candidate",
            f"alias:{cid}:{uid('alk', norm(alias))}",
            "material_alias",
            mid or cid,
            review_status,
            alias_notes,
        )
        if not mid:
            report["counts"]["alias_unresolved_material"] += 1
            continue
        if review_status.lower() not in {"approved", "verified", "active"}:
            report["counts"]["alias_review_candidate_not_activated"] += 1
            continue
        if norm(alias) == norm(canon_name):
            report["counts"]["alias_skipped_redundant_normalized_variant"] += 1
            continue
        if args.apply:
            cur.execute("SELECT id FROM material_aliases WHERE material_id=? AND lower(alias_name)=lower(?)", (mid, alias))
            if cur.fetchone():
                report["counts"]["alias_existing"] += 1
            else:
                aid = uid("mal", f"alias|{mid}|{norm(alias)}")
                cur.execute(
                    "INSERT INTO material_aliases (id, material_id, alias_name, locale, created_at, updated_at) VALUES (?,?,?,?,?,?)",
                    (aid, mid, alias, r.get("locale") or "en", now(), now()),
                )
                report["counts"]["alias_inserted"] += 1
        else:
            report["counts"]["alias_would_insert"] += 1

    # Variant templates are review-only; do not create products, SKUs or orderable variants.
    for r in variants:
        family = (r.get("material_family") or "").strip()
        source_row = (r.get("source_row") or "").strip()
        template_status = (r.get("orderable_variant_status") or "template_only_needs_verified_product_and_sku").strip()
        verification_status = (r.get("verification_status") or "Needs Verification").strip() or "Needs Verification"
        variant_key = f"variant_template:{source_row}" if source_row else f"variant_template:{uid('vt', norm(family) + '|' + norm(r.get('required_orderable_attributes', '')))}"
        variant_entity = f"vtpl_{source_row}" if source_row else uid("vtpl", norm(family))
        variant_notes = json.dumps({
            "source_sheet": r.get("source_sheet"),
            "source_row": source_row,
            "material_family": family,
            "required_orderable_attributes": r.get("required_orderable_attributes"),
            "orderable_hierarchy_example": r.get("orderable_hierarchy_example"),
            "orderable_variant_status": template_status,
            "verification_status": verification_status,
            "notes": r.get("notes"),
            "review": "Attribute template only; no actual product variant, SKU, price, quantity or orderable record was fabricated.",
        }, ensure_ascii=False)
        queue_review(
            "orderable_variant_template",
            variant_key,
            "variant_template",
            variant_entity,
            template_status,
            variant_notes,
        )

    report["finished_at"] = now()
    if report["errors"]:
        con.rollback()
        report["status"] = "failed_validation"
    elif args.apply:
        con.commit()
        report["status"] = "applied"
    else:
        con.rollback()
        report["status"] = "dry_run_ok"

    # validation summary
    report["validation"] = {
        "mapping_rows": len(mapping),
        "canonical_rows": len(canon),
        "brands_rows": len(brands),
        "products_rows": len(products),
        "evidence_rows": len(evidence),
        "alias_rows": len(aliases),
        "variant_template_rows": len(variants),
        "db_material_count": len(existing_materials),
    }
    out_path = os.path.join(base, "catalogue_import_dry_run_report.json" if args.dry_run else "catalogue_import_apply_report.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2, ensure_ascii=False)
    con.close()
    print(json.dumps({"status": report["status"], "report": out_path, "counts": report["counts"], "errors": len(report["errors"]), "warnings": len(report["warnings"])}, indent=2))
    if report["errors"]:
        sys.exit(1)


if __name__ == "__main__":
    main()
