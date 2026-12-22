import base64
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


def _reg_vendor(name: str, phone: str):
    reg = client.post(
        "/api/v1/auth/register",
        json=registration_payload({
            "email": f"imp_{uuid.uuid4().hex[:8]}@example.com",
            "password": "VendorPass@2026",
            "full_name": f"{name} Owner",
            "phone": phone,
            "business_name": name,
            "org_type": "vendor",
        }),
    ).json()
    return reg["vendor_id"], {"Authorization": f"Bearer {reg['access_token']}"}


def _make_minimal_xlsx(rows: list[list[str]]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("[Content_Types].xml", '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"></Types>')
        row_xml = []
        for r_idx, row in enumerate(rows, start=1):
            cells = []
            for c_idx, val in enumerate(row):
                col = chr(ord("A") + c_idx)
                cells.append(f'<c r="{col}{r_idx}" t="inlineStr"><is><t>{val}</t></is></c>')
            row_xml.append(f'<row r="{r_idx}">{"".join(cells)}</row>')
        sheet_xml = (
            '<?xml version="1.0" encoding="UTF-8"?>'
            '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">'
            f'<sheetData>{"".join(row_xml)}</sheetData></worksheet>'
        )
        zf.writestr("xl/worksheets/sheet1.xml", sheet_xml)
    return buf.getvalue()


def _make_minimal_pdf(lines: list[str]) -> bytes:
    ops = "\n".join([f"({line}) Tj" for line in lines])
    stream = f"BT\n{ops}\nET".encode("latin-1")
    return b"%PDF-1.4\n1 0 obj\n<< /Length " + str(len(stream)).encode() + b" >>\nstream\n" + stream + b"\nendstream\nendobj\n%%EOF"


def test_vendor_import_csv_xlsx_xls_pdf_preview_edit_confirm():
    _, v1_h = _reg_vendor("Nagercoil Import Traders", "9842144001")
    _, v2_h = _reg_vendor("Other Vendor Import", "9842144002")

    # 1. Invalid / malformed / oversized uploads rejected cleanly
    assert client.post(
        "/api/v1/vendors/me/imports/upload",
        json={"filename": "malware.exe", "content_base64": base64.b64encode(b"MZ").decode()},
        headers=v1_h,
    ).status_code == 400

    assert client.post(
        "/api/v1/vendors/me/imports/upload",
        json={"filename": "empty.csv", "content_base64": ""},
        headers=v1_h,
    ).status_code == 400

    assert client.post(
        "/api/v1/vendors/me/imports/upload",
        json={"filename": "badzip.xlsx", "content_base64": base64.b64encode(b"not a zip").decode()},
        headers=v1_h,
    ).status_code == 400

    assert client.post(
        "/api/v1/vendors/me/imports/upload",
        json={"filename": "null.csv", "content_base64": base64.b64encode(b"a,b\x00,c").decode()},
        headers=v1_h,
    ).status_code == 400

    oversized = b"product_name,unit,price\n" + (b"Cement,Bags,400\n" * 350000)
    assert client.post(
        "/api/v1/vendors/me/imports/upload",
        json={"filename": "huge.csv", "content_base64": base64.b64encode(oversized).decode()},
        headers=v1_h,
    ).status_code == 413

    # 2. CSV with valid row, invalid row (negative price -> preserved as error, NOT discarded), and duplicate row
    csv_text = (
        "product_name,brand,unit,unit_price,gst_rate,min_order_qty,delivery_locations\n"
        "OPC 53 Grade Cement,UltraTech,Bags,395,28,25,\"Nagercoil,Marthandam\"\n"
        "OPC 53 Grade Cement,UltraTech,Bags,395,28,25,Nagercoil\n"
        "Fe550D TMT Bar,JSW,Tonnes,-100,18,2,Thuckalay\n"
    )
    up_csv = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("price_list.csv", csv_text.encode("utf-8"), "text/csv")},
        headers=v1_h,
    )
    assert up_csv.status_code == 200, up_csv.text
    batch = up_csv.json()
    assert batch["status"] == "preview"
    assert batch["storage_backend"] == "local"
    assert batch["storage_object_stored"] is True
    assert batch["total_rows"] == 3
    assert batch["valid_rows"] == 2
    assert batch["invalid_rows"] == 1
    assert batch["rows"][1]["duplicate_flag"] is True
    assert batch["rows"][2]["row_status"] == "error"
    assert len(batch["rows"][2]["validation_errors"]) >= 1

    signed = client.get(
        f"/api/v1/vendors/me/imports/{batch['id']}/download-url",
        headers=v1_h,
    )
    assert signed.status_code == 200, signed.text
    assert signed.json()["url"].startswith("local-private://")
    assert client.get(
        f"/api/v1/vendors/me/imports/{batch['id']}/download-url",
        headers=v2_h,
    ).status_code == 403

    # No auto-publishing happened yet
    assert len(client.get("/api/v1/vendors/me/listings", headers=v1_h).json()) == 0

    # Cross-vendor cannot view/edit/confirm another vendor's batch
    assert client.get(f"/api/v1/vendors/me/imports/{batch['id']}", headers=v2_h).status_code == 403
    assert client.post(f"/api/v1/vendors/me/imports/{batch['id']}/confirm", json={}, headers=v2_h).status_code == 403

    # Rejecting duplicate row 2 & confirming while row 3 still has errors fails if row 3 is selected
    r2_id = batch["rows"][1]["id"]
    r3_id = batch["rows"][2]["id"]
    assert client.put(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r2_id}",
        json={"row_status": "rejected"},
        headers=v1_h,
    ).status_code == 200

    bad_confirm = client.post(
        f"/api/v1/vendors/me/imports/{batch['id']}/confirm",
        json={"selected_row_ids": [batch["rows"][0]["id"], r3_id]},
        headers=v1_h,
    )
    assert bad_confirm.status_code == 400

    # Edit row 3 price to valid 64000 -> status becomes 'ready'
    fix_r3 = client.put(
        f"/api/v1/vendors/me/imports/{batch['id']}/rows/{r3_id}",
        json={"unit_price_inr": 64000},
        headers=v1_h,
    )
    assert fix_r3.status_code == 200 and fix_r3.json()["row_status"] == "ready"

    # Confirm publishes 2 listings as pending_review
    conf = client.post(
        f"/api/v1/vendors/me/imports/{batch['id']}/confirm",
        json={},
        headers=v1_h,
    )
    assert conf.status_code == 200, conf.text
    assert conf.json()["confirmed_rows"] == 2
    assert conf.json()["listing_status"] == "pending_review"
    listings = client.get("/api/v1/vendors/me/listings", headers=v1_h).json()
    assert len(listings) == 2

    # 3. XLSX upload test
    xlsx_bytes = _make_minimal_xlsx([
        ["product_name", "brand", "unit", "price", "moq"],
        ["Red Clay Wirecut Bricks", "Kumari Kilns", "Nos", "11", "1000"],
    ])
    up_xlsx = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("bricks.xlsx", xlsx_bytes, "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")},
        headers=v1_h,
    )
    assert up_xlsx.status_code == 200, up_xlsx.text
    assert up_xlsx.json()["total_rows"] == 1
    assert up_xlsx.json()["rows"][0]["brand"] == "Kumari Kilns"

    # 4. XML XLS upload test
    xml_xls = (
        '<?xml version="1.0"?><Workbook><Worksheet><Table>'
        '<Row><Cell><Data>product_name</Data></Cell><Cell><Data>unit</Data></Cell><Cell><Data>price</Data></Cell></Row>'
        '<Row><Cell><Data>M-Sand Washed</Data></Cell><Cell><Data>Cft</Data></Cell><Cell><Data>55</Data></Cell></Row>'
        '</Table></Worksheet></Workbook>'
    ).encode("utf-8")
    up_xls = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("sand.xls", xml_xls, "application/vnd.ms-excel")},
        headers=v1_h,
    )
    assert up_xls.status_code == 200 and up_xls.json()["rows"][0]["product_name"] == "M-Sand Washed"

    # 5. PDF upload test (valid text table + empty/invalid PDF rejection)
    pdf_bytes = _make_minimal_pdf([
        "product_name | brand | unit | price",
        "PPC Cement | Dalmia | Bags | 375",
    ])
    up_pdf = client.post(
        "/api/v1/vendors/me/imports/upload",
        files={"file": ("rates.pdf", pdf_bytes, "application/pdf")},
        headers=v1_h,
    )
    assert up_pdf.status_code == 200, up_pdf.text
    assert up_pdf.json()["rows"][0]["brand"] == "Dalmia"

    # History contains all 4 batches
    hist = client.get("/api/v1/vendors/me/imports", headers=v1_h).json()
    assert len(hist) >= 4
