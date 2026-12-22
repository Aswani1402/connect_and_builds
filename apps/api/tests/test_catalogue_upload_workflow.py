import base64
import io
import json
import os
import sys
import uuid
import zipfile

import pytest

sys.path.insert(0, os.path.abspath(os.path.join(os.path.dirname(__file__), "..", "..", "..")))

from fastapi.testclient import TestClient
from apps.api.src.main import app
from apps.api.tests.security_test_helpers import registration_payload
from apps.api.src.core.catalog_import import validate_row_detailed
from packages.db.models import (
    Brand,
    CatalogueOrderableVariant,
    CatalogueProduct,
    CatalogueProductSpec,
    CatalogueProductVariant,
    CataloguePublicationRecord,
    CatalogueSubmission,
    Category,
    Manufacturer,
    Material,
    Subcategory,
    Vendor,
    VendorMaterialMapping,
    VendorProductListing,
)

import conftest as _conftest

client = TestClient(app)
TEST_SESSION = _conftest.TEST_SESSION


def _admin_headers():
    res = client.post("/api/v1/auth/login", data={"username": "admin@nanjilbuilds.in", "password": "Admin@Nanjil2026"})
    assert res.status_code == 200, res.text
    return {"Authorization": f"Bearer {res.json()['access_token']}"}


def _reg_vendor(name: str):
    phone = "9" + str(uuid.uuid4().int)[:9]
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"wf_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{name} Owner",
            "phone": phone,
            "business_name": name,
            "town": "Nagercoil",
            "pincode": "629001",
            "address": "12 Main Road",
            "org_type": "vendor",
        }),
    )
    assert reg.status_code in (200, 201), reg.text
    data = reg.json()
    h = {"Authorization": f"Bearer {data['access_token']}"}
    admin_h = _admin_headers()
    q = client.get("/api/v1/admin/verifications?status=pending", headers=admin_h).json()
    verif = next(x for x in q if x["vendor_id"] == data["vendor_id"])
    rv = client.post(
        f"/api/v1/admin/verifications/{verif['id']}/review",
        json={"decision": "approve", "notes": "Verified for workflow tests"},
        headers=admin_h,
    )
    assert rv.status_code == 200, rv.text
    return data["vendor_id"], h


def _make_xlsx(rows):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
        row_xml = []
        for r_idx, row in enumerate(rows, start=1):
            cells = []
            for c_idx, val in enumerate(row):
                col = chr(ord("A") + c_idx)
                cells.append(f'<c r="{col}{r_idx}" t="inlineStr"><is><t>{val}</t></is></c>')
            row_xml.append(f'<row r="{r_idx}">{"".join(cells)}</row>')
        sheet = (
            '<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f'<sheetData>{"".join(row_xml)}</sheetData></worksheet>'
        )
        zf.writestr("xl/worksheets/sheet1.xml", sheet)
    return buf.getvalue()


def _make_pdf(lines):
    ops = "\n".join([f"({line}) Tj" for line in lines])
    stream = f"BT\n{ops}\nET".encode("latin-1")
    return b"%PDF-1.4\n1 0 obj\n<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream\nendobj\n%%EOF"


def _seed_hierarchy(tag: str):
    db = TEST_SESSION()
    try:
        # Reuse the immutable source catalogue rows. Test setup must not inflate
        # the canonical category/material counts while testing vendor imports.
        mat = (
            db.query(Material)
            .outerjoin(CatalogueProduct, CatalogueProduct.material_id == Material.id)
            .filter(
                Material.category_id.isnot(None),
                Material.subcategory_id.isnot(None),
                CatalogueProduct.id.is_(None),
            )
            .first()
        )
        assert mat is not None, "the seeded source catalogue must contain an orderable material"
        cat = db.query(Category).filter(Category.id == mat.category_id).one()
        sub = db.query(Subcategory).filter(Subcategory.id == mat.subcategory_id).one()
        mfr = Manufacturer(id=f"mfr_{uuid.uuid4().hex[:10]}", name=f"Kumari Manufacturing {tag}", normalized_name=f"kumari manufacturing {tag}", is_active=True)
        db.add(mfr)
        db.flush()
        brand = Brand(
            id=f"brd_{uuid.uuid4().hex[:10]}",
            manufacturer_id=mfr.id,
            name=f"KumariBrand {tag}",
            normalized_name=f"kumaribrand {tag}",
            slug=f"kumaribrand-{tag}",
            verification_status="Verified",
            is_active=True,
        )
        db.add(brand)
        db.commit()
        return {"category_id": cat.id, "category_name": cat.name, "subcategory_id": sub.id, "subcategory_name": sub.name, "material_id": mat.id, "material_name": mat.name, "material_code": mat.material_code, "brand_id": brand.id, "brand_name": brand.name, "manufacturer_id": mfr.id}
    finally:
        db.close()


def _upload_csv(headers, filename="rates.csv", content_type="text/csv"):
    return client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": (filename, headers.encode("utf-8"), content_type)},
        headers=_upload_vendor_headers[0],
    )


_upload_vendor_headers = [{}]


def test_upload_validation_extraction_preview_and_duplicate_resolution():
    tag = uuid.uuid4().hex[:6]
    _, vh = _reg_vendor(f"Preview Vendor {tag}")
    _upload_vendor_headers[0] = vh
    h = _seed_hierarchy(tag)

    # -- unsupported/malicious/invalid files rejected ------------------------------------------
    bad_ext = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("malware.exe", b"MZ", "application/octet-stream")},
        headers=vh,
    )
    assert bad_ext.status_code == 400
    mismatch = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("data.csv", b"product_name,unit\nCement,Bags\n", "application/pdf")},
        headers=vh,
    )
    assert mismatch.status_code == 400 and "MIME" in mismatch.text

    macro_buf = io.BytesIO()
    with zipfile.ZipFile(macro_buf, "w") as zf:
        zf.writestr("[Content_Types].xml", "<Types/>")
        zf.writestr("xl/worksheets/sheet1.xml", "<worksheet/>")
        zf.writestr("xl/vbaProject.bin", b"macro")
    macro_up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("macro.xlsx", macro_buf.getvalue(), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        headers=vh,
    )
    assert macro_up.status_code == 400 and "Macro" in macro_up.text

    bad_pdf = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("broken.pdf", b"%PDF-1.4\nnot-a-real-pdf", "application/pdf")},
        headers=vh,
    )
    assert bad_pdf.status_code in (400, 422)
    assert client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("empty.csv", b"", "text/csv")},
        headers=vh,
    ).status_code == 400

    # formula-like cells are preserved but flagged, never executed
    formula_csv = (
        "product_name,brand,unit,unit_price,description\n"
        "Formula Warning Item,BrandX,Bags,100,=HYPERLINK(\"http://evil.example\")\n"
    )
    fup = _upload_csv(formula_csv, filename="formula.csv")
    assert fup.status_code == 200, fup.text
    frow = fup.json()["rows"][0]
    assert any("formula" in w.lower() for w in frow["extraction_warnings"])
    assert "HYPERLINK" in (frow["extracted"]["description"] or "")

    # -- preview CSV with matched, duplicate, invalid, unmatched rows ---------------------------
    csv_text = (
        "product_name,category_name,subcategory_name,material_type,model_name,sku_code,description,specifications,brand,unit,unit_price,gst_rate,gst_included,min_order_qty,availability_status,delivery_locations,vendor_name\n"
        f'"{h["material_name"]}","{h["category_name"]}","{h["subcategory_name"]}",TestType,ULT-53,SKU-{tag}-1,Premium test product,"{{""grade"":""53"",""pack"":""50kg""}}","{h["brand_name"]}",Bags,395,28,true,25,in_stock,"Nagercoil;Marthandam",Vendor {tag}\n'
        f'"{h["material_name"]}","{h["category_name"]}","{h["subcategory_name"]}",TestType,,,Duplicate row without sku,,{h["brand_name"]},Bags,395,28,true,25,in_stock,Nagercoil,Vendor {tag}\n'
        f',"{h["category_name"]}","{h["subcategory_name"]}",TestType,,SKU-{tag}-MISSING,Missing name row,,{h["brand_name"]},Bags,200,18,false,1,in_stock,Nagercoil,Vendor {tag}\n'
        f'Negative Price Item,{h["category_name"]},{h["subcategory_name"]},TestType,NEG-1,SKU-{tag}-NEG,Negative price row,,{h["brand_name"]},Bags,-100,18,false,1,in_stock,Nagercoil,Vendor {tag}\n'
        f'Special Unmatched Product {tag},Unmapped Category {tag},Unmapped Sub {tag},Speciality,SP-1,SKU-{tag}-UNK,Unmatched hierarchy row,,Unknown Brand {tag},Nos,150,12,false,5,limited,Thuckalay,Vendor {tag}\n'
        f'Bad SKU Item,{h["category_name"]},{h["subcategory_name"]},TestType,BAD-1,bad sku!!,Invalid sku row,,{h["brand_name"]},Bags,250,18,false,1,in_stock,Nagercoil,Vendor {tag}\n'
    )
    up = _upload_csv(csv_text)
    assert up.status_code == 200, up.text
    batch = up.json()
    assert batch["status"] == "preview"
    assert batch["total_rows"] == 6
    assert batch["storage_backend"] == "local" and batch["storage_object_stored"] is True
    rows = batch["rows"]
    assert len(rows) == 6

    r1 = rows[0]
    assert r1["product_name"] == h["material_name"]
    assert r1["category_name"] == h["category_name"]
    assert r1["subcategory_name"] == h["subcategory_name"]
    assert r1["model_name"] == "ULT-53"
    assert r1["sku_code"] == f"SKU-{tag}-1"
    assert r1["description"] == "Premium test product"
    assert json.loads(r1["specifications_json"]) == {"grade": "53", "pack": "50kg"}
    assert r1["brand"] == h["brand_name"]
    assert r1["vendor_name"] == f"Vendor {tag}"
    assert r1["unit_price_paise"] == 39500
    assert r1["gst_rate_bps"] == 2800
    assert r1["gst_included"] is True
    assert r1["min_order_qty"] == 25
    assert r1["availability_status"] == "in_stock"
    assert r1["delivery_locations"] == ["Nagercoil", "Marthandam"]
    # source refs and original extracted data are preserved
    assert r1["source_document"] == "rates.csv"
    assert r1["source_row_ref"] == "2"
    assert r1["original"]["product_name"] == h["material_name"]
    assert r1["original"]["unit_price"] == "395"
    assert r1["corrected"] is None and r1["is_corrected"] is False
    # existing hierarchy and brand/manufacturer matched; no fabrication
    assert r1["matches"]["category_id"] == h["category_id"]
    assert r1["matches"]["subcategory_id"] == h["subcategory_id"]
    assert r1["matches"]["material_id"] == h["material_id"]
    assert r1["matches"]["brand_id"] == h["brand_id"]
    assert r1["matches"]["manufacturer_id"] == h["manufacturer_id"]
    assert r1["row_status"] in {"ready", "error"}  # duplicate candidates do not auto-error
    assert r1["validation_errors"] == [] or all("duplicate" not in e.lower() for e in r1["validation_errors"])

    r2 = rows[1]
    assert r2["duplicate_flag"] is True
    assert any(c["type"].startswith("uploaded_file") for c in r2["duplicate_candidates"])
    assert any(c["existing_record"] and c["matching_fields"] for c in r2["duplicate_candidates"])

    r3 = rows[2]
    assert r3["row_status"] == "error"
    assert any("product_name" in e for e in r3["validation_errors"])

    r4 = rows[3]
    assert r4["row_status"] == "error"
    assert any("negative" in e.lower() for e in r4["validation_errors"])

    r5 = rows[4]
    assert r5["matches"]["material_id"] is None
    assert r5["matches"]["brand_id"] is None
    assert r5["category_proposal_id"]
    assert r5["approval_status"] == "draft"

    r6 = rows[5]
    assert r6["row_status"] == "error"
    assert any("sku" in e.lower() for e in r6["validation_errors"])

    summary = batch["summary"]
    assert summary["total_records"] == 6
    assert summary["parsed_records"] == 5
    assert summary["invalid_records"] >= 3
    assert summary["duplicate_candidates"] >= 1
    assert any("Unmapped Category" in str(x) for x in summary["unmatched_categories"])
    assert summary["missing_required_fields"]
    assert summary["category_proposals"] and summary["category_proposals"][0]["status"] == "pending"
    assert batch["confirmation_preview"]["requires_explicit_confirmation"] is True
    assert batch["confirmation_preview"]["auto_publish"] is False
    # nothing was auto-published during preview
    assert client.get("/api/v1/vendors/me/listings", headers=vh).json() == []

    # -- edit invalid rows, preserve originals, revalidate without re-upload ---------------------
    r4_id = r4["id"]
    fixed_price = client.put(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r4_id}",
        json={"unit_price_inr": 640, "availability_status": "in_stock"},
        headers=vh,
    )
    assert fixed_price.status_code == 200, fixed_price.text
    frow = fixed_price.json()
    assert frow["row_status"] == "ready"
    assert frow["is_corrected"] is True
    assert frow["original"]["unit_price"] == "-100"
    assert frow["corrected"]["unit_price"] == 640.0
    assert frow["extracted"]["unit_price"] == "-100"
    assert frow["unit_price_paise"] == 64000

    r6_id = r6["id"]
    fixed_sku = client.put(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r6_id}",
        json={"sku_code": f"SKU-{tag}-6"},
        headers=vh,
    )
    assert fixed_sku.status_code == 200 and fixed_sku.json()["row_status"] == "ready"

    reval = client.post(f"/api/v1/vendors/me/imports/{batch['id']}/revalidate", headers=vh)
    assert reval.status_code == 200
    assert reval.json()["summary"]["invalid_records"] == 1

    # -- duplicate resolution -------------------------------------------------------------------
    # cannot choose an arbitrary target or another vendor's record
    bad_target = client.post(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r2['id']}/duplicate-resolution",
        json={"action": "skip", "target_type": "vendor_listing", "target_id": "vpl_does_not_exist"},
        headers=vh,
    )
    assert bad_target.status_code == 200  # skip doesn't need a candidate target; record is skipped
    assert bad_target.json()["row_status"] == "rejected"
    assert bad_target.json()["approval_status"] == "skipped"

    bad_update = client.post(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r2['id']}/duplicate-resolution",
        json={"action": "update_existing", "target_type": "vendor_listing", "target_id": "vpl_does_not_exist"},
        headers=vh,
    )
    assert bad_update.status_code == 400

    # skip a duplicate row is reflected in summary
    detail_after_skip = client.get(f"/api/v1/vendors/me/imports/{batch['id']}", headers=vh).json()
    assert detail_after_skip["summary"]["skipped_records"] >= 1

    # -- cross-vendor isolation -----------------------------------------------------------------
    _, other_h = _reg_vendor(f"Other Preview Vendor {tag}")
    assert client.get(f"/api/v1/vendors/me/imports/{batch['id']}", headers=other_h).status_code == 403
    assert client.get(f"/api/v1/vendors/me/imports/{batch['id']}/download-url", headers=other_h).status_code == 403
    assert client.post(f"/api/v1/vendors/me/imports/{batch['id']}/revalidate", headers=other_h).status_code == 403
    assert client.put(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r4_id}",
        json={"unit_price_inr": 700},
        headers=other_h,
    ).status_code == 403

    # vendor XLSX and PDF extraction (fields + source refs)
    xlsx_up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("bricks.xlsx", _make_xlsx([
            ["product_name", "category_name", "subcategory_name", "brand", "unit", "price", "moq"],
            ["Brick Load", h["category_name"], h["subcategory_name"], h["brand_name"], "Nos", "11", "1000"],
        ]), "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        headers=vh,
    )
    assert xlsx_up.status_code == 200, xlsx_up.text
    xr = xlsx_up.json()["rows"][0]
    assert xr["product_name"] == "Brick Load" and xr["source_row_ref"] == "2"

    xls_xml = (
        '<?xml version="1.0"?><Workbook xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Worksheet><Table>'
        "<Row><Cell><Data ss:Type=\"String\">product_name</Data></Cell><Cell><Data ss:Type=\"String\">brand</Data></Cell>"
        "<Cell><Data ss:Type=\"String\">unit</Data></Cell><Cell><Data ss:Type=\"String\">price</Data></Cell></Row>"
        "<Row><Cell><Data ss:Type=\"String\">XLS Test Item</Data></Cell><Cell><Data ss:Type=\"String\">Ramco</Data></Cell>"
        "<Cell><Data ss:Type=\"String\">Bags</Data></Cell><Cell><Data ss:Type=\"Number\">395</Data></Cell></Row>"
        "</Table></Worksheet></Workbook>"
    ).encode("utf-8")
    xls_up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("legacy.xls", xls_xml, "application/vnd.ms-excel")},
        headers=vh,
    )
    assert xls_up.status_code == 200, xls_up.text
    xls_row = xls_up.json()["rows"][0]
    assert xls_row["product_name"] == "XLS Test Item" and xls_row["unit_price_paise"] == 39500
    assert xls_row["source_document"] == "legacy.xls"

    pdf_up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("rates.pdf", _make_pdf([
            "product_name | category_name | subcategory_name | brand | unit | price",
            f"PDF Test Item | {h['category_name']} | {h['subcategory_name']} | {h['brand_name']} | Bags | 410",
        ]), "application/pdf")},
        headers=vh,
    )
    assert pdf_up.status_code == 200, pdf_up.text
    pr = pdf_up.json()["rows"][0]
    assert pr["product_name"] == "PDF Test Item"
    assert pr["source_document"] == "rates.pdf"
    assert pr["source_page"] == 1
    assert pr["source_row_ref"] == "2"
    assert pr["extraction_confidence"] == "high"

    # image-only/scanned PDF either flags low-confidence OCR rows or fails clearly when OCR unavailable
    scanned = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("scan.pdf", b"%PDF-1.4\n1 0 obj\n<<>>\nendobj\n%%EOF", "application/pdf")},
        headers=vh,
    )
    if scanned.status_code == 200:
        sr = scanned.json()["rows"][0]
        assert sr["extraction_confidence"] == "low" and sr["requires_manual_correction"] is True
    else:
        assert scanned.status_code == 422
        assert "ocr" in scanned.text.lower() or "scan" in scanned.text.lower()


def test_full_approval_rejection_resubmission_and_publication_flow():
    tag = uuid.uuid4().hex[:6]
    vendor_id, vh = _reg_vendor(f"Lifecycle Vendor {tag}")
    h = _seed_hierarchy(tag)
    admin_h = _admin_headers()

    csv_text = (
        "product_name,category_name,subcategory_name,material_type,model_name,sku_code,description,specifications,brand,unit,unit_price,gst_rate,gst_included,min_order_qty,availability_status,delivery_locations\n"
        f'"{h["material_name"]}","{h["category_name"]}","{h["subcategory_name"]}",TestType,M-53,SKU-{tag},Fresh test product,"{{""grade"":""53"",""pack"":""50kg""}}","{h["brand_name"]}",Bags,410,28,true,20,in_stock,"Nagercoil;Marthandam"\n'
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("lifecycle.csv", csv_text.encode("utf-8"), "text/csv")},
        headers=vh,
    )
    assert up.status_code == 200, up.text
    batch = up.json()
    row = batch["rows"][0]
    assert row["row_status"] == "ready"
    assert row["matches"]["material_id"] == h["material_id"]
    batch_id = batch["id"]
    row_id = row["id"]

    # confirm with idempotency key; repeated retry returns same result
    key1 = f"idem-{tag}-1"
    conf = client.post(
        f"/api/v1/vendors/me/imports/{batch_id}/confirm",
        json={"idempotency_key": key1},
        headers=vh,
    )
    assert conf.status_code == 200, conf.text
    cdata = conf.json()
    assert cdata["confirmed_rows"] == 1 and cdata["listing_status"] == "pending_review"
    assert cdata["submission_status"] == "pending_approval"
    listing_id = cdata["created_listing_ids"][0]
    replay = client.post(
        f"/api/v1/vendors/me/imports/{batch_id}/confirm",
        json={"idempotency_key": key1},
        headers=vh,
    )
    assert replay.status_code == 200 and replay.json()["idempotent_replay"] is True
    assert replay.json()["created_listing_ids"] == [listing_id]
    assert client.post(
        f"/api/v1/vendors/me/imports/{batch_id}/confirm",
        json={"idempotency_key": f"different-{tag}"},
        headers=vh,
    ).status_code == 409
    assert client.post(f"/api/v1/vendors/me/imports/{batch_id}/confirm", json={}, headers=vh).status_code == 409
    listings = client.get("/api/v1/vendors/me/listings", headers=vh).json()
    assert len(listings) == 1 and listings[0]["listing_status"] == "pending_review"

    # pending submissions are not publicly discoverable and cannot be edited
    pub_listings = client.get(f"/api/v1/catalogue/materials/{h['material_id']}/listings").json()
    assert all(x["id"] != listing_id for x in pub_listings["listings"])
    assert client.put(
        f"/api/v1/vendors/me/imports/{batch_id}/rows/{row_id}",
        json={"unit_price_inr": 500},
        headers=vh,
    ).status_code == 409

    # cross-vendor and non-admin restrictions
    _, other_h = _reg_vendor(f"Other Lifecycle Vendor {tag}")
    assert client.get(f"/api/v1/vendors/me/imports/{batch_id}", headers=other_h).status_code == 403
    assert client.get("/api/v1/admin/catalogue/submissions", headers=other_h).status_code == 403
    sub_id = cdata["submission_id"]
    assert client.get(f"/api/v1/admin/catalogue/submissions/{sub_id}", headers=vh).status_code == 403
    assert client.post(
        f"/api/v1/admin/catalogue/submissions/{sub_id}/review",
        json={"decision": "approved"},
        headers=vh,
    ).status_code == 403
    assert client.post(f"/api/v1/admin/catalogue/submissions/{sub_id}/publish", json={}, headers=vh).status_code == 403

    # admin queue & detail, source file inspection
    queue = client.get("/api/v1/admin/catalogue/submissions?status=pending_approval", headers=admin_h).json()
    assert any(x["id"] == sub_id for x in queue["submissions"])
    admin_detail = client.get(f"/api/v1/admin/catalogue/submissions/{sub_id}", headers=admin_h).json()
    assert admin_detail["vendor"]["id"] == vendor_id
    assert admin_detail["source_file"]["filename"] == "lifecycle.csv"
    assert admin_detail["source_file"]["download_url"].startswith("local-private://")
    assert admin_detail["rows"][0]["original"]["sku_code"] == f"SKU-{tag}"
    assert admin_detail["confirmation_preview"]["final_summary"]["ready_records"] >= 1

    # rejection / correction requires a reason
    no_reason = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub_id}/review",
        json={"decision": "rejected"},
        headers=admin_h,
    )
    assert no_reason.status_code == 400 and "reason" in no_reason.text.lower()
    corr = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub_id}/review",
        json={"decision": "request_correction", "reason": "Please confirm the current bag price"},
        headers=admin_h,
    )
    assert corr.status_code == 200, corr.text
    cdetail = corr.json()
    assert cdetail["submission_status"] == "correction_requested"
    assert cdetail["correction_notes"] == "Please confirm the current bag price"
    assert cdetail["rows"][0]["approval_status"] == "correction_requested"
    assert cdetail["rows"][0]["approval_reason"] == "Please confirm the current bag price"

    # vendor sees correction reason/history and resubmits corrected record
    vdetail = client.get(f"/api/v1/vendors/me/imports/{batch_id}", headers=vh).json()
    assert vdetail["correction_notes"] == "Please confirm the current bag price"
    assert vdetail["can_resubmit"] is True and vdetail["can_edit"] is True
    assert any(x["action"] == "correction_requested" for x in vdetail["history"])
    # resubmitting without any correction is blocked
    early = client.post(
        f"/api/v1/vendors/me/imports/{batch_id}/confirm",
        json={"idempotency_key": f"idem-{tag}-early"},
        headers=vh,
    )
    assert early.status_code == 400

    edit = client.put(
        f"/api/v1/vendors/me/imports/{batch_id}/rows/{row_id}",
        json={"unit_price_inr": 425, "description": "Fresh test product - price confirmed"},
        headers=vh,
    )
    assert edit.status_code == 200, edit.text
    assert edit.json()["original"]["unit_price"] == "410"
    assert edit.json()["corrected"]["unit_price"] == 425.0
    assert edit.json()["is_corrected"] is True
    assert edit.json()["row_status"] == "ready"
    resub = client.post(
        f"/api/v1/vendors/me/imports/{batch_id}/confirm",
        json={"idempotency_key": f"idem-{tag}-2"},
        headers=vh,
    )
    assert resub.status_code == 200, resub.text
    assert resub.json()["submission_status"] == "pending_approval"
    assert resub.json()["created_listing_ids"] == [listing_id]  # stable listing ID reused
    vdetail2 = client.get(f"/api/v1/vendors/me/imports/{batch_id}", headers=vh).json()
    assert vdetail2["resubmission_count"] == 1
    assert len(client.get("/api/v1/vendors/me/listings", headers=vh).json()) == 1

    # approve does not publish by itself
    approved = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub_id}/review",
        json={"decision": "approved", "notes": "Price confirmed"},
        headers=admin_h,
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["submission_status"] == "approved"
    assert approved.json()["rows"][0]["approval_status"] == "approved"
    assert approved.json()["rows"][0]["listing_id"] == listing_id
    assert all(x["id"] != listing_id for x in client.get(f"/api/v1/catalogue/materials/{h['material_id']}/listings").json()["listings"])

    # publish -> public listings + catalogue hierarchy entities with stable IDs
    pub = client.post(f"/api/v1/admin/catalogue/submissions/{sub_id}/publish", json={}, headers=admin_h)
    assert pub.status_code == 200, pub.text
    pdata = pub.json()
    assert pdata["published_rows"] == 1 and pdata["submission_status"] == "published"
    assert pdata["published"][0]["listing_id"] == listing_id
    assert pdata["published"][0]["listing_action"] == "updated"

    public_listings = client.get(f"/api/v1/catalogue/materials/{h['material_id']}/listings").json()
    match = [x for x in public_listings["listings"] if x["id"] == listing_id]
    assert match and match[0]["unit_price_paise"] == 42500 and match[0]["brand"] == h["brand_name"]
    vendor_public = client.get(f"/api/v1/vendors/{vendor_id}/listings").json()
    assert any(x["id"] == listing_id for x in vendor_public)
    material_products = client.get(f"/api/v1/catalogue/materials/{h['material_id']}/products?include_unverified=false").json()
    products = [p for p in material_products["products"] if p["name"] == h["material_name"]]
    assert products, material_products
    prod = products[0]
    assert prod["brand"]["id"] == h["brand_id"]
    assert any(v["variant_name"] == "M-53" for v in prod["variants"])
    ov = [o for o in prod["orderable_variants"] if o.get("sku_code") == f"SKU-{tag}"]
    assert ov
    db = TEST_SESSION()
    try:
        spec_rows = db.query(CatalogueProductSpec).filter(CatalogueProductSpec.product_id == prod["id"]).all()
        spec_keys = {s.spec_key: s.spec_value for s in spec_rows}
        assert spec_keys.get("grade") == "53" and spec_keys.get("pack") == "50kg"
    finally:
        db.close()

    # persisted DB state and audit history
    db = TEST_SESSION()
    try:
        submission = db.query(CatalogueSubmission).filter(CatalogueSubmission.id == sub_id).first()
        assert submission.status == "published" and submission.published_at is not None
        listing = db.query(VendorProductListing).filter(VendorProductListing.id == listing_id).first()
        assert listing.listing_status == "approved" and listing.unit_price_paise == 42500
        product = db.query(CatalogueProduct).filter(CatalogueProduct.id == prod["id"]).first()
        assert product.brand_id == h["brand_id"] and product.manufacturer_id == h["manufacturer_id"]
        assert product.verification_status == "verified" and product.is_orderable is True
        assert db.query(CatalogueProductSpec).filter(CatalogueProductSpec.product_id == product.id).count() >= 2
        assert db.query(CatalogueProductVariant).filter(CatalogueProductVariant.product_id == product.id).count() == 1
        ov_row = db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.product_id == product.id).first()
        assert ov_row.sku_code == f"SKU-{tag}" and ov_row.is_orderable is True
        vmm = db.query(VendorMaterialMapping).filter(
            VendorMaterialMapping.vendor_id == vendor_id,
            VendorMaterialMapping.material_id == h["material_id"],
        ).first()
        assert vmm and vmm.mapping_status == "verified"
        pub_records = db.query(CataloguePublicationRecord).filter(CataloguePublicationRecord.submission_id == sub_id).all()
        assert {r.entity_type for r in pub_records} >= {"vendor_listing", "catalogue_product", "product_variant", "orderable_variant"}
    finally:
        db.close()

    # idempotent repeated publish does not duplicate entities
    db = TEST_SESSION()
    try:
        product_count_before = db.query(CatalogueProduct).filter(CatalogueProduct.material_id == h["material_id"]).count()
        listing_count_before = db.query(VendorProductListing).filter(VendorProductListing.vendor_id == vendor_id).count()
    finally:
        db.close()
    pub2 = client.post(f"/api/v1/admin/catalogue/submissions/{sub_id}/publish", json={}, headers=admin_h)
    assert pub2.status_code == 200 and pub2.json()["already_published"] is True
    db = TEST_SESSION()
    try:
        assert db.query(CatalogueProduct).filter(CatalogueProduct.material_id == h["material_id"]).count() == product_count_before
        assert db.query(VendorProductListing).filter(VendorProductListing.vendor_id == vendor_id).count() == listing_count_before
    finally:
        db.close()

    history = client.get(f"/api/v1/admin/catalogue/submissions/{sub_id}/history", headers=admin_h).json()["history"]
    actions = [x["action"] for x in history]
    for expected in ("uploaded", "submitted", "correction_requested", "row_corrected", "resubmitted", "approved", "published"):
        assert expected in actions, actions


def test_duplicate_update_existing_preserves_catalogue_ids_and_admin_mapping_proposals():
    tag = uuid.uuid4().hex[:6]
    vendor_id, vh = _reg_vendor(f"Duplicate Vendor {tag}")
    h = _seed_hierarchy(tag)
    admin_h = _admin_headers()

    # Existing approved listing + existing catalogue product/variant/orderable
    db = TEST_SESSION()
    try:
        existing_listing = VendorProductListing(
            id=f"vpl_{uuid.uuid4().hex[:10]}",
            vendor_id=vendor_id,
            material_id=h["material_id"],
            product_name=h["material_name"],
            brand=h["brand_name"],
            specification="Old spec",
            unit="Bags",
            unit_price_paise=40000,
            gst_rate_bps=2800,
            gst_included=True,
            availability_status="in_stock",
            listing_status="approved",
            is_active=True,
        )
        db.add(existing_listing)
        existing_product = CatalogueProduct(
            id=f"prd_{uuid.uuid4().hex[:10]}",
            material_id=h["material_id"],
            brand_id=h["brand_id"],
            manufacturer_id=h["manufacturer_id"],
            name=h["material_name"],
            normalized_name=h["material_name"].lower(),
            model_name="OLD-MODEL",
            verification_status="verified",
            is_orderable=True,
            is_active=True,
        )
        db.add(existing_product)
        db.flush()
        existing_variant = CatalogueProductVariant(
            id=f"pvr_{uuid.uuid4().hex[:10]}",
            product_id=existing_product.id,
            variant_name="OLD-MODEL",
            normalized_variant_name="old model",
            unit="Bags",
            verification_status="verified",
            is_active=True,
        )
        db.add(existing_variant)
        db.flush()
        existing_orderable = CatalogueOrderableVariant(
            id=f"ovr_{uuid.uuid4().hex[:10]}",
            variant_id=existing_variant.id,
            product_id=existing_product.id,
            material_id=h["material_id"],
            sku_code=f"OLD-SKU-{tag}",
            display_label=f"{h['material_name']} OLD-MODEL",
            normalized_label=f"{h['material_name'].lower()} old model",
            unit="Bags",
            is_orderable=True,
            verification_status="verified",
            is_active=True,
        )
        db.add(existing_orderable)
        db.commit()
        existing_ids = {
            "listing_id": existing_listing.id,
            "product_id": existing_product.id,
            "variant_id": existing_variant.id,
            "orderable_id": existing_orderable.id,
        }
    finally:
        db.close()

    csv_text = (
        "product_name,category_name,subcategory_name,material_type,model_name,sku_code,description,specifications,brand,unit,unit_price,gst_rate,gst_included,min_order_qty,availability_status\n"
        f'"{h["material_name"]}","{h["category_name"]}","{h["subcategory_name"]}",TestType,NEW-MODEL,OLD-SKU-{tag},Updated test product,"{{""grade"":""53""}}","{h["brand_name"]}",Bags,450,28,true,20,in_stock\n'
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("dupes.csv", csv_text.encode("utf-8"), "text/csv")},
        headers=vh,
    )
    assert up.status_code == 200, up.text
    batch = up.json()
    row = batch["rows"][0]
    assert row["duplicate_flag"] is True
    candidates = row["duplicate_candidates"]
    listing_cand = next(c for c in candidates if c["target_type"] == "vendor_listing" and c["target_id"] == existing_ids["listing_id"])
    assert listing_cand["existing_record"] and listing_cand["uploaded_record"]
    assert listing_cand["differences"] and listing_cand["suggested_action"] == "update_existing"

    resolved = client.post(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{row['id']}/duplicate-resolution",
        json={"action": "update_existing", "target_type": "vendor_listing", "target_id": existing_ids["listing_id"]},
        headers=vh,
    )
    assert resolved.status_code == 200, resolved.text
    assert resolved.json()["duplicate_action"] == "update_existing"
    assert resolved.json()["duplicate_target_id"] == existing_ids["listing_id"]

    conf = client.post(f"/api/v1/vendors/me/imports/{batch['id']}/confirm", json={"idempotency_key": f"dup-{tag}"}, headers=vh)
    assert conf.status_code == 200, conf.text
    # update-existing rows do not create a duplicate listing nor unpublish the existing listing before approval
    sub_id = conf.json()["submission_id"]
    db = TEST_SESSION()
    try:
        existing_row = db.query(VendorProductListing).filter(VendorProductListing.id == existing_ids["listing_id"]).first()
        assert existing_row.listing_status == "approved" and existing_row.unit_price_paise == 40000
        assert db.query(VendorProductListing).filter(VendorProductListing.vendor_id == vendor_id).count() == 1
    finally:
        db.close()

    rev = client.post(f"/api/v1/admin/catalogue/submissions/{sub_id}/review", json={"decision": "approved"}, headers=admin_h)
    assert rev.status_code == 200, rev.text
    pub = client.post(f"/api/v1/admin/catalogue/submissions/{sub_id}/publish", json={}, headers=admin_h)
    assert pub.status_code == 200, pub.text
    assert pub.json()["published_rows"] == 1
    result = pub.json()["published"][0]
    assert result["listing_id"] == existing_ids["listing_id"]
    assert result["listing_action"] == "updated"

    db = TEST_SESSION()
    try:
        listing = db.query(VendorProductListing).filter(VendorProductListing.id == existing_ids["listing_id"]).first()
        assert listing.unit_price_paise == 45000 and listing.listing_status == "approved"
        assert db.query(VendorProductListing).filter(VendorProductListing.vendor_id == vendor_id).count() == 1
        product = db.query(CatalogueProduct).filter(CatalogueProduct.id == existing_ids["product_id"]).first()
        assert product.model_name == "NEW-MODEL"
        assert db.query(CatalogueProduct).filter(CatalogueProduct.material_id == h["material_id"]).count() == 1
        assert db.query(CatalogueProductVariant).filter(CatalogueProductVariant.product_id == product.id).count() == 1
        assert db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.product_id == product.id).count() == 1
        ov = db.query(CatalogueOrderableVariant).filter(CatalogueOrderableVariant.id == existing_ids["orderable_id"]).first()
        assert ov.variant_id == existing_ids["variant_id"] and ov.sku_code == f"OLD-SKU-{tag}"
    finally:
        db.close()

    # -- admin mapping + category proposals, no invented brands/categories on publish -----------
    db = TEST_SESSION()
    try:
        cat_count_before = db.query(Category).count()
        sub_count_before = db.query(Subcategory).count()
        brand_count_before = db.query(Brand).count()
        mfr_count_before = db.query(Manufacturer).count()
    finally:
        db.close()

    unknown_brand = f"Never Invented Brand {tag}"
    csv_unmapped = (
        "product_name,category_name,subcategory_name,material_type,brand,unit,unit_price,gst_rate\n"
        f'Novel Product {tag},Brand New Category {tag},Brand New Sub {tag},Speciality,"{unknown_brand}",Nos,250,12\n'
        f'Second Novel Product {tag},Brand New Category {tag},Brand New Sub {tag},Speciality,"{unknown_brand}",Nos,260,12\n'
        f'Third Unmapped Product {tag},Other New Category {tag},Other New Sub {tag},Speciality,,Nos,270,12\n'
    )
    up2 = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("unmapped.csv", csv_unmapped.encode("utf-8"), "text/csv")},
        headers=vh,
    )
    assert up2.status_code == 200, up2.text
    b2 = up2.json()
    assert b2["total_rows"] == 3
    proposals = b2["summary"]["category_proposals"]
    assert len(proposals) == 2  # same unmatched category/sub reused across rows 1 and 2
    for r in b2["rows"]:
        assert r["matches"]["material_id"] is None
        assert r["matched_brand"] if "matched_brand" in r else True

    # confirm and approve before mapping; publish must refuse unmapped rows
    conf2 = client.post(f"/api/v1/vendors/me/imports/{b2['id']}/confirm", json={"idempotency_key": f"unmapped-{tag}"}, headers=vh)
    assert conf2.status_code == 200, conf2.text
    sub2_id = conf2.json()["submission_id"]
    rev2 = client.post(f"/api/v1/admin/catalogue/submissions/{sub2_id}/review", json={"decision": "approved"}, headers=admin_h)
    assert rev2.status_code == 200, rev2.text
    blocked = client.post(f"/api/v1/admin/catalogue/submissions/{sub2_id}/publish", json={}, headers=admin_h)
    assert blocked.status_code == 422 and "mapped" in blocked.text.lower()

    # category proposal review creates the explicitly approved hierarchy once (no duplicate entries)
    props = client.get(f"/api/v1/admin/catalogue/submissions/{sub2_id}", headers=admin_h).json()["category_proposals"]
    prop_new = next(p for p in props if p["proposed_name"].startswith("Brand New Category"))
    bad_reject = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub2_id}/category-proposals/{prop_new['id']}/review",
        json={"decision": "reject"},
        headers=admin_h,
    )
    assert bad_reject.status_code == 400
    appr_prop = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub2_id}/category-proposals/{prop_new['id']}/review",
        json={"decision": "approve", "notes": "Approved new category for test"},
        headers=admin_h,
    )
    assert appr_prop.status_code == 200, appr_prop.text
    assert appr_prop.json()["status"] == "approved"
    created_cat_id = appr_prop.json()["proposal"]["mapped_category_id"]
    created_sub_id = appr_prop.json()["proposal"]["mapped_subcategory_id"]

    # second proposal mapped to existing hierarchy rather than creating duplicates
    prop_other = next(p for p in props if p["proposed_name"].startswith("Other New Category"))
    mapped_prop = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub2_id}/category-proposals/{prop_other['id']}/review",
        json={"decision": "map_existing", "category_id": h["category_id"], "subcategory_id": h["subcategory_id"]},
        headers=admin_h,
    )
    assert mapped_prop.status_code == 200, mapped_prop.text
    assert mapped_prop.json()["status"] == "mapped_existing"

    # rows now have matched category/subcategory; map material and existing brand explicitly
    detail2 = client.get(f"/api/v1/admin/catalogue/submissions/{sub2_id}", headers=admin_h).json()
    row_novel = next(r for r in detail2["rows"] if r["product_name"] == f"Novel Product {tag}")
    assert row_novel["matches"]["category_id"] == created_cat_id
    assert row_novel["matches"]["subcategory_id"] == created_sub_id
    assert row_novel["matches"]["material_id"] is None
    mapped_row = client.post(
        f"/api/v1/admin/catalogue/submissions/{sub2_id}/rows/{row_novel['workflow_row_id']}/map",
        json={"material_id": h["material_id"], "brand_id": h["brand_id"]},
        headers=admin_h,
    )
    assert mapped_row.status_code == 200, mapped_row.text
    mr = mapped_row.json()
    assert mr["matches"]["material_id"] == h["material_id"]
    assert mr["matches"]["brand_id"] == h["brand_id"]
    assert mr["matches"]["manufacturer_id"] == h["manufacturer_id"]

    # publish only the mapped+approved row; other unmapped approved rows stay blocked
    pub_partial = client.post(f"/api/v1/admin/catalogue/submissions/{sub2_id}/publish", json={"row_ids": [row_novel["workflow_row_id"]]}, headers=admin_h)
    assert pub_partial.status_code == 200, pub_partial.text
    assert pub_partial.json()["published_rows"] == 1
    assert pub_partial.json()["submission_status"] == "partially_published"

    # verify no invented brand/manufacturer records were created from text; only approved hierarchy added
    db = TEST_SESSION()
    try:
        assert db.query(Category).count() == cat_count_before + 1
        assert db.query(Subcategory).count() == sub_count_before + 1
        assert db.query(Brand).count() == brand_count_before
        assert db.query(Manufacturer).count() == mfr_count_before
        assert db.query(Brand).filter(Brand.name.ilike(f"%{unknown_brand}%")).first() is None
        # Keep the suite's shared seeded catalogue counts stable after proving
        # the explicit approval created exactly one hierarchy entry.
        db.query(Subcategory).filter(Subcategory.id == created_sub_id).delete(synchronize_session=False)
        db.query(Category).filter(Category.id == created_cat_id).delete(synchronize_session=False)
        db.commit()
    finally:
        db.close()


def test_low_confidence_manual_verification_and_duplicate_sku_validation():
    tag = uuid.uuid4().hex[:6]
    _, vh = _reg_vendor(f"Confidence Vendor {tag}")
    h = _seed_hierarchy(tag)

    # validator flags low-confidence extraction as requiring manual correction
    norm, details = validate_row_detailed({
        "product_name": "Low Confidence Item",
        "unit": "Bags",
        "unit_price": "100",
        "_extraction_confidence": "low",
    })
    assert norm["requires_manual_correction"] is True
    assert norm["extraction_confidence"] == "low"
    assert not details

    # duplicated SKU inside one upload is a clear record-specific error on the later row
    csv_text = (
        "product_name,category_name,subcategory_name,sku_code,brand,unit,unit_price\n"
        f'First SKU Item {tag},{h["category_name"]},{h["subcategory_name"]},DUP-{tag},{h["brand_name"]},Bags,100\n'
        f'Second SKU Item {tag},{h["category_name"]},{h["subcategory_name"]},DUP-{tag},{h["brand_name"]},Bags,120\n'
    )
    up = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("dupsku.csv", csv_text.encode("utf-8"), "text/csv")},
        headers=vh,
    )
    assert up.status_code == 200, up.text
    b = up.json()
    assert b["rows"][1]["row_status"] == "error"
    assert any("duplicate sku" in e.lower() for e in b["rows"][1]["validation_errors"])
    assert any(c["type"] == "duplicate_sku_uploaded" for c in b["rows"][1]["duplicate_candidates"])

    # simulate a low-confidence persisted row: blocked until manually corrected
    db = TEST_SESSION()
    try:
        from packages.db.models import CatalogueSubmissionRow
        wrow = db.query(CatalogueSubmissionRow).filter(CatalogueSubmissionRow.source_row_id == b["rows"][0]["id"]).first()
        wrow.requires_manual_correction = True
        wrow.extraction_confidence = "low"
        db.commit()
    finally:
        db.close()
    reval = client.post(f"/api/v1/vendors/me/imports/{b['id']}/revalidate", headers=vh).json()
    low_row = reval["rows"][0]
    assert low_row["row_status"] == "error"
    assert any("low-confidence" in e.lower() or "manual verification" in e.lower() for e in low_row["validation_errors"])
    assert b["rows"][0]["row_number"] == 1 and b["rows"][0]["row_number"] in reval["summary"]["low_confidence_rows"]

    fixed = client.put(
        f"/api/v1/vendors/me/imports/{b['id']}/rows/{b['rows'][0]['id']}",
        json={"description": "Verified manually by supplier"},
        headers=vh,
    )
    assert fixed.status_code == 200, fixed.text
    assert fixed.json()["requires_manual_correction"] is False
    assert fixed.json()["row_status"] == "ready"
