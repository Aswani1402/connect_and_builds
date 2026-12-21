import os
import sys
import json
import tempfile
import subprocess
from pathlib import Path
from collections import Counter

ROOT = Path(__file__).resolve().parents[1]
TMP = Path(tempfile.mkdtemp(prefix="nb_phase2_cat_"))
DB = TMP / "phase2_catalogue.db"
DB_URL = f"sqlite:///{DB.as_posix()}"

for k in ["DATABASE_URL", "DATABASE_URL_UNPOOLED", "DIRECT_URL", "POSTGRES_URL", "POSTGRES_URL_NON_POOLING", "NEON_DATABASE_URL", "NEON_POSTGRES_URL"]:
    os.environ[k] = DB_URL
os.environ.setdefault("JWT_SECRET_KEY", "phase2_test_secret_1234567890")
os.environ.setdefault("SECRET_KEY", "phase2_test_secret_1234567890")
os.environ.setdefault("ENVIRONMENT", "test")

sys.path.insert(0, str(ROOT))
os.chdir(ROOT)

from alembic.config import Config
from alembic import command

cfg = Config(str(ROOT / "packages/db/alembic.ini"))
cfg.set_main_option("script_location", str(ROOT / "packages/db/alembic"))
cfg.set_main_option("sqlalchemy.url", DB_URL)
command.upgrade(cfg, "head")

from packages.db.session import SessionLocal, engine
from packages.seed.seed_db import seed_database
from packages.db.models import (
    Organization, User, Material, MaterialAlias, Category, Subcategory,
    VendorMaterialMapping, VendorAlias,
)
from packages.db.models.catalogue_hierarchy import (
    Brand, CatalogueProduct, CatalogueSourceMapping,
)
from apps.api.src.core.security import hash_password, create_access_token
from fastapi.testclient import TestClient
from apps.api.src.main import app

results = []

def rec(name, ok, detail=""):
    results.append({"name": name, "ok": bool(ok), "detail": str(detail)[:500]})
    print(("PASS" if ok else "FAIL") + " " + name + (" :: " + str(detail)[:300] if detail else ""))

def counts(db):
    from sqlalchemy import func
    type_counts = dict(db.query(CatalogueSourceMapping.source_record_type, func.count(CatalogueSourceMapping.id)).group_by(CatalogueSourceMapping.source_record_type).all())
    status_counts = dict(db.query(CatalogueSourceMapping.mapping_status, func.count(CatalogueSourceMapping.id)).group_by(CatalogueSourceMapping.mapping_status).all())
    return {
        "materials": db.query(Material).count(),
        "categories": db.query(Category).count(),
        "subcategories": db.query(Subcategory).count(),
        "material_aliases": db.query(MaterialAlias).count(),
        "brands": db.query(Brand).count(),
        "products": db.query(CatalogueProduct).count(),
        "source_mappings": db.query(CatalogueSourceMapping).count(),
        "vendor_material_mappings": db.query(VendorMaterialMapping).count(),
        "vendor_aliases": db.query(VendorAlias).count(),
        "source_mapping_types": type_counts,
        "source_mapping_statuses": status_counts,
    }

print("Seeding disposable catalogue/vendors from repository JSON...")
seed_database()

db = SessionLocal()
before = counts(db)
first_mat = db.query(Material).first()
first_brand = db.query(Brand).first()
db.close()
engine.dispose()

rec("disposable_seed_counts", before["materials"] == 6319 and before["categories"] == 10 and before["subcategories"] == 184,
    f"materials={before['materials']} categories={before['categories']} subcategories={before['subcategories']} vendor_mappings={before['vendor_material_mappings']} vendor_aliases={before['vendor_aliases']}")

importer_cmd = [sys.executable, "catalogue_implementation/import_catalogue.py", "--db", str(DB), "--apply", "--catalogue-dir", "catalogue_implementation"]
first_run = subprocess.run(importer_cmd, cwd=ROOT, capture_output=True, text=True, env=os.environ.copy(), timeout=300)
if first_run.returncode != 0:
    print(first_run.stdout)
    print(first_run.stderr)
rec("importer_first_apply", first_run.returncode == 0, f"exit={first_run.returncode} stdout={first_run.stdout[-300:]} stderr={first_run.stderr[-300:]}")

db = SessionLocal()
after_first = counts(db)
db.close()
engine.dispose()

second_run = subprocess.run(importer_cmd, cwd=ROOT, capture_output=True, text=True, env=os.environ.copy(), timeout=300)
if second_run.returncode != 0:
    print(second_run.stdout)
    print(second_run.stderr)
rec("importer_second_apply_idempotent", second_run.returncode == 0, f"exit={second_run.returncode} stdout={second_run.stdout[-300:]} stderr={second_run.stderr[-300:]}")

db = SessionLocal()
after_second = counts(db)

expected_types = {
    "canonical_material": 6319,
    "canonical_material_candidate": 864,
    "brand_candidate": 212,
    "material_alias_candidate": 3450,
    "product_evidence_candidate": 9,
    "orderable_variant_template": 26,
}
review_total = 864 + 212 + 3450 + 9 + 26
expected_source_total = 6319 + review_total

rec("actual_import_counts",
    after_second["materials"] == 6319 and after_second["categories"] == 10 and after_second["subcategories"] == 184 and
    after_second["source_mappings"] == expected_source_total and
    after_second["source_mapping_types"].get("canonical_material") == 6319 and
    after_second["source_mapping_types"].get("canonical_material_candidate") == 864 and
    after_second["source_mapping_types"].get("brand_candidate") == 212 and
    after_second["source_mapping_types"].get("material_alias_candidate") == 3450 and
    after_second["source_mapping_types"].get("product_evidence_candidate") == 9 and
    after_second["source_mapping_types"].get("orderable_variant_template") == 26 and
    after_second["products"] == 0,
    json.dumps(after_second, ensure_ascii=False, default=str))

rec("repeated_import_no_duplicates",
    after_first["source_mappings"] == after_second["source_mappings"] and
    after_first["brands"] == after_second["brands"] and
    after_first["products"] == after_second["products"] and
    after_first["material_aliases"] == after_second["material_aliases"] and
    after_first["materials"] == after_second["materials"],
    f"first={after_first['source_mappings']}/{after_first['brands']}/{after_first['products']} second={after_second['source_mappings']}/{after_second['brands']}/{after_second['products']}")

rec("vendor_mappings_and_aliases_preserved",
    before["vendor_material_mappings"] == after_second["vendor_material_mappings"] and
    before["vendor_aliases"] == after_second["vendor_aliases"],
    f"vendor_mappings {before['vendor_material_mappings']}->{after_second['vendor_material_mappings']}; vendor_aliases {before['vendor_aliases']}->{after_second['vendor_aliases']}")

report_path = ROOT / "catalogue_implementation/catalogue_import_apply_report.json"
report = json.loads(report_path.read_text(encoding="utf-8")) if report_path.exists() else {}
report_counts = report.get("counts", {})
rec("unresolved_records_reported",
    report_counts.get("unmatched_canonical_kept_for_review") == 864 and
    report_counts.get("product_skipped_unresolved_material") == 9 and
    report_counts.get("alias_review_candidate_not_activated") == 3450 and
    len(report.get("warnings", [])) >= 9 and report.get("errors", []) == [],
    f"counts={ {k: report_counts.get(k) for k in ['unmatched_canonical_kept_for_review','product_skipped_unresolved_material','alias_review_candidate_not_activated','brand_updated','review_queue_total']} } warnings={len(report.get('warnings', []))} errors={len(report.get('errors', []))}")

mat = db.query(Material).first()
brand = db.query(Brand).first()
mat_id = mat.id
mat_name = mat.name
mat_category_id = mat.category_id
mat_subcategory_id = mat.subcategory_id
brand_id = brand.id if brand else None
if not db.query(MaterialAlias).filter(MaterialAlias.alias_name == "phase2 approved alias").first():
    db.add(MaterialAlias(id="mal_phase2_test", material_id=mat_id, alias_name="phase2 approved alias", locale="en"))
if brand_id and not db.query(CatalogueProduct).filter(CatalogueProduct.id == "prd_phase2_test").first():
    db.add(CatalogueProduct(
        id="prd_phase2_test", material_id=mat_id, brand_id=brand_id,
        name="Phase2 Test Product", normalized_name="phase2 test product",
        verification_status="Needs Verification", is_active=True, is_orderable=False,
    ))
db.commit()

org = Organization(id="org_admin_phase2", name="Phase2 Admin", slug="phase2-admin", org_type="admin", is_active=True)
db.add(org)
db.flush()
admin = User(id="usr_admin_phase2", org_id=org.id, full_name="Phase2 Admin", email="admin_phase2@test.local",
             phone="9000000099", hashed_password=hash_password("Pass@12345"), role="admin", is_active=True, token_version=0)
db.add(admin)
db.commit()
admin_token = create_access_token({"sub": admin.id, "org_id": org.id, "role": admin.role, "org_type": "admin"})
alias_review = db.query(CatalogueSourceMapping).filter(
    CatalogueSourceMapping.source_record_type == "material_alias_candidate",
    CatalogueSourceMapping.canonical_entity_id.like("mat_%"),
).first()
alias_review_id = alias_review.id if alias_review else None
alias_material_id = alias_review.canonical_entity_id if alias_review else None
alias_review_name = None
if alias_review and alias_review.notes:
    try:
        alias_review_name = json.loads(alias_review.notes).get("alias_name")
    except Exception:
        alias_review_name = None
db.close()

client = TestClient(app)
admin_headers = {"Authorization": f"Bearer {admin_token}"}

r = client.get("/api/v1/catalogue/categories")
cats = r.json() if r.status_code == 200 else []
subtotal = sum(c.get("subcategories_count", 0) for c in cats) if isinstance(cats, list) else 0
rec("category_and_subcategory_api", r.status_code == 200 and len(cats) == 10 and subtotal == 184, f"status={r.status_code} categories={len(cats) if isinstance(cats, list) else 'n/a'} subcategories_sum={subtotal}")

r = client.get("/api/v1/catalogue/materials", params={"q": mat_name, "limit": 20})
body = r.json() if r.status_code == 200 else {}
items = body.get("items", []) if isinstance(body, dict) else []
rec("material_name_search", r.status_code == 200 and body.get("total", 0) >= 1 and any(i.get("id") == mat_id for i in items), f"status={r.status_code} total={body.get('total') if isinstance(body, dict) else None} first={items[0].get('name') if items else None}")

r = client.get("/api/v1/catalogue/materials", params={"q": "phase2 approved alias", "limit": 20})
body = r.json() if r.status_code == 200 else {}
items = body.get("items", []) if isinstance(body, dict) else []
rec("approved_alias_search", r.status_code == 200 and any(i.get("id") == mat_id for i in items), f"status={r.status_code} total={body.get('total') if isinstance(body, dict) else None}")

r = client.get("/api/v1/catalogue/materials", params={"category_id": mat_category_id, "limit": 200})
body = r.json() if r.status_code == 200 else {}
items = body.get("items", []) if isinstance(body, dict) else []
rec("category_filter", r.status_code == 200 and body.get("total", 0) > 0 and all(i.get("category_id") == mat_category_id for i in items), f"status={r.status_code} total={body.get('total') if isinstance(body, dict) else None}")

r = client.get("/api/v1/catalogue/materials", params={"subcategory_id": mat_subcategory_id, "limit": 200})
body = r.json() if r.status_code == 200 else {}
items = body.get("items", []) if isinstance(body, dict) else []
rec("subcategory_filter", r.status_code == 200 and body.get("total", 0) > 0 and all(i.get("subcategory_id") == mat_subcategory_id for i in items), f"status={r.status_code} total={body.get('total') if isinstance(body, dict) else None}")

r = client.get("/api/v1/catalogue/materials", params={"brand_id": brand_id, "limit": 200})
body = r.json() if r.status_code == 200 else {}
items = body.get("items", []) if isinstance(body, dict) else []
rec("brand_filter_when_product_available", r.status_code == 200 and any(i.get("id") == mat_id for i in items), f"status={r.status_code} brand={brand_id} total={body.get('total') if isinstance(body, dict) else None}")

r = client.get("/api/v1/catalogue/materials", params={"product_id": "prd_phase2_test", "limit": 200})
body = r.json() if r.status_code == 200 else {}
items = body.get("items", []) if isinstance(body, dict) else []
rec("product_filter_when_available", r.status_code == 200 and any(i.get("id") == mat_id for i in items), f"status={r.status_code} total={body.get('total') if isinstance(body, dict) else None}")

r = client.get("/api/v1/admin/catalogue/review", headers=admin_headers)
review = r.json() if r.status_code == 200 else {}
rc = review.get("counts", {})
rt = review.get("review_counts_by_type", {})
rec("admin_catalogue_review_queue",
    r.status_code == 200 and rc.get("review_queue_total") == review_total and
    rt.get("canonical_material_candidate") == 864 and rt.get("brand_candidate") == 212 and
    rt.get("material_alias_candidate") == 3450 and rt.get("product_evidence_candidate") == 9 and
    rt.get("orderable_variant_template") == 26 and rc.get("brands_needs_verification") == rc.get("brands_total"),
    f"status={r.status_code} counts={json.dumps(rc, ensure_ascii=False)} types={json.dumps(rt, ensure_ascii=False)}")

if alias_review_id and alias_review_name:
    ar = client.post(
        f"/api/v1/admin/catalogue/review/source-mappings/{alias_review_id}/transition",
        json={"action": "approve", "reason": "Phase2 disposable test approval"},
        headers=admin_headers,
    )
    ab = ar.json() if ar.content else {}
    sr = client.get("/api/v1/catalogue/materials", params={"q": alias_review_name, "limit": 20})
    sb = sr.json() if sr.status_code == 200 else {}
    sitems = sb.get("items", []) if isinstance(sb, dict) else []
    alias_search_ok = any(i.get("id") == alias_material_id for i in sitems)
    check_db = SessionLocal()
    db_alias = check_db.query(MaterialAlias).filter(
        MaterialAlias.material_id == alias_material_id,
        MaterialAlias.alias_name == alias_review_name,
    ).first()
    check_db.close()
    rec(
        "admin_alias_review_approval_and_search",
        ar.status_code == 200 and ab.get("mapping_status") == "approved" and alias_search_ok and db_alias is not None,
        f"transition={ar.status_code} status={ab.get('mapping_status')} search={sr.status_code} total={sb.get('total') if isinstance(sb, dict) else None} db_alias={db_alias is not None} alias={alias_review_name}",
    )
else:
    rec("admin_alias_review_approval_and_search", False, "no resolved alias review candidate found")

passed = sum(1 for x in results if x["ok"])
failed = len(results) - passed
out = {"passed": passed, "failed": failed, "total": len(results), "db": str(DB), "results": results, "counts_after_import": after_second, "report_counts": report_counts}
(ROOT / "catalogue_implementation/phase2_catalogue_test_results.json").write_text(json.dumps(out, indent=2, ensure_ascii=False), encoding="utf-8")
print(f"SUMMARY {passed} passed {failed} failed total {len(results)}")
sys.exit(1 if failed else 0)
