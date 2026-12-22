"""Run against a fresh local C1 test clone. Roll back the entire rehearsal."""
import json
import os

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import text
from sqlalchemy.orm import Session

from packages.seed.material_aliases import SOURCE, reviewed_pairs, seed_material_aliases
from packages.seed.reconcile_material_aliases import local_engine, read_csv, reconcile


@pytest.fixture(scope="module")
def corrected():
    if not os.environ.get("TEST_POSTGRES_DSN"):
        pytest.skip("Requires a disposable C2.1 PostgreSQL clone")
    engine = local_engine()
    with Session(engine) as db:
        try:
            # A single transaction keeps the test independent of the website clone.
            tables = ("materials", "material_categories", "material_subcategories",
                      "requirements", "requirement_line_items", "rfqs", "rfq_line_items",
                      "quotes", "quote_line_items", "purchase_orders", "purchase_order_items")
            def snapshot():
                return {t: db.execute(text(f"select to_jsonb(r)::text from {t} r order by id")).scalars().all()
                        for t in tables}

            before = snapshot()
            assert len(before["materials"]) == 6319
            assert db.scalar(text("select count(*) from material_aliases")) == 290
            assert reconcile(db) == {"held": 268, "added": 30, "active": 52}
            assert reconcile(db) == {"held": 0, "added": 0, "active": 52}
            assert seed_material_aliases(db) == 0
            assert before == snapshot()
            yield db
        finally:
            db.rollback()
    engine.dispose()


def test_seed_decisions_cover_exact_c1_pairs():
    rows = json.loads(SOURCE.read_text(encoding="utf-8"))
    review = read_csv("catalogue-c21/alias-review.csv")
    old = {(r["db_id"], label) for r in read_csv("catalogue-c1/database-materials.csv")
           for label in r["pg_aliases"].split(" | ") if label}
    kept = {(r["material_id"], r["alias_name"]) for r in rows if r["source"] == "legacy"}
    held = {(r["material_id"], r["alias_name"]) for r in review}
    assert len(old) == 290 and len(kept) == 22 and len(held) == 268
    assert kept.isdisjoint(held) and kept | held == old
    assert sum(r["reason"].startswith("review:") for r in review) == 37


def test_reviewed_workbook_scope():
    # Alias labels and staging identities from Aliases rows 34-37, 774-777, 781-784.
    groups = {
        "M-38A2AF5B67E2": ("athangudi cement tile", "Athangudi handmade tile",
                           "Athangudi tile", "Athangudi tile flooring"),
        "M-1FC4B964228A": ("OPC",), "M-D66265243A2A": ("PPC",), "M-A8EABF7EC4F6": ("PSC",),
        "M-DD7AE3037AAE": ("TMT",), "M-6C80606D7CBB": ("CPVC",), "M-ED6D0691F390": ("MCB",),
        "M-56103E030AC6": ("RMC",), "M-1B54C7CFFECC": ("AAC",),
    }
    expected = {(r["db_id"], label) for r in read_csv("catalogue-c1/database-materials.csv")
                for label in groups.get(r["staging_group"], ())
                if label.casefold() != r["name"].casefold()}
    rows = json.loads(SOURCE.read_text(encoding="utf-8"))
    assert {(r["material_id"], r["alias_name"]) for r in rows if r["source"] != "legacy"} == expected


def test_all_aliases_and_history(corrected):
    rows = json.loads(SOURCE.read_text(encoding="utf-8"))
    c1 = {r["db_id"]: r for r in read_csv("catalogue-c1/database-materials.csv")}
    for row in rows:
        assert row["staging_group"] == c1[row["material_id"]]["staging_group"]
    assert len({r["source"] for r in rows if r["source"] != "legacy"}) == 12
    active = corrected.execute(text("select id, material_id, alias_name, locale from material_aliases")).all()
    assert set(active) == {(r["id"], r["material_id"], r["alias_name"], r["locale"]) for r in rows}
    assert len({(mid, name.casefold()) for _, mid, name, _ in active}) == 52
    assert corrected.scalar(text("select count(*) from material_alias_records")) == 320
    for child, fk, parent in [
        ("requirement_line_items", "requirement_id", "requirements"),
        ("rfqs", "requirement_id", "requirements"),
        ("rfq_line_items", "rfq_id", "rfqs"),
        ("quotes", "rfq_id", "rfqs"),
        ("quote_line_items", "quote_id", "quotes"),
        ("purchase_orders", "quote_id", "quotes"),
        ("purchase_order_items", "purchase_order_id", "purchase_orders"),
        ("purchase_order_items", "quote_line_item_id", "quote_line_items"),
        *((t, "requirement_line_item_id", "requirement_line_items")
          for t in ("rfq_line_items", "quote_line_items", "purchase_order_items")),
        *((t, "material_id", "materials")
          for t in ("requirement_line_items", "quote_line_items", "purchase_order_items")),
    ]:
        assert corrected.scalar(text(f"""
            select count(*) from {child} c left join {parent} p on p.id=c.{fk}
            where c.{fk} is not null and p.id is null
        """)) == 0


def test_reject_wrong_entity_or_placement(corrected):
    from packages.db.models import Material
    row = next(r for r in json.loads(SOURCE.read_text(encoding="utf-8")) if r["alias_name"] == "PPC Cement")
    mid = row["material_id"]
    items = {mid: corrected.get(Material, mid)}
    assert len(reviewed_pairs([row, row], items)) == 1
    for changed in ({"entity_type": "equipment"}, {"material_id": "mat_001224"},
                    {"subcategory_id": "sub_0001"}, {"material_name": "Athangudi cement tile"}):
        with pytest.raises(ValueError):
            reviewed_pairs([{**row, **changed}], items)


@pytest.mark.parametrize("query,ids", [
    ("PPC Cement", [114, 4889]), ("OPC 53 Cement", [113, 4888]),
    ("Simintu", [113, 114, 115, 4888, 4889, 4890]),
    ("Athangudi", [1224, 1373, 2060, 2090, 2167]),
    ("Athangudi cement tile", [1224, 1373, 2060, 2090, 2167]),
    ("Chengaal", [165]), ("Plastic Paint", [1298, 5294]), ("Kambi", [205]),
    ("RMC", [127, 4917]), ("MCB", [3912]),
])
def test_pg_search(corrected, query, ids):
    from apps.api.src.modules.catalogue import router
    from packages.db.session import get_db
    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_db] = lambda: corrected
    with TestClient(app) as client:
        for path in ("/catalogue/materials", "/catalogue/materials/search"):
            response = client.get(path, params={"q": query})
            assert response.status_code == 200
            data = response.json()
            assert data["total"] == len(ids)
            assert {r["id"] for r in data["items"]} == {f"mat_{mid:06}" for mid in ids}
