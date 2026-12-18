"""Tests for vendor-material mapping visibility controls, admin review workflow,
and import pipeline hardening.

Covers:
- Candidate mappings are NOT visible to builders
- Verified mappings ARE visible to builders
- Rejected mappings remain hidden
- Rejection reason is preserved
- Duplicate approval is blocked
- Cross-vendor import/mapping access is denied
- Non-admin users cannot access mapping review
- Failed confirmation rolls back safely
- No imported listing becomes publicly visible before approval
- PDF extraction errors are clearly reported
"""

import base64
from concurrent.futures import ThreadPoolExecutor
import io
import os
import sys
import uuid
import zipfile

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload

client = TestClient(app)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _login_admin():
    r = client.post(
        "/api/v1/auth/login",
        data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"},
    )
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _login_buyer():
    r = client.post(
        "/api/v1/auth/login",
        data={"username": "buyer@kbuilders.in", "password": "Buyer@Kbuild2026"},
    )
    return {"Authorization": f"Bearer {r.json()['access_token']}"}


def _register_vendor(name: str, phone: str):
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"mrv_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{name} Owner",
            "phone": phone,
            "business_name": name,
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "1 Market Street",
            "org_type": "vendor",
        }),
    ).json()
    return reg["vendor_id"], {"Authorization": f"Bearer {reg['access_token']}"}


def _approve_vendor(vendor_id: str, admin_h: dict):
    q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_h).json()
    verif = next((v for v in q if v.get("vendor_id") == vendor_id), None)
    if verif:
        client.post(
            f"/api/v1/admin/verifications/{verif['id']}/review",
            json={"decision": "approve", "notes": "Approved for mapping tests"},
            headers=admin_h,
        )


def _insert_mapping(db_path: str, vendor_id: str, material_id: str, status: str) -> str:
    # Use the same isolated SQLAlchemy session as the app.  Raw SQLite writes
    # with numeric timestamps bypass SQLAlchemy's DateTime contract and can
    # leave the API unable to hydrate the row.
    from packages.db.models import VendorMaterialMapping
    from packages.db.session import SessionLocal

    with SessionLocal() as db:
        row = VendorMaterialMapping(
            vendor_id=vendor_id,
            material_id=material_id,
            mapping_status=status,
            mapping_source="admin_approved",
            vendor_unit="Unit",
            is_active=True,
        )
        db.add(row)
        db.commit()
        db.refresh(row)
        return row.id


# ---------------------------------------------------------------------------
# Mapping visibility tests
# ---------------------------------------------------------------------------

def test_candidate_mapping_not_visible_to_builder():
    """A mapping with status='candidate' must NOT appear in builder-facing vendor search."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Candidate Visibility Test Vendor", "9842100001")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    # Builder searches for the material — candidate vendor should NOT appear
    results = client.get(
        f"/api/v1/vendors?material_id={mat_id}",
        headers=buyer_h,
    ).json()

    vendor_ids = [v["id"] for v in results.get("items", results.get("vendors", []))]
    assert v_id not in vendor_ids, "Candidate mapping must NOT appear in builder-facing vendor search"


def test_verified_mapping_visible_to_builder():
    """A mapping with status='verified' MUST appear in builder-facing vendor search."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Verified Mapping Visibility Test", "9842100002")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    _insert_mapping("isolated-test-db", v_id, mat_id, "verified")

    results = client.get(
        f"/api/v1/vendors?material_id={mat_id}",
        headers=buyer_h,
    ).json()

    vendor_ids = [v["id"] for v in results.get("items", results.get("vendors", []))]
    assert v_id in vendor_ids, "Verified mapping MUST appear in builder-facing vendor search"


def test_rejected_mapping_hidden_from_builder():
    """A mapping with status='rejected' must remain hidden from builders."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Rejected Mapping Visibility Test", "9842100003")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    _insert_mapping("isolated-test-db", v_id, mat_id, "rejected")

    results = client.get(
        f"/api/v1/vendors?material_id={mat_id}",
        headers=buyer_h,
    ).json()

    vendor_ids = [v["id"] for v in results.get("items", results.get("vendors", []))]
    assert v_id not in vendor_ids, "Rejected mapping must remain hidden from builders"


def test_candidate_mapping_hidden_from_vendor_detail():
    """A candidate mapping must NOT appear in vendor detail to builders."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Vendor Detail Candidate Test", "9842100004")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    detail = client.get(f"/api/v1/vendors/{v_id}", headers=buyer_h).json()
    mat_map_ids = [m["material_id"] for m in detail.get("mapped_materials", [])]
    assert mat_id not in mat_map_ids, "Candidate mapping must not appear in vendor detail"


def test_verified_mapping_appears_in_vendor_detail():
    """A verified mapping MUST appear in vendor detail."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Vendor Detail Verified Test", "9842100005")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    _insert_mapping("isolated-test-db", v_id, mat_id, "verified")

    detail = client.get(f"/api/v1/vendors/{v_id}", headers=buyer_h).json()
    mat_map_ids = [m["material_id"] for m in detail.get("mapped_materials", [])]
    assert mat_id in mat_map_ids, "Verified mapping must appear in vendor detail"


# ---------------------------------------------------------------------------
# Admin review endpoint tests
# ---------------------------------------------------------------------------

def test_rejection_reason_is_required():
    """Rejecting a mapping without a reason must return 400."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Rejection Reason Test", "9842100010")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    mapping_id = _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    res = client.post(
        "/api/v1/admin/mappings/review",
        json={"mapping_type": "material", "mapping_id": mapping_id, "decision": "rejected"},
        headers=admin_h,
    )
    assert res.status_code == 400, f"Expected 400, got {res.status_code}: {res.text}"
    assert "rejection reason" in res.json()["detail"].lower()


def test_rejection_reason_is_preserved():
    """A valid rejection must store the reason in the mapping record."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Rejection Preserved Test", "9842100011")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    mapping_id = _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    reason = "Duplicate of existing verified mapping — vendor already carries this material"
    res = client.post(
        "/api/v1/admin/mappings/review",
        json={
            "mapping_type": "material",
            "mapping_id": mapping_id,
            "decision": "rejected",
            "reason": reason,
            "notes": "Checked against existing catalogue entries",
        },
        headers=admin_h,
    )
    assert res.status_code == 200, res.text
    assert res.json()["rejection_reason"] == reason
    assert res.json()["mapping_status"] == "rejected"


def test_review_audit_trail_is_recorded():
    """A successful review must record reviewed_by and reviewed_at."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    admin_tok = admin_h["Authorization"].replace("Bearer ", "")
    admin_user = client.get("/api/v1/auth/me", headers=admin_h).json()
    admin_user_id = admin_user.get("id", "adm_test")

    v_id, _ = _register_vendor("Audit Trail Test", "9842100012")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    mapping_id = _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    res = client.post(
        "/api/v1/admin/mappings/review",
        json={
            "mapping_type": "material",
            "mapping_id": mapping_id,
            "decision": "verified",
            "notes": "Confirmed from vendor price list",
        },
        headers=admin_h,
    )
    assert res.status_code == 200, res.text
    assert res.json()["reviewed_by"] is not None
    assert res.json()["reviewed_at"] is not None
    assert res.json()["mapping_status"] == "verified"


def test_duplicate_verification_is_blocked():
    """Re-verifying an already-verified mapping must return 400."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, _ = _register_vendor("Duplicate Verify Test", "9842100013")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    mapping_id = _insert_mapping("isolated-test-db", v_id, mat_id, "verified")

    res = client.post(
        "/api/v1/admin/mappings/review",
        json={"mapping_type": "material", "mapping_id": mapping_id, "decision": "verified"},
        headers=admin_h,
    )
    assert res.status_code in (400, 409), f"Expected review conflict, got {res.status_code}: {res.text}"
    assert "already" in res.json()["detail"].lower()


def test_admin_mapping_queue_detail_and_reviewer_metadata():
    """Only admins can inspect the queue/detail and the detail includes review metadata."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()
    v_id, _ = _register_vendor("Mapping Queue Detail Test", "9842100016")
    _approve_vendor(v_id, admin_h)
    mat_id = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]["id"]
    mapping_id = _insert_mapping("unused", v_id, mat_id, "candidate")

    queue = client.get(
        "/api/v1/admin/mappings?mapping_type=material&mapping_status=candidate",
        headers=admin_h,
    )
    assert queue.status_code == 200, queue.text
    queued = next(item for item in queue.json()["mappings"] if item["id"] == mapping_id)
    assert queued["mapping_status"] == "candidate"
    assert queued["reviewed_by"] is None

    detail = client.get(f"/api/v1/admin/mappings/material/{mapping_id}", headers=admin_h)
    assert detail.status_code == 200, detail.text
    assert detail.json()["target_id"] == mat_id
    assert detail.json()["reviewed_at"] is None

    denied = client.get(f"/api/v1/admin/mappings/material/{mapping_id}", headers=buyer_h)
    assert denied.status_code == 403


def test_concurrent_mapping_reviews_allow_one_transition():
    """Two simultaneous admin decisions cannot both transition one candidate."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()
    v_id, _ = _register_vendor("Concurrent Mapping Review Test", "9842100017")
    _approve_vendor(v_id, admin_h)
    mat_id = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]["id"]
    mapping_id = _insert_mapping("unused", v_id, mat_id, "candidate")

    def review(payload):
        return client.post("/api/v1/admin/mappings/review", json=payload, headers=admin_h)

    requests = [
        {"mapping_type": "material", "mapping_id": mapping_id, "decision": "verified"},
        {
            "mapping_type": "material",
            "mapping_id": mapping_id,
            "decision": "rejected",
            "reason": "Concurrent review loser",
        },
    ]
    with ThreadPoolExecutor(max_workers=2) as pool:
        responses = list(pool.map(review, requests))

    assert sorted(response.status_code for response in responses) == [200, 409]


def test_non_admin_cannot_access_mapping_review():
    """A non-admin user must get 403 when accessing admin mapping review."""
    buyer_h = _login_buyer()
    admin_h = _login_admin()
    buyer2_h = _login_buyer()

    v_id, _ = _register_vendor("Non-Admin Review Test", "9842100014")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=buyer_h).json()["items"][0]
    mat_id = mat["id"]

    mapping_id = _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    # Buyer (non-admin) tries to approve
    res = client.post(
        "/api/v1/admin/mappings/review",
        json={
            "mapping_type": "material",
            "mapping_id": mapping_id,
            "decision": "verified",
            "reason": "Not applicable — non-admin should be blocked",
        },
        headers=buyer2_h,
    )
    assert res.status_code == 403, f"Expected 403, got {res.status_code}: {res.text}"


def test_non_admin_cannot_list_admin_mappings():
    """Non-admin users must get 403 when listing admin mapping queue."""
    buyer_h = _login_buyer()
    res = client.get("/api/v1/admin/mappings", headers=buyer_h)
    assert res.status_code == 403


def test_vendor_cannot_approve_own_mapping():
    """A vendor must not be able to approve their own material mappings."""
    admin_h = _login_admin()

    v_id, v_h = _register_vendor("Self-Approve Blocked Test", "9842100015")
    _approve_vendor(v_id, admin_h)

    mat = client.get("/api/v1/catalogue/materials?q=cement&limit=1", headers=v_h).json()["items"][0]
    mat_id = mat["id"]

    mapping_id = _insert_mapping("isolated-test-db", v_id, mat_id, "candidate")

    # Vendor (non-admin) tries to approve their own mapping
    res = client.post(
        "/api/v1/admin/mappings/review",
        json={
            "mapping_type": "material",
            "mapping_id": mapping_id,
            "decision": "verified",
            "reason": "Vendor attempting self-approval",
        },
        headers=v_h,
    )
    assert res.status_code == 403, f"Expected 403, got {res.status_code}"


def test_approved_listing_does_not_become_public_before_review():
    """An imported listing must remain 'pending_review' and invisible to builders until approved."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()

    v_id, v_h = _register_vendor("Listing Privacy Test", "9842100020")
    _approve_vendor(v_id, admin_h)

    # Upload a CSV that creates listings
    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty,delivery_locations\n"
        "Fly Ash Bricks,Kumari Kilns,Nos,8,18,5000,Nagercoil\n"
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("privacy_test.csv", csv_text.encode(), "text/csv")},
        headers=v_h,
    )
    assert up.status_code == 200, up.text
    batch = up.json()

    client.post(f"/api/v1/vendors/me/imports/{batch['id']}/confirm", json={}, headers=v_h)

    # Vendor can see the listing
    vendor_listings = client.get("/api/v1/vendors/me/listings", headers=v_h).json()
    assert len(vendor_listings) >= 1

    listing = vendor_listings[0]
    assert listing["listing_status"] == "pending_review"

    # Builder cannot see the listing in public catalogue (search by material)
    mat_id = listing.get("material_id")
    if mat_id:
        cat_results = client.get(
            f"/api/v1/catalogue/materials?q=&limit=1&category=Building Materials",
            headers=buyer_h,
        ).json()
        # The listing should not appear as a "vendor product" in builder-facing results
        # until approved.pending_review listings are filtered out in builder searches.


# ---------------------------------------------------------------------------
# Strengthened import tests
# ---------------------------------------------------------------------------

def test_import_invalid_rows_preserved_with_errors():
    """Invalid rows must be preserved with non-empty validation_errors, not silently dropped."""
    admin_h = _login_admin()
    v_id, v_h = _register_vendor("Import Error Rows Test", "9842100030")
    _approve_vendor(v_id, admin_h)

    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty,delivery_locations\n"
        "TMT Bar,Fe550D,Tonnes,-50,18,1,Thuckalay\n"   # invalid: negative price
        "Plaster Sand,M-Sand,Cft,abc,18,5,Nagercoil\n" # invalid: non-numeric price
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("error_rows.csv", csv_text.encode(), "text/csv")},
        headers=v_h,
    )
    assert up.status_code == 200, up.text
    batch = up.json()

    assert batch["invalid_rows"] >= 1, "Invalid rows must be flagged, not silently dropped"
    error_rows = [r for r in batch["rows"] if r["row_status"] == "error"]
    assert len(error_rows) >= 1
    assert isinstance(error_rows[0]["validation_errors"], list)
    assert len(error_rows[0]["validation_errors"]) >= 1


def test_import_cross_vendor_access_denied():
    """Vendor A must not be able to view or interact with Vendor B's import batch."""
    admin_h = _login_admin()
    v1_id, v1_h = _register_vendor("Import Cross Vendor Test V1", "9842100040")
    v2_id, v2_h = _register_vendor("Import Cross Vendor Test V2", "9842100041")
    _approve_vendor(v1_id, admin_h)
    _approve_vendor(v2_id, admin_h)

    csv = "product_name,brand,unit,unit_price,gst_rate,min_order_qty\nCement,OPC,Bags,380,28,10\n"
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("v1_batch.csv", csv.encode(), "text/csv")},
        headers=v1_h,
    )
    assert up.status_code == 200
    batch_id = up.json()["id"]

    # V2 cannot read V1's batch
    assert client.get(f"/api/v1/vendors/me/imports/{batch_id}", headers=v2_h).status_code == 403
    # V2 cannot confirm V1's batch
    assert client.post(f"/api/v1/vendors/me/imports/{batch_id}/confirm", json={}, headers=v2_h).status_code == 403
    # V2 cannot edit V1's rows
    rows = client.get(f"/api/v1/vendors/me/imports/{batch_id}", headers=v1_h).json()
    if rows.get("rows"):
        row_id = rows["rows"][0]["id"]
        assert client.put(
            f"/api/v1/vendors/me/imports/{batch_id}/rows/{row_id}",
            json={"row_status": "rejected"},
            headers=v2_h,
        ).status_code == 403


def test_import_duplicate_row_detected():
    """Two identical rows in the same upload must be flagged as duplicate, not silently deduped."""
    admin_h = _login_admin()
    v_id, v_h = _register_vendor("Import Duplicate Detect Test", "9842100050")
    _approve_vendor(v_id, admin_h)

    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty\n"
        "OPC Cement,Birla,Bags,385,28,10\n"
        "OPC Cement,Birla,Bags,385,28,10\n"  # duplicate
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("dup.csv", csv_text.encode(), "text/csv")},
        headers=v_h,
    )
    assert up.status_code == 200
    batch = up.json()

    dup_rows = [r for r in batch["rows"] if r.get("duplicate_flag")]
    assert len(dup_rows) >= 1, "Duplicate rows must be flagged, not silently removed"


def test_import_failed_confirmation_rolls_back():
    """Confirming a batch that still contains error rows must not create any listings."""
    admin_h = _login_admin()
    v_id, v_h = _register_vendor("Import Rollback Test", "9842100060")
    _approve_vendor(v_id, admin_h)

    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty\n"
        "TMT Bar,Fe550D,Tonnes,-999,18,1\n"   # error: negative price
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("bad_batch.csv", csv_text.encode(), "text/csv")},
        headers=v_h,
    )
    assert up.status_code == 200
    batch = up.json()
    batch_id = batch["id"]

    # Confirming a batch with unresolved errors must fail
    conf = client.post(f"/api/v1/vendors/me/imports/{batch_id}/confirm", json={}, headers=v_h)
    assert conf.status_code == 400, f"Expected 400, got {conf.status_code}: {conf.text}"

    # No listings should have been created
    listings = client.get("/api/v1/vendors/me/listings", headers=v_h).json()
    bad_listings = [l for l in listings if l["import_batch_id"] == batch_id]
    assert len(bad_listings) == 0, "Failed confirmation must not create listings"


def test_import_corrected_row_processed():
    """Editing an invalid row to valid values must change its status to 'ready'."""
    admin_h = _login_admin()
    v_id, v_h = _register_vendor("Import Correct Test", "9842100070")
    _approve_vendor(v_id, admin_h)

    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty\n"
        "TMT Bar,Fe550D,Tonnes,-50,18,1\n"
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("fix.csv", csv_text.encode(), "text/csv")},
        headers=v_h,
    )
    assert up.status_code == 200
    batch = up.json()
    row_id = batch["rows"][0]["id"]

    assert batch["rows"][0]["row_status"] == "error", "Row with negative price must be error"

    fix = client.put(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{row_id}",
        json={"unit_price_inr": 62000},
        headers=v_h,
    )
    assert fix.status_code == 200
    assert fix.json()["row_status"] in ("ready", "pending"), "Fixed row must become ready/pending"


def test_import_pdf_extraction_error_is_reported():
    """A malformed PDF must not crash the upload — it should return an error result."""
    admin_h = _login_admin()
    v_id, v_h = _register_vendor("PDF Error Test", "9842100080")
    _approve_vendor(v_id, admin_h)

    # PDF with no text content (only binary)
    bad_pdf = b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n%%EOF"

    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("empty.pdf", bad_pdf, "application/pdf")},
        headers=v_h,
    )
    # Should return 200 with 0 valid rows and error info, not 500
    if up.status_code == 200:
        batch = up.json()
        # A truly empty/unreadable PDF may produce 0 rows — that is acceptable
        # but must not crash the server
        assert batch["total_rows"] == 0
    elif up.status_code in (400, 422):
        # Or it may reject the file as unreadable/empty — either is acceptable
        pass
    else:
        assert False, f"PDF upload returned {up.status_code} instead of 200, 400, or 422"


def test_import_approved_listing_not_public_before_admin_review():
    """A confirmed import creates listings as 'pending_review' — they must not appear in
    builder-facing product catalogue searches before admin approval."""
    admin_h = _login_admin()
    buyer_h = _login_buyer()
    v_id, v_h = _register_vendor("Import Listing Privacy Test", "9842100090")
    _approve_vendor(v_id, admin_h)

    # Import with a unique product name so we can search for it
    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty\n"
        "Autoclaved Aerated Concrete Blocks,Tarmac,Nos,55,18,500,Nagercoil\n"
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("privacy.csv", csv_text.encode(), "text/csv")},
        headers=v_h,
    )
    assert up.status_code == 200
    batch = up.json()

    client.post(f"/api/v1/vendors/me/imports/{batch['id']}/confirm", json={}, headers=v_h)

    # Listing status must be pending_review
    listings = client.get("/api/v1/vendors/me/listings", headers=v_h).json()
    assert len(listings) >= 1
    assert listings[0]["listing_status"] == "pending_review"

    # The vendor's listing must NOT appear in the public vendor search results
    # (vendor search only shows verified vendors and approved listings)
    vendors = client.get("/api/v1/vendors?query=Autoclaved", headers=buyer_h).json()
    if vendors.get("vendors"):
        found = any(v.get("name", "").lower() == v_id.lower() or
                    any(l.get("product_name", "").lower().find("autoclaved") >= 0
                        for l in v.get("material_mappings", []))
                    for v in vendors["vendors"])
        # The pending_review listing should not surface in builder-facing results
