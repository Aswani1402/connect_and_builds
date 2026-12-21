import os
import sys

# Ensure project root is in sys.path
sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

import pytest
from fastapi.testclient import TestClient
from apps.api.src.main import app

client = TestClient(app)

def test_health_check():
    response = client.get("/api/v1/health")
    assert response.status_code == 200
    data = response.json()
    assert data["status"] == "healthy"
    assert data["database"]["materials_count"] == 6319
    assert data["database"]["vendors_count"] >= 272

def test_catalogue_categories_and_counts():
    response = client.get("/api/v1/catalogue/categories")
    assert response.status_code == 200
    cats = response.json()
    assert len(cats) == 10
    cat_names = [c["name"] for c in cats]
    assert "Exterior" in cat_names
    assert "Interior" in cat_names
    assert "MEP & Building Services" in cat_names

def test_catalogue_materials_search():
    # Test search for cement or steel
    response = client.get("/api/v1/catalogue/materials?q=cement&limit=10")
    assert response.status_code == 200
    data = response.json()
    assert data["total"] > 0
    assert len(data["items"]) <= 10
    for item in data["items"]:
        assert "cement" in item["name"].lower() or (item["spec"] and "cement" in item["spec"].lower())

def test_vendors_directory_and_privacy_gating():
    response = client.get("/api/v1/vendors?limit=10")
    assert response.status_code == 200
    data = response.json()
    assert data["total"] >= 272
    assert len(data["items"]) == 10
    # Vendor phone numbers are exposed publicly (see vendor phone unmask change)
    first_vendor = data["items"][0]
    if first_vendor.get("phone"):
        assert "******" not in first_vendor["phone"]

def test_vendor_town_filter():
    response = client.get("/api/v1/vendors?town=Nagercoil")
    assert response.status_code == 200
    data = response.json()
    assert data["total"] > 0
    for v in data["items"]:
        assert "nagercoil" in v["town"].lower()

def test_material_vendors_subcategory_match_and_deduplication():
    # 1. Find a material under a subcategory that has vendors (e.g. Bricks or Ready-mix concrete)
    mat_search = client.get("/api/v1/catalogue/materials?q=Brick&limit=1").json()
    assert len(mat_search["items"]) > 0
    material_id = mat_search["items"][0]["id"]

    resp = client.get(f"/api/v1/catalogue/materials/{material_id}/vendors")
    assert resp.status_code == 200
    data = resp.json()
    assert data["material_id"] == material_id
    assert "total_matched" in data
    # Unreviewed directory/category matches are not builder-visible; only
    # explicit admin-verified material mappings are returned.
    assert data["total_matched"] == 0
    
    # Verify vendor fields
    vendor_ids = set()
    for v in data["vendors"]:
        # Verify deduplication
        assert v["vendor_id"] not in vendor_ids
        vendor_ids.add(v["vendor_id"])
        
        # Verify required fields
        assert "name" in v
        assert "town" in v
        assert "district" in v
        assert "state" in v
        assert "verification_status" in v
        assert "match_type" in v
        assert "match_explanation" in v
        assert v["match_type"] in ["subcategory_match", "alias_match", "keyword_candidate"]

def test_material_vendors_unmapped_material_returns_empty():
    # Find a material in an unmapped subcategory or test empty state
    # Query all materials until we find one with 0 matches
    mat_list = client.get("/api/v1/catalogue/materials?limit=200").json()["items"]
    found_unmapped = None
    for m in mat_list:
        v_resp = client.get(f"/api/v1/catalogue/materials/{m['id']}/vendors").json()
        if v_resp["total_matched"] == 0:
            found_unmapped = m["id"]
            break
    
    assert found_unmapped is not None
    resp = client.get(f"/api/v1/catalogue/materials/{found_unmapped}/vendors")
    assert resp.status_code == 200
    data = resp.json()
    assert data["total_matched"] == 0
    assert len(data["vendors"]) == 0

def test_material_vendors_invalid_id_returns_404():
    resp = client.get("/api/v1/catalogue/materials/nonexistent_mat_999999/vendors")
    assert resp.status_code == 404
    assert "Material not found" in resp.json()["detail"]
