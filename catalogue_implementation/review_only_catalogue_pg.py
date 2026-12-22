"""Import workbook review metadata only; no live catalogue mutation.
Requires psycopg 3. DSN is read from CATALOGUE_REVIEW_DATABASE_URL or hidden prompt.
Default is transaction rollback; --apply only after confirming exact target.
"""
import argparse, csv, getpass, hashlib, json, os
from collections import Counter
from pathlib import Path
import psycopg
from psycopg.conninfo import conninfo_to_dict

SOURCE = "workbook_master_reconciliation"
ACTIVE = ("materials","material_aliases","catalogue_brands","catalogue_products",
          "catalogue_product_variants","catalogue_orderable_variants","catalogue_product_evidence",
          "catalogue_material_product_links")
TABLE = "public.catalogue_source_mappings"
KEY = ("source_system","source_record_type","source_record_key","canonical_entity_type","canonical_entity_id")
REQUIRED = ("id",*KEY,"mapping_status","notes","created_at","updated_at")

def uid(prefix,key):
    return prefix+"_"+hashlib.sha1(key.encode()).hexdigest()[:24]
def norm(value):
    return " ".join((value or "").strip().lower().split())
def load(base, filename):
    with (base/filename).open(encoding="utf-8-sig",newline="") as f:
        return list(csv.DictReader(f))
def build(base, existing):
    out=[]
    canonical=set()
    material=set()
    mids={}
    keys=set()
    def queue(stype,key,etype,eid,status,notes,rid=None):
        rid=rid or uid("csm",f"review|{stype}|{key}|{etype}|{eid}")
        natural=(SOURCE,stype,key,etype,eid)
        if natural in keys: raise ValueError(f"Duplicate review record: {stype}/{key}")
        keys.add(natural)
        out.append((rid,*natural,status,json.dumps(notes,ensure_ascii=False)))
    for r in load(base,"catalogue_db_material_mapping.csv"):
        cid,mid=r["canonical_material_id"],r["existing_db_material_id"]
        if cid in canonical or (mid and mid in material): raise ValueError("Duplicate canonical or mapped database ID")
        canonical.add(cid)
        if mid:
            material.add(mid)
            expected=tuple(r[k] for k in ("existing_db_category_id","existing_db_subcategory_id","existing_db_name","existing_db_spec","existing_db_unit"))
            if r["mapping_status"]!="matched_unique_preserve_id" or existing.get(mid)!=expected+ (True,r['category'],r['subcategory'],r['existing_db_category_id']):
                raise ValueError("DB canonical identity or active state differs for "+mid)
            mids[cid]=mid
            queue("canonical_material",cid,"material",mid,r["mapping_status"],r,uid("csm",f"mapping|material|{cid}|{mid}"))
        else:
            if r["mapping_status"]!="unmatched_new_canonical_candidate": raise ValueError("Unexpected unmatched status")
            queue("canonical_material_candidate","canonical:"+cid,"material_candidate",cid,"unmatched_new_canonical_candidate",r)
    canon_csv=load(base,"catalogue_canonical_materials.csv")
    if len(canon_csv)!=len(canonical) or {r["canonical_material_id"] for r in canon_csv}!=canonical:
        raise ValueError("Canonical workbook and mapping ID sets differ")
    for r in load(base,"catalogue_brands.csv"):
        name=r["brand_or_manufacturer"]
        queue("brand_candidate","brand:"+uid("brk",norm(r["material_family"])+"|"+norm(name)),
              "brand",uid("brd","brand|"+norm(name)+"|"),"Needs Verification",r)
    for r in load(base,"catalogue_products.csv"):
        n=r["source_row"]
        queue("product_evidence_candidate","product_evidence:"+n,"product_evidence","pev_"+n,"Needs Verification",r)
    for r in load(base,"catalogue_aliases.csv"):
        cid=r["canonical_material_id"]
        if cid not in canonical: raise ValueError("Unknown alias canonical ID")
        queue("material_alias_candidate","alias:"+cid+":"+uid("alk",norm(r["alias_name"])),
              "material_alias",mids.get(cid,cid),"review_recommended",r)
    for r in load(base,"catalogue_orderable_variants.csv"):
        n=r["source_row"]
        queue("orderable_variant_template","variant_template:"+n,"variant_template","vtpl_"+n,"template_only_needs_verified_product_and_sku",r)
    expected=Counter({"canonical_material":6319,"canonical_material_candidate":864,"brand_candidate":212,
                      "product_evidence_candidate":9,"material_alias_candidate":3450,"orderable_variant_template":26})
    actual=Counter(r[2] for r in out)
    if actual!=expected: raise ValueError(f"Workbook counts changed: {actual}")
    return out

def validate_schema(cur):
    for table, cols in {
        "catalogue_source_mappings": REQUIRED,
        "materials": ("id","category_id","subcategory_id","name","spec","unit","is_active"),
        "material_categories": ("id","name"),
        "material_subcategories": ("id","name","category_id"),
    }.items():
        cur.execute("""SELECT column_name FROM information_schema.columns
                    WHERE table_schema='public' AND table_name=%s""",(table,))
        missing=set(cols)-{r[0] for r in cur}
        if missing: raise ValueError(f"Missing columns in public.{table}: {sorted(missing)}")
    cur.execute("""SELECT array_agg(a.attname ORDER BY k.ordinality)
        FROM pg_index i JOIN pg_class t ON t.oid=i.indrelid JOIN pg_namespace n ON n.oid=t.relnamespace
        CROSS JOIN LATERAL unnest(i.indkey) WITH ORDINALITY k(attnum,ordinality)
        JOIN pg_attribute a ON a.attrelid=t.oid AND a.attnum=k.attnum
        WHERE n.nspname='public' AND t.relname='catalogue_source_mappings'
          AND i.indisunique AND i.indisvalid AND i.indpred IS NULL AND i.indexprs IS NULL
        GROUP BY i.indexrelid""")
    indexes=[tuple(r[0]) for r in cur]
    if KEY not in indexes or ("id",) not in indexes:
        raise ValueError("Missing review natural-key unique index or ID primary key")
    for name in ACTIVE:
        cur.execute("SELECT to_regclass(%s)",("public."+name,))
        if not cur.fetchone()[0]: raise ValueError("Missing active table public."+name)

def run():
    p=argparse.ArgumentParser()
    p.add_argument("--catalogue-dir",type=Path,required=True)
    p.add_argument("--expected-host",required=True)
    p.add_argument("--expected-db",required=True)
    p.add_argument("--allow-production",action="store_true")
    p.add_argument("--apply",action="store_true")
    a=p.parse_args()
    dsn=os.environ.get("CATALOGUE_REVIEW_DATABASE_URL") or getpass.getpass("PostgreSQL URL (hidden): ")
    info=conninfo_to_dict(dsn)
    host=info.get("host","")
    dbname=info.get("dbname","")
    if host!=a.expected_host or dbname!=a.expected_db or not host or "," in host or info.get("hostaddr") or info.get("service"):
        p.error("DSN must match the exact named host and database; no hostaddr/service/multi-host")
    if any(os.environ.get(k) for k in ("PGHOSTADDR","PGSERVICE","PGOPTIONS")) or info.get("options"):
        p.error("Ambiguous libpq connection overrides are not allowed")
    local=host in ("127.0.0.1","::1")
    if not local and (not a.allow_production or info.get("sslmode") not in ("verify-full",)):
        p.error("Remote target requires --allow-production and sslmode=verify-full")
    if local and not dbname.startswith("nb_test_"):
        p.error("Local target must be explicitly disposable (nb_test_ prefix)")
    if a.apply:
        if input(f"Type exact target {host}/{dbname}: ")!=host+"/"+dbname or input("Type APPLY REVIEW METADATA: ")!="APPLY REVIEW METADATA":
            p.error("Confirmation did not match")
    with psycopg.connect(dsn,connect_timeout=10) as db:
        with db.cursor() as cur:
            cur.execute("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ")
            cur.execute("SET LOCAL lock_timeout='10s'")
            cur.execute("SET LOCAL statement_timeout='180s'")
            cur.execute("SELECT current_database(), inet_server_addr()::text, current_user")
            actual,addr,user=cur.fetchone()
            if actual!=dbname or not addr:
                raise ValueError("Connected target mismatch")
            # Driver verifies the explicitly named remote hostname; local Docker TCP may use bridge IP.
            print(json.dumps({"target_host":host,"database":actual,"server_address":addr,"mode":"apply" if a.apply else "rollback_dry_run"}))
            validate_schema(cur)
            cur.execute("LOCK TABLE public.material_categories,public.material_subcategories,public.materials IN SHARE MODE")
            cur.execute("LOCK TABLE public.catalogue_source_mappings IN SHARE ROW EXCLUSIVE MODE")
            cur.execute("""SELECT m.id,m.category_id,m.subcategory_id,m.name,coalesce(m.spec,''),m.unit,m.is_active,
                c.name,s.name,s.category_id FROM public.materials m
                JOIN public.material_categories c ON c.id=m.category_id
                JOIN public.material_subcategories s ON s.id=m.subcategory_id""")
            rows=build(a.catalogue_dir,{r[0]:r[1:] for r in cur})
            before={}
            for t in (*ACTIVE,"catalogue_source_mappings"):
                cur.execute("SELECT count(*) FROM public."+t)
                before[t]=cur.fetchone()[0]
            cur.execute("CREATE TEMP TABLE cb_review_import ON COMMIT DROP AS SELECT id,source_system,source_record_type,source_record_key,canonical_entity_type,canonical_entity_id,mapping_status,notes FROM public.catalogue_source_mappings WITH NO DATA")
            with cur.copy("COPY pg_temp.cb_review_import FROM STDIN") as copy:
                for row in rows: copy.write_row(row)
            cur.execute("""SELECT incoming.source_record_type,incoming.source_record_key FROM pg_temp.cb_review_import incoming
                JOIN public.catalogue_source_mappings old
                ON old.source_system=incoming.source_system AND old.source_record_type=incoming.source_record_type
                AND old.source_record_key=incoming.source_record_key AND old.canonical_entity_type=incoming.canonical_entity_type
                WHERE old.canonical_entity_id<>incoming.canonical_entity_id LIMIT 1""")
            conflict=cur.fetchone()
            if conflict: raise ValueError(f"Conflicting existing review target: {conflict}")
            cur.execute("""INSERT INTO public.catalogue_source_mappings
             (id,source_system,source_record_type,source_record_key,canonical_entity_type,canonical_entity_id,mapping_status,notes,created_at,updated_at)
             SELECT id,source_system,source_record_type,source_record_key,canonical_entity_type,canonical_entity_id,mapping_status,notes,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP
             FROM pg_temp.cb_review_import
             ON CONFLICT(source_system,source_record_type,source_record_key,canonical_entity_type,canonical_entity_id) DO NOTHING
             RETURNING source_record_type""")
            inserted=Counter(r[0] for r in cur)
            after={}
            for t in before:
                cur.execute("SELECT count(*) FROM public."+t)
                after[t]=cur.fetchone()[0]
            if any(before[t]!=after[t] for t in ACTIVE): raise ValueError("Active catalogue table count changed")
            if after["catalogue_source_mappings"]-before["catalogue_source_mappings"]!=sum(inserted.values()):
                raise ValueError("Review insert count mismatch")
            expected=Counter(r[2] for r in rows)
            print(json.dumps({"review_rows":len(rows),"inserted":inserted,"already_present":expected-inserted,"before":before,"after_transaction":after},indent=2))
        if a.apply: db.commit()
        else: db.rollback()
if __name__=="__main__": run()
