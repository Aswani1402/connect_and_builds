import json, os, shutil, tempfile
from pathlib import Path

ROOT = Path(r"C:\Users\Aswini_Ayappan\OneDrive\Desktop\najil_builds\NanjilBuilds_catalogue_implementation")
SRC = ROOT / "catalogue_implementation" / "_tmp" / "legacy_migrated.db"
TMP = Path(tempfile.mkdtemp(prefix="nb_seltest_"))
DB = TMP / "test.db"
shutil.copy2(SRC, DB)

for k in ["DATABASE_URL","DATABASE_URL_UNPOOLED","DIRECT_URL","POSTGRES_URL","POSTGRES_URL_NON_POOLING","NEON_DATABASE_URL","NEON_POSTGRES_URL"]:
    os.environ[k] = f"sqlite:///{DB.as_posix()}"
os.environ.setdefault("JWT_SECRET_KEY", "test_secret_1234567890")
os.environ.setdefault("SECRET_KEY", "test_secret_1234567890")
os.environ.setdefault("ENVIRONMENT", "test")

from fastapi.testclient import TestClient
from apps.api.src.main import app
from packages.db.session import SessionLocal
from packages.db.models import Material, Organization, User
from apps.api.src.core.security import hash_password, create_access_token

client = TestClient(app)

results = {"tests": [], "ok": True}

def record(name, passed, detail=""):
    results["tests"].append({"name": name, "passed": passed, "detail": detail})
    if not passed:
        results["ok"] = False


def auth_headers():
    db = SessionLocal()
    try:
        org = db.query(Organization).filter(Organization.id == "org_test_sel").first()
        if not org:
            org = Organization(id="org_test_sel", name="Test Builder", org_type="builder", is_active=True)
            db.add(org)
            db.flush()
        user = db.query(User).filter(User.email == "seltest@example.com").first()
        if not user:
            user = User(id="usr_seltest", org_id=org.id, name="Sel Test", email="seltest@example.com", phone="9000000001", password_hash=hash_password("Pass@12345"), role="buyer", is_active=True, token_version=0)
            db.add(user)
            db.commit()
        token = create_access_token({"sub": user.id, "org_id": org.id, "role": user.role, "org_type": "builder"})
        return {"Authorization": f"Bearer {token}"}
    finally:
        db.close()


headers = auth_headers()

# 1) material-only requirement
try:
    db = SessionLocal(); mat = db.query(Material).first(); db.close()
    payload = {"title": "Material only test", "delivery_address": "Site", "items": [{"material_id": mat.id, "material_name": mat.name, "subcategory_name": "General", "quantity": 2, "unit": mat.unit or "Unit", "spec_notes": "test"}]}
    r = client.post("/api/v1/procurement/requirements", json=payload, headers=headers)
    body = r.json() if r.content else {}
    rid = body.get("id") or body.get("requirement_id")
    ok = r.status_code in (200, 201) and bool(rid)
    detail = f"status={r.status_code} id={rid}"
    if ok:
        g = client.get(f"/api/v1/procurement/requirements/{rid}", headers=headers)
        gbody = g.json() if g.content else {}
        items = gbody.get("items") or gbody.get("line_items") or []
        ok = g.status_code == 200 and len(items) >= 1 and items[0].get("product_id") is None
        detail += f" get={g.status_code} items={len(items)} product_id={items[0].get('product_id') if items else None}"
    record("material_only_requirement_create_get", ok, detail)
except Exception as e:
    record("material_only_requirement_create_get", False, str(e))

# 2) invalid product reference rejected
try:
    db = SessionLocal(); mat = db.query(Material).first(); db.close()
    payload = {"title": "Bad product", "delivery_address": "Site", "items": [{"material_id": mat.id, "material_name": mat.name, "subcategory_name": "General", "quantity": 1, "unit": "Unit", "product_id": "prd_nonexistent"}]}
    r = client.post("/api/v1/procurement/requirements", json=payload, headers=headers)
    record("invalid_product_rejected", r.status_code == 400, f"status={r.status_code} body={r.text[:300]}")
except Exception as e:
    record("invalid_product_rejected", False, str(e))

# 3) inactive/non-existent orderable variant rejected
try:
    db = SessionLocal(); mat = db.query(Material).first(); db.close()
    payload = {"title": "Bad variant", "delivery_address": "Site", "items": [{"material_id": mat.id, "material_name": mat.name, "subcategory_name": "General", "quantity": 1, "unit": "Unit", "orderable_variant_id": "ovr_nonexistent"}]}
    r = client.post("/api/v1/procurement/requirements", json=payload, headers=headers)
    record("invalid_orderable_variant_rejected", r.status_code == 400, f"status={r.status_code} body={r.text[:300]}")
except Exception as e:
    record("invalid_orderable_variant_rejected", False, str(e))

out = ROOT / "catalogue_implementation" / "selection_smoke_results.json"
out.write_text(json.dumps(results, indent=2), encoding="utf-8")
print(json.dumps(results, indent=2))
