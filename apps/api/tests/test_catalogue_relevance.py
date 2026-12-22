"""Run both HTTP routes on an isolated copy of the checked-in catalogue."""
import csv
import json
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient
from sqlalchemy import create_engine
from sqlalchemy.orm import Session
import os
import uuid
from sqlalchemy.engine import make_url

from apps.api.src.modules.catalogue import router
from packages.db.models import (
    Brand, Category, Subcategory, Material, Manufacturer, CatalogueProduct,
    CatalogueProductVariant, CatalogueProductSpec,
)
from packages.db.models.base import Base
from packages.db.session import get_db

ROOT = Path(__file__).resolve().parents[3]
CASES = json.loads((ROOT / "tests/catalogue_search_cases.json").read_text(encoding="utf-8"))


@pytest.fixture(scope="module")
def catalogue():
    dsn = os.environ.get("TEST_POSTGRES_DSN")
    if not dsn:
        pytest.skip("Requires a disposable local PostgreSQL database")
    url = make_url(dsn)
    assert url.host == "127.0.0.1" and url.database.startswith("nb_test_") and not url.query
    schema = "search_" + uuid.uuid4().hex
    engine = create_engine(url, connect_args={"options": "-c search_path=" + schema})
    with engine.begin() as connection:
        connection.exec_driver_sql("create schema " + schema)
    Base.metadata.create_all(engine)
    snapshot = json.loads((ROOT / "apps/web/src/data/catalogue.json").read_text(encoding="utf-8"))
    with Session(engine) as db:
        for model, key in [(Category, "categories"), (Subcategory, "subcategories"), (Material, "materials")]:
            db.bulk_insert_mappings(model, snapshot[key])
        db.commit()

    def session():
        with Session(engine) as db:
            yield db

    app = FastAPI()
    app.include_router(router)
    app.dependency_overrides[get_db] = session
    with TestClient(app) as client:
        yield client, engine
    engine.dispose()


def search(catalogue, q, route="/catalogue/materials", **params):
    response = catalogue[0].get(route, params={"q": q, "limit": 200, **params})
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.parametrize("case", CASES, ids=lambda case: case["q"])
def test_search(catalogue, case):
    q = case["q"]
    result = search(catalogue, q)
    items = result["items"]
    ids = [row["id"] for row in items]
    assert ids[:len(case["first"])] == case["first"]
    assert len(set(ids)) == result["total"] == case.get("total", len(ids))
    assert ids == [r["id"] for r in search(catalogue, q, "/catalogue/materials/search")["items"]]
    if q == "cement":
        assert all(r["match_reason"] == "cement_type" for r in items[:28])
        for other in ("mat_001224", "mat_002090", "mat_000472"):
            assert ids.index(other) > ids.index("mat_004900")
        assert "mat_000204" not in ids  # Reinforcement steel bar
    if q == "cement tile":
        assert "mat_001396" in ids  # Cement encaustic tile
        assert "mat_000113" not in ids
    if q == "concrete pavement":
        assert all("concrete pavement" in row["name"].lower() for row in items[:7])


def test_context_review_and_stable_pagination(catalogue):
    q = "  ATHANGUDI-cement  tiles "
    first, second = [search(catalogue, q, page=n, limit=1) for n in (1, 2)]
    assert first["total"] == second["total"] == first["pages"] == 2
    for result, mid, cat, sub in [(first, "mat_001224", "cat_001", "sub_0037"),
                                  (second, "mat_002090", "cat_002", "sub_0054")]:
        row, = result["items"]
        assert row["same_name_different_context"]
        assert (row["id"], row["category_id"], row["subcategory_id"]) == (mid, cat, sub)
        assert search(catalogue, q, category_id=cat, subcategory_id=sub)["total"] == 1
    assert not search(catalogue, q, category_id="cat_001", subcategory_id="sub_0054")["items"]
    assert not search(catalogue, "%_")["items"]
    assert search(catalogue, "")["total"] == 6319


def test_linked_fields_and_verified_filter(catalogue):
    # Isolated search fixture from Product Evidence row 2. Never import it into the catalogue.
    with (ROOT / "catalogue_implementation/catalogue_products.csv").open(encoding="utf-8-sig") as f:
        evidence = next(csv.DictReader(f))
    maker, brand = evidence["brand_or_manufacturer"].split(" / ")
    name = evidence["product_or_model"]
    with Session(catalogue[1]) as db:
        manufacturer = Manufacturer(name=maker, normalized_name=maker.lower())
        b = Brand(name=brand, normalized_name=brand.lower(), slug="tata-tiscon", manufacturer=manufacturer)
        product = CatalogueProduct(material_id="mat_000205", brand=b, name=name, normalized_name=name.lower(),
                                   product_type=evidence["material_family"],
                                   description=evidence["variant_or_spec_evidence"],
                                   verification_status=evidence["verification_status"])
        product.specs.append(CatalogueProductSpec(spec_key="grade", spec_value="550SD"))
        for size in ("16 mm", "20 mm"):
            product.variants.append(CatalogueProductVariant(variant_name=size, normalized_variant_name=size))
        db.add(product)
        db.commit()
        for term, reason in [(name, "exact_product"), ("TMT reinforcement", "exact_type"),
                             ("Tata Steel", "brand"), ("Tiscon", "product"),
                             ("grade 550SD", "specification"), ("20 mm", "specification"),
                             ("brochure", "keyword")]:
            result = search(catalogue, term, brand_id=b.id, include_unverified_products=False)
            row, = result["items"]
            assert row["match_reason"] == reason
            assert row["brand_name"] == brand and row["product_name"] == name
            if term == "20 mm":
                assert row["variant_name"] == "20 mm"
            else:
                assert row["variant_name"] is None
        # Both sizes occur in the source description, but only as a broad match.
        assert search(catalogue, "16 20 mm", product_id=product.id)["items"][0]["match_reason"] == "keyword"
        assert search(catalogue, "Tata Steel", category_id="cat_002")["total"] == 0
        assert search(catalogue, "cement", brand_id=b.id)["total"] == 0
        product.verification_status = b.verification_status
        db.commit()
        assert search(catalogue, name, product_id=product.id, include_unverified_products=False)["total"] == 0
        product.is_active = False
        db.commit()
        assert search(catalogue, name, brand_id=b.id)["total"] == 0
