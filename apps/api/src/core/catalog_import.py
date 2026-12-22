"""Safe, zero-external-dependency parser and validator for vendor catalogue uploads (CSV, XLSX, XLS, PDF)."""

from __future__ import annotations

import csv
import io
import json
import re
import struct
import zipfile
import zlib
import xml.etree.ElementTree as ET
from typing import Any, Dict, List, Optional, Tuple

MAX_IMPORT_BYTES = 5 * 1024 * 1024  # 5 MB strict limit
MAX_DECOMPRESSED_XML_BYTES = 20 * 1024 * 1024  # Zip-bomb guard
MAX_IMPORT_ROWS = 1000
MAX_SHEET_ROWS = 2000
MAX_SHEET_COLS = 200
MAX_CELLS = 200_000
MAX_CELL_CHARS = 10_000
MAX_ZIP_ENTRIES = 256
MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024
MAX_ZIP_COMPRESSION_RATIO = 100
MAX_PDF_STREAMS = 200
MAX_SST_ITEMS = 50_000
MAX_SST_CHARS = 2_000_000
ALLOWED_EXTENSIONS = {"csv", "xlsx", "xls", "pdf"}
ALLOWED_AVAIL = {"in_stock", "made_to_order", "limited", "out_of_stock"}
MAX_FIELD_LENGTHS = {
    "product_name": 255,
    "category_name": 255,
    "subcategory_name": 255,
    "material_type": 255,
    "model_name": 255,
    "brand": 150,
    "vendor_name": 255,
    "sku_code": 120,
    "unit": 50,
    "description": 5000,
    "specification": 10000,
    "source_document": 500,
    "source_row_ref": 100,
}
ALLOWED_MIME_TYPES = {
    "csv": {
        "text/csv", "text/plain", "application/csv", "application/vnd.ms-excel",
        "application/octet-stream", "",
    },
    "xlsx": {
        "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "application/zip", "application/octet-stream", "",
    },
    "xls": {
        "application/vnd.ms-excel", "application/x-ms-excel", "application/x-excel",
        "application/vnd.sealed.xls", "text/xml", "application/xml", "text/plain",
        "application/octet-stream", "",
    },
    "pdf": {"application/pdf", "application/x-pdf", "application/octet-stream", ""},
}
UNSAFE_XLSX_MEMBERS = {
    "xl/vbaproject.bin",
    "xl/macrosheets/sheet1.xml",
}
OCR_MESSAGE_NO_ENGINE = (
    "PDF contains no extractable text. It appears to be a scanned or image-only PDF; "
    "OCR is not available on this server, so upload CSV/XLS/XLSX or a text-based PDF."
)


def validate_upload_mime(ext: str, content_type: Optional[str]) -> None:
    """Validate declared MIME type against the extension; empty is allowed for JSON API uploads."""
    normalized = (content_type or "").split(";", 1)[0].strip().lower()
    allowed = ALLOWED_MIME_TYPES.get(ext)
    if allowed is None:
        return
    if normalized not in allowed:
        raise CatalogImportError(
            f"File MIME type '{normalized}' does not match the '.{ext}' extension.",
            400,
        )


def _check_content_signature(ext: str, data: bytes) -> None:
    head = data[:16]
    if ext == "csv":
        if head.startswith((b"PK\x03\x04", b"%PDF-", b"\xd0\xcf\x11\xe0")):
            raise CatalogImportError("CSV file content does not match its extension.", 400)
        if b"\x00" in data[:4096]:
            raise CatalogImportError("Malformed CSV file: contains binary NUL bytes.", 400)
    elif ext == "xlsx":
        if not data.startswith(b"PK\x03\x04"):
            raise CatalogImportError("Invalid XLSX file signature.", 400)
    elif ext == "pdf":
        if not data.lstrip().startswith(b"%PDF-"):
            raise CatalogImportError("Invalid PDF file signature.", 400)
    elif ext == "xls":
        stripped = data.lstrip()
        if not (stripped.startswith(b"<?xml") or stripped.startswith(b"<Workbook") or data.startswith(b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1")):
            raise CatalogImportError("Invalid XLS file signature.", 400)


def _has_control_chars(text: str) -> bool:
    return any(ord(ch) < 32 and ch not in "\t\n\r" for ch in text)


def _formula_like(value: str) -> bool:
    stripped = str(value or "").lstrip()
    return bool(stripped) and stripped[0] in {"=", "+", "-", "@"} and not re.fullmatch(r"-\d+(\.\d+)?", stripped)


class CatalogImportError(ValueError):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.status_code = status_code


def _norm_header(h: str) -> str:
    s = re.sub(r"[^a-z0-9]+", "_", str(h or "").strip().lower()).strip("_")
    aliases = {
        "product": "product_name",
        "product_name": "product_name",
        "item": "product_name",
        "item_name": "product_name",
        "material_name": "product_name",
        "name": "product_name",
        "material": "material_ref",
        "material_code": "material_ref",
        "brand": "brand",
        "make": "brand",
        "manufacturer": "brand",
        "manufacturer_name": "brand",
        "specification": "specification",
        "specifications": "specifications",
        "spec": "specification",
        "specs": "specification",
        "description": "description",
        "product_description": "description",
        "category": "category_name",
        "category_name": "category_name",
        "subcategory": "subcategory_name",
        "sub_category": "subcategory_name",
        "subcategory_name": "subcategory_name",
        "material_type": "material_type",
        "product_type": "material_type",
        "model": "model_name",
        "model_name": "model_name",
        "model_number": "model_name",
        "model_no": "model_name",
        "product_model": "model_name",
        "sku": "sku_code",
        "sku_code": "sku_code",
        "product_code": "sku_code",
        "product_sku": "sku_code",
        "item_code": "sku_code",
        "supplier": "vendor_name",
        "supplier_name": "vendor_name",
        "vendor": "vendor_name",
        "vendor_name": "vendor_name",
        "source_document": "source_document",
        "source_file": "source_document",
        "source_page": "source_page",
        "page": "source_page",
        "source_row": "source_row_ref",
        "source_row_ref": "source_row_ref",
        "row_ref": "source_row_ref",
        "unit": "unit",
        "uom": "unit",
        "price": "unit_price",
        "unit_price": "unit_price",
        "rate": "unit_price",
        "unit_price_inr": "unit_price",
        "price_inr": "unit_price",
        "gst": "gst_rate",
        "gst_rate": "gst_rate",
        "gst_percent": "gst_rate",
        "tax": "gst_rate",
        "gst_included": "gst_included",
        "availability": "availability_status",
        "availability_status": "availability_status",
        "stock": "availability_status",
        "moq": "min_order_qty",
        "min_order_qty": "min_order_qty",
        "minimum_order_qty": "min_order_qty",
        "delivery_locations": "delivery_locations",
        "locations": "delivery_locations",
        "delivery_towns": "delivery_locations",
    }
    return aliases.get(s, s)


def _enforce_matrix_limits(rows: int, cols: int, cells: int) -> None:
    if rows > MAX_SHEET_ROWS:
        raise CatalogImportError("Worksheet exceeds the maximum supported row limit.", 422)
    if cols > MAX_SHEET_COLS:
        raise CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422)
    if cells > MAX_CELLS:
        raise CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422)


def _reject_xml_dtd(xml_bytes: bytes) -> None:
    lowered = xml_bytes[:4096].lower()
    if b"<!doctype" in lowered or b"<!entity" in lowered:
        raise CatalogImportError("XML documents with DTD or entity declarations are not permitted.", 400)


def _rows_to_dicts(matrix: List[List[str]]) -> List[Dict[str, str]]:
    _enforce_matrix_limits(len(matrix), max((len(r) for r in matrix), default=0), sum(len(r) for r in matrix))
    clean: List[List[str]] = []
    row_numbers: List[int] = []
    for original_idx, r in enumerate(matrix, start=1):

        if len(r) > MAX_SHEET_COLS:
            raise CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422)
        row_clean = []
        for c in r:
            text = str(c if c is not None else "").strip()
            if len(text) > MAX_CELL_CHARS:
                raise CatalogImportError("Worksheet cell value exceeds the maximum supported length.", 422)
            row_clean.append(text)
        if any(row_clean):
            clean.append(row_clean)
            row_numbers.append(original_idx)

    if len(clean) > MAX_IMPORT_ROWS + 1:
        raise CatalogImportError(f"Uploaded file exceeds maximum allowed rows ({MAX_IMPORT_ROWS}).", 422)
    if len(clean) < 2:
        raise CatalogImportError("Uploaded file contains no data rows below header.", 422)
    headers = [_norm_header(h) for h in clean[0]]
    if "product_name" not in headers and "material_ref" not in headers:
        raise CatalogImportError(
            "Missing required column header (expected 'product_name' / 'item' / 'material_name').",
            422,
        )
    out: List[Dict[str, str]] = []
    for data_idx, row in enumerate(clean[1 : MAX_IMPORT_ROWS + 1], start=1):
        d: Dict[str, str] = {}
        warnings: List[str] = []
        for idx, val in enumerate(row):
            if idx < len(headers) and headers[idx]:
                d[headers[idx]] = val
                if _formula_like(val) and headers[idx] not in {"unit_price", "min_order_qty"}:
                    warnings.append(f"Formula-like text in column '{headers[idx]}' treated as literal text.")
        d["_source_row_ref"] = str(row_numbers[data_idx] if data_idx < len(row_numbers) else data_idx + 1)
        if warnings:
            d["_extraction_warnings"] = json.dumps(sorted(set(warnings)))
        out.append(d)
    return out


def _parse_csv_bytes(data: bytes) -> List[Dict[str, str]]:
    if b"\x00" in data:
        raise CatalogImportError("Malformed CSV file: contains binary NUL bytes.", 400)
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError:
        text = data.decode("latin-1")
    csv.field_size_limit(MAX_CELL_CHARS)
    reader = csv.reader(io.StringIO(text))
    matrix: List[List[str]] = []
    for row in reader:
        if len(row) > MAX_SHEET_COLS:
            raise CatalogImportError("CSV exceeds the maximum supported column limit.", 422)
        matrix.append(row)
        if len(matrix) > MAX_SHEET_ROWS:
            raise CatalogImportError("CSV exceeds the maximum supported row limit.", 422)
    return _rows_to_dicts(matrix)


def _col_letters_to_index(ref: str) -> int:
    col = 0
    for ch in ref:
        if ch.isalpha():
            col = col * 26 + (ord(ch.upper()) - ord("A") + 1)
        else:
            break
    return max(0, col - 1)


def _parse_xlsx_bytes(data: bytes) -> List[Dict[str, str]]:
    if not data.startswith(b"PK\x03\x04"):
        raise CatalogImportError("Invalid XLSX file signature.", 400)
    try:
        with zipfile.ZipFile(io.BytesIO(data), "r") as zf:
            infos = zf.infolist()
            if len(infos) > MAX_ZIP_ENTRIES:
                raise CatalogImportError("XLSX archive contains too many entries.", 400)
            for info in infos:
                if getattr(info, "flag_bits", 0) & 0x1:
                    raise CatalogImportError("Encrypted XLSX archives are not supported.", 400)
                if info.file_size > MAX_ZIP_ENTRY_BYTES:
                    raise CatalogImportError("XLSX archive entry exceeds safe size limit.", 400)
            total_uncomp = sum(info.file_size for info in infos)
            if total_uncomp > MAX_DECOMPRESSED_XML_BYTES:
                raise CatalogImportError("XLSX archive exceeds safe decompressed size limit.", 400)
            if total_uncomp > max(1024, len(data) * MAX_ZIP_COMPRESSION_RATIO):
                raise CatalogImportError("XLSX archive exceeds safe compression ratio limit.", 400)

            def read_entry(name: str, limit: int = MAX_ZIP_ENTRY_BYTES) -> bytes:
                with zf.open(name, "r") as handle:
                    content = handle.read(limit + 1)
                if len(content) > limit:
                    raise CatalogImportError("XLSX archive entry exceeds safe size limit.", 400)
                return content

            names = set(zf.namelist())
            lowered_names = {n.lower() for n in names}
            if any(name in lowered_names for name in UNSAFE_XLSX_MEMBERS) or any(
                n.endswith("vbaproject.bin") for n in lowered_names
            ):
                raise CatalogImportError("Macro-enabled spreadsheets are not permitted; upload a plain XLSX/CSV.", 400)
            if any(n.startswith("xl/externallinks/") for n in lowered_names):
                raise CatalogImportError("XLSX workbooks with external links are not permitted.", 400)
            external_targets = [n for n in names if n.endswith(".rels")]
            for rel_name in external_targets:
                try:
                    rel_bytes = read_entry(rel_name, 512 * 1024)
                except CatalogImportError:
                    raise
                _reject_xml_dtd(rel_bytes)
                rel_text = rel_bytes.decode("utf-8", errors="ignore")
                if 'TargetMode="External"' in rel_text or "TargetMode='External'" in rel_text:
                    raise CatalogImportError("XLSX workbooks with external relationships are not permitted.", 400)
            sheet_name = None
            for candidate in ("xl/worksheets/sheet1.xml",):
                if candidate in names:
                    sheet_name = candidate
                    break
            if not sheet_name:
                sheet_candidates = sorted(n for n in names if n.startswith("xl/worksheets/sheet") and n.endswith(".xml"))
                if not sheet_candidates:
                    raise CatalogImportError("XLSX file contains no readable worksheet.", 422)
                sheet_name = sheet_candidates[0]

            shared: List[str] = []
            if "xl/sharedStrings.xml" in names:
                sst_bytes = read_entry("xl/sharedStrings.xml")
                _reject_xml_dtd(sst_bytes)
                sst_root = ET.fromstring(sst_bytes)
                sst_chars = 0
                for si in sst_root.iter():
                    if si.tag.endswith("}si") or si.tag == "si":
                        if len(shared) >= MAX_SST_ITEMS:
                            raise CatalogImportError("XLSX shared strings table exceeds safe limit.", 400)
                        parts = [t.text or "" for t in si.iter() if t.tag.endswith("}t") or t.tag == "t"]
                        joined = "".join(parts)
                        sst_chars += len(joined)
                        if sst_chars > MAX_SST_CHARS:
                            raise CatalogImportError("XLSX shared strings table exceeds safe limit.", 400)
                        shared.append(joined)

            ws_bytes = read_entry(sheet_name)
            _reject_xml_dtd(ws_bytes)
            ws_root = ET.fromstring(ws_bytes)
            matrix: List[List[str]] = []
            cell_count = 0
            for row_el in ws_root.iter():
                if not (row_el.tag.endswith("}row") or row_el.tag == "row"):
                    continue
                if len(matrix) >= MAX_SHEET_ROWS:
                    raise CatalogImportError("Worksheet exceeds the maximum supported row limit.", 422)
                row_vals: Dict[int, str] = {}
                max_col = -1
                seq_col = 0
                for c_el in row_el:
                    if not (c_el.tag.endswith("}c") or c_el.tag == "c"):
                        continue
                    cell_count += 1
                    if cell_count > MAX_CELLS:
                        raise CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422)
                    ref = c_el.attrib.get("r", "")
                    col_idx = _col_letters_to_index(ref) if ref else seq_col
                    if col_idx < 0 or col_idx >= MAX_SHEET_COLS:
                        raise CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422)
                    seq_col = col_idx + 1
                    max_col = max(max_col, col_idx)
                    ctype = c_el.attrib.get("t", "")
                    val = ""
                    if ctype == "inlineStr":
                        val = "".join(t.text or "" for t in c_el.iter() if t.tag.endswith("}t") or t.tag == "t")
                    else:
                        v_el = next((ch for ch in c_el if ch.tag.endswith("}v") or ch.tag == "v"), None)
                        raw_v = v_el.text if (v_el is not None and v_el.text is not None) else ""
                        if ctype == "s" and raw_v.isdigit():
                            idx = int(raw_v)
                            val = shared[idx] if 0 <= idx < len(shared) else ""
                        else:
                            val = raw_v
                    row_vals[col_idx] = val
                if max_col >= 0:
                    matrix.append([row_vals.get(i, "") for i in range(max_col + 1)])
            return _rows_to_dicts(matrix)
    except CatalogImportError:
        raise
    except zipfile.BadZipFile:
        raise CatalogImportError("Malformed XLSX ZIP container.", 400)
    except Exception as exc:
        raise CatalogImportError(f"Could not parse XLSX workbook: {str(exc)[:120]}", 422)


def _decode_biff8_string(buf: bytes, offset: int, two_byte_len: bool = True) -> Tuple[str, int]:
    if two_byte_len:
        if offset + 3 > len(buf):
            return "", len(buf)
        char_len = struct.unpack_from("<H", buf, offset)[0]
        flags = buf[offset + 2]
        pos = offset + 3
    else:
        if offset + 2 > len(buf):
            return "", len(buf)
        char_len = buf[offset]
        flags = buf[offset + 1]
        pos = offset + 2
    is_utf16 = bool(flags & 0x01)
    has_rich = bool(flags & 0x08)
    has_ext = bool(flags & 0x04)
    c_runs = struct.unpack_from("<H", buf, pos)[0] if has_rich else 0
    if has_rich:
        pos += 2
    c_ext = struct.unpack_from("<I", buf, pos)[0] if has_ext else 0
    if has_ext:
        pos += 4
    byte_len = char_len * (2 if is_utf16 else 1)
    raw = buf[pos : pos + byte_len]
    pos += byte_len + (c_runs * 4) + c_ext
    text = raw.decode("utf-16le", errors="ignore") if is_utf16 else raw.decode("latin-1", errors="ignore")
    return text, pos


def _decode_rk(rk: int) -> float:
    is_div100 = bool(rk & 0x01)
    is_int = bool(rk & 0x02)
    if is_int:
        val = float(rk >> 2)
    else:
        raw = struct.pack("<Q", (rk & 0xFFFFFFFC) << 32)
        val = struct.unpack("<d", raw)[0]
    if is_div100:
        val /= 100.0
    return val


def _extract_ole2_workbook_stream(data: bytes) -> bytes:
    if len(data) < 512 or data[:8] != b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        raise CatalogImportError("Invalid XLS OLE2 header.", 400)
    sector_shift = struct.unpack_from("<H", data, 30)[0]
    sector_size = 1 << sector_shift
    if sector_size not in (512, 4096):
        raise CatalogImportError("Unsupported OLE2 sector size.", 400)
    sector_count = (len(data) - 512) // sector_size
    if sector_count <= 0:
        raise CatalogImportError("Malformed OLE2 container.", 400)
    first_dir_sec = struct.unpack_from("<I", data, 48)[0]
    difat: List[int] = []
    for i in range(109):
        val = struct.unpack_from("<i", data, 76 + i * 4)[0]
        if val >= 0:
            difat.append(val)

    def read_sec(sec: int) -> bytes:
        if sec < 0 or sec >= sector_count:
            raise CatalogImportError("Malformed OLE2 sector reference.", 400)
        off = 512 + sec * sector_size
        return data[off : off + sector_size]

    fat: List[int] = []
    for fsec in difat:
        sb = read_sec(fsec)
        for i in range(0, len(sb), 4):
            if len(fat) >= 1_000_000:
                raise CatalogImportError("OLE2 allocation table exceeds safe limit.", 400)
            fat.append(struct.unpack_from("<i", sb, i)[0])

    def read_chain(start_sec: int, max_bytes: Optional[int] = None) -> bytes:
        out = bytearray()
        cur = start_sec
        seen = set()
        limit = MAX_DECOMPRESSED_XML_BYTES if max_bytes is None else min(max_bytes, MAX_DECOMPRESSED_XML_BYTES)
        while cur >= 0 and cur not in seen and len(out) < limit:
            if cur >= sector_count:
                raise CatalogImportError("Malformed OLE2 sector chain.", 400)
            seen.add(cur)
            out.extend(read_sec(cur))
            cur = fat[cur] if cur < len(fat) else -2
        return bytes(out[:max_bytes]) if max_bytes is not None else bytes(out)

    dir_bytes = read_chain(first_dir_sec)
    for off in range(0, len(dir_bytes), 128):
        entry = dir_bytes[off : off + 128]
        if len(entry) < 128:
            break
        nlen = struct.unpack_from("<H", entry, 64)[0]
        if nlen < 2 or nlen > 64:
            continue
        name = entry[: nlen - 2].decode("utf-16le", errors="ignore")
        if name.lower() in ("workbook", "book"):
            start_sec = struct.unpack_from("<i", entry, 116)[0]
            size = struct.unpack_from("<I", entry, 120)[0]
            return read_chain(start_sec, size)
    raise CatalogImportError("XLS file does not contain a readable Workbook stream.", 422)


def _parse_xls_bytes(data: bytes) -> List[Dict[str, str]]:
    stripped = data.lstrip()
    if stripped.startswith(b"<?xml") or stripped.startswith(b"<Workbook"):
        try:
            xml_text = stripped.decode("utf-8-sig", errors="replace")
            lowered = xml_text[:4096].lower()
            if "<!doctype" in lowered or "<!entity" in lowered:
                raise CatalogImportError("XML documents with DTD or entity declarations are not permitted.", 400)
            root = ET.fromstring(xml_text)
            matrix: List[List[str]] = []
            cell_count = 0
            for row_el in root.iter():
                if row_el.tag.endswith("}Row") or row_el.tag == "Row":
                    if len(matrix) >= MAX_SHEET_ROWS:
                        raise CatalogImportError("Worksheet exceeds the maximum supported row limit.", 422)
                    row_vals = ["".join(c.itertext()).strip() for c in row_el]
                    if len(row_vals) > MAX_SHEET_COLS:
                        raise CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422)
                    cell_count += len(row_vals)
                    if cell_count > MAX_CELLS:
                        raise CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422)
                    if any(row_vals):
                        matrix.append(row_vals)
            return _rows_to_dicts(matrix)
        except CatalogImportError:
            raise
        except Exception as exc:
            raise CatalogImportError(f"Malformed XML XLS file: {str(exc)[:100]}", 422)

    stream = _extract_ole2_workbook_stream(data)
    sst: List[str] = []
    sst_chars = 0
    cells: Dict[Tuple[int, int], str] = {}

    def put_cell(r: int, c: int, value: str) -> None:
        if r < 0 or r >= MAX_SHEET_ROWS or c < 0 or c >= MAX_SHEET_COLS:
            raise CatalogImportError("Worksheet exceeds the maximum supported dimensions.", 422)
        if len(str(value)) > MAX_CELL_CHARS:
            raise CatalogImportError("Worksheet cell value exceeds the maximum supported length.", 422)
        if (r, c) not in cells and len(cells) >= MAX_CELLS:
            raise CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422)
        cells[(r, c)] = value

    pos = 0
    while pos + 4 <= len(stream):
        rec_id, rec_len = struct.unpack_from("<HH", stream, pos)
        pos += 4
        payload = stream[pos : pos + rec_len]
        pos += rec_len
        if rec_id == 0x00FC:  # SST
            if len(payload) >= 8:
                total_unique = struct.unpack_from("<I", payload, 4)[0]
                p = 8
                for _ in range(min(total_unique, MAX_SST_ITEMS)):
                    if p >= len(payload):
                        break
                    txt, p = _decode_biff8_string(payload, p, two_byte_len=True)
                    sst_chars += len(txt)
                    if sst_chars > MAX_SST_CHARS:
                        raise CatalogImportError("XLS shared strings table exceeds safe limit.", 400)
                    sst.append(txt)
        elif rec_id == 0x00FD and len(payload) >= 10:  # LABELSST
            r, c, _, idx = struct.unpack_from("<HHHI", payload, 0)
            if 0 <= idx < len(sst):
                put_cell(r, c, sst[idx])
        elif rec_id == 0x0204 and len(payload) >= 8:  # LABEL
            r, c, _ = struct.unpack_from("<HHH", payload, 0)
            txt, _ = _decode_biff8_string(payload, 6, two_byte_len=True)
            put_cell(r, c, txt)
        elif rec_id == 0x0203 and len(payload) >= 14:  # NUMBER
            r, c, _, num = struct.unpack_from("<HHHd", payload, 0)
            put_cell(r, c, str(int(num) if num.is_integer() else round(num, 4)))
        elif rec_id == 0x027E and len(payload) >= 10:  # RK
            r, c, _, rk = struct.unpack_from("<HHHi", payload, 0)
            val = _decode_rk(rk)
            put_cell(r, c, str(int(val) if val.is_integer() else round(val, 4)))
        elif rec_id == 0x00BD and len(payload) >= 6:  # MULRK
            r, c_first = struct.unpack_from("<HH", payload, 0)
            n = (len(payload) - 6) // 6
            for i in range(n):
                _, rk = struct.unpack_from("<Hi", payload, 4 + i * 6)
                val = _decode_rk(rk)
                put_cell(r, c_first + i, str(int(val) if val.is_integer() else round(val, 4)))

    if not cells:
        raise CatalogImportError("XLS workbook yielded no extractable cells.", 422)
    max_r = max(r for r, _ in cells)
    max_c = max(c for _, c in cells)
    matrix = [[cells.get((r, c), "") for c in range(max_c + 1)] for r in range(max_r + 1)]
    return _rows_to_dicts(matrix)


def _extract_pdf_text_lines(data: bytes) -> List[str]:
    if not data.startswith(b"%PDF-"):
        raise CatalogImportError("Invalid PDF file signature.", 400)
    if b"/Encrypt" in data:
        raise CatalogImportError("Encrypted PDFs cannot be imported.", 422)

    chunks: List[str] = []
    # Collect raw uncompressed text and zlib-compressed content streams
    streams = re.findall(rb"stream\r?\n(.*?)\r?\nendstream", data, flags=re.S)
    if len(streams) > MAX_PDF_STREAMS:
        raise CatalogImportError("PDF contains too many content streams.", 422)
    total_decoded = 0
    for st in streams:
        decoded_bytes = st
        if len(st) > 2 and st[0] == 0x78:
            try:
                decomp = zlib.decompressobj()
                remaining = MAX_DECOMPRESSED_XML_BYTES - total_decoded
                if remaining <= 0:
                    raise CatalogImportError("PDF content exceeds safe decompressed size limit.", 400)
                out = decomp.decompress(st, remaining + 1)
                if len(out) > remaining or decomp.unconsumed_tail:
                    raise CatalogImportError("PDF content exceeds safe decompressed size limit.", 400)
                if not decomp.eof:
                    tail = decomp.flush()
                    if len(out) + len(tail) > remaining:
                        raise CatalogImportError("PDF content exceeds safe decompressed size limit.", 400)
                    out += tail
                decoded_bytes = out
            except CatalogImportError:
                raise
            except Exception:
                decoded_bytes = st
        total_decoded += len(decoded_bytes)
        if total_decoded > MAX_DECOMPRESSED_XML_BYTES:
            raise CatalogImportError("PDF content exceeds safe decompressed size limit.", 400)
        chunks.append(decoded_bytes.decode("latin-1", errors="ignore"))
    if not chunks:
        chunks.append(data.decode("latin-1", errors="ignore"))

    lines: List[str] = []
    for chunk in chunks:
        # Extract literal strings inside (...) Tj or [...] TJ
        for m in re.finditer(r"\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[(.*?)\]\s*TJ", chunk, flags=re.S):
            if m.group(1) is not None:
                txt = m.group(1).replace(r"\(", "(").replace(r"\)", ")").replace(r"\\", "\\")
            else:
                parts = re.findall(r"\(([^()\\]*(?:\\.[^()\\]*)*)\)", m.group(2) or "")
                txt = "".join(p.replace(r"\(", "(").replace(r"\)", ")").replace(r"\\", "\\") for p in parts)
            txt = txt.strip()
            if txt:
                lines.append(txt)
    return lines


def _fitz_available():
    try:
        import fitz  # type: ignore
        return fitz
    except Exception:
        return None


def _ocr_engine_available() -> bool:
    try:
        import pytesseract  # type: ignore
        pytesseract.get_tesseract_version()
        return True
    except Exception:
        return False


def _extract_pdf_pages_fitz(data: bytes) -> Tuple[List[Tuple[int, str]], bool]:
    """Return [(page_number, page_text)] using PyMuPDF when the PDF is readable."""
    fitz = _fitz_available()
    if fitz is None:
        return [], False
    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception:
        return [], False
    pages: List[Tuple[int, str]] = []
    try:
        if getattr(doc, "is_encrypted", False):
            raise CatalogImportError("Encrypted PDFs cannot be imported.", 422)
        if doc.page_count > 100:
            raise CatalogImportError("PDF contains too many pages (maximum 100).", 422)
        for idx in range(doc.page_count):
            page = doc.load_page(idx)
            text = page.get_text("text") or ""
            pages.append((idx + 1, text))
    finally:
        try:
            doc.close()
        except Exception:
            pass
    return pages, True


def _ocr_pdf_pages_fitz(data: bytes) -> Tuple[List[Tuple[int, str]], bool]:
    fitz = _fitz_available()
    if fitz is None or not _ocr_engine_available():
        return [], False
    import pytesseract  # type: ignore
    from PIL import Image  # type: ignore
    try:
        doc = fitz.open(stream=data, filetype="pdf")
    except Exception:
        return [], False
    pages: List[Tuple[int, str]] = []
    try:
        if doc.page_count > 25:
            raise CatalogImportError("Scanned PDF contains too many pages for OCR (maximum 25).", 422)
        for idx in range(doc.page_count):
            page = doc.load_page(idx)
            pix = page.get_pixmap(dpi=200)
            img = Image.frombytes("RGB", (pix.width, pix.height), pix.samples)
            text = pytesseract.image_to_string(img) or ""
            pages.append((idx + 1, text))
    finally:
        try:
            doc.close()
        except Exception:
            pass
    return pages, True


def _pdf_text_to_rows(
    pages: List[Tuple[int, str]],
    *,
    confidence: str,
    requires_manual_correction: bool,
    extra_warnings: Optional[List[str]] = None,
) -> List[Dict[str, str]]:
    matrix: List[List[str]] = []
    matrix_pages: List[int] = []
    for page_no, page_text in pages:
        for raw_line in (page_text or "").splitlines():
            line = raw_line.strip()
            if not line:
                continue
            parsed: Optional[List[str]] = None
            if "|" in line:
                parsed = [c.strip() for c in line.split("|")]
            elif "\t" in line:
                parsed = [c.strip() for c in line.split("\t")]
            elif "," in line:
                try:
                    parsed = next(csv.reader([line]))
                except Exception:
                    parsed = line.split(",")
            else:
                cols = re.split(r"\s{2,}", line)
                if len(cols) >= 2:
                    parsed = cols
            if parsed:
                matrix.append(parsed)
                matrix_pages.append(page_no)
    if not matrix:
        raise CatalogImportError("PDF text could not be parsed into tabular product rows.", 422)
    rows = _rows_to_dicts(matrix)
    warnings = list(extra_warnings or [])
    for idx, row in enumerate(rows):
        matrix_idx = idx + 1
        page_no = matrix_pages[matrix_idx] if matrix_idx < len(matrix_pages) else 1
        row["_source_page"] = str(page_no)
        row["_extraction_confidence"] = confidence
        if requires_manual_correction:
            row["_requires_manual_correction"] = "true"
        row_warn = list(warnings)
        if row.get("_extraction_warnings"):
            try:
                row_warn.extend(json.loads(row["_extraction_warnings"]))
            except Exception:
                pass
        if row_warn:
            row["_extraction_warnings"] = json.dumps(sorted(set(row_warn)))
    return rows


def _parse_pdf_bytes(data: bytes) -> List[Dict[str, str]]:
    lines = _extract_pdf_text_lines(data)
    if lines:
        return _pdf_text_to_rows(
            [(1, "\n".join(lines))],
            confidence="high",
            requires_manual_correction=False,
        )

    pages, opened = _extract_pdf_pages_fitz(data)
    if opened:
        combined_text = "\n".join(text for _, text in pages)
        if combined_text.strip():
            return _pdf_text_to_rows(
                pages,
                confidence="high",
                requires_manual_correction=False,
            )
        ocr_pages, ocr_ok = _ocr_pdf_pages_fitz(data)
        if not ocr_ok:
            raise CatalogImportError(OCR_MESSAGE_NO_ENGINE, 422)
        combined_ocr = "\n".join(text for _, text in ocr_pages)
        if not combined_ocr.strip():
            raise CatalogImportError(
                "Scanned PDF OCR produced no readable text. Upload a clearer scan or CSV/XLSX.",
                422,
            )
        return _pdf_text_to_rows(
            ocr_pages,
            confidence="low",
            requires_manual_correction=True,
            extra_warnings=["OCR extraction is low confidence; verify every field before submission."],
        )

    raise CatalogImportError(OCR_MESSAGE_NO_ENGINE, 422)


def parse_uploaded_catalog_file(
    filename: str,
    data: bytes,
    content_type: Optional[str] = None,
) -> Tuple[str, List[Dict[str, str]]]:
    if not filename or "." not in filename:
        raise CatalogImportError("Filename must include a valid extension (.csv, .xlsx, .xls, .pdf).", 400)
    ext = filename.rsplit(".", 1)[-1].strip().lower()
    if ext not in ALLOWED_EXTENSIONS:
        raise CatalogImportError(f"Unsupported file type '.{ext}'. Allowed: CSV, XLSX, XLS, PDF.", 400)
    validate_upload_mime(ext, content_type)
    if not data or len(data) == 0:
        raise CatalogImportError("Uploaded file is empty.", 400)
    if len(data) > MAX_IMPORT_BYTES:
        raise CatalogImportError(f"File exceeds maximum allowed size of {MAX_IMPORT_BYTES // (1024 * 1024)} MB.", 413)
    _check_content_signature(ext, data)

    try:
        if ext == "csv":
            rows = _parse_csv_bytes(data)
        elif ext == "xlsx":
            rows = _parse_xlsx_bytes(data)
        elif ext == "xls":
            rows = _parse_xls_bytes(data)
        else:
            rows = _parse_pdf_bytes(data)

    except CatalogImportError:
        raise
    except Exception:
        raise CatalogImportError("Could not safely parse the uploaded file.", 422)

    document_ref = str(filename)[:500]
    for idx, row in enumerate(rows, start=2):
        row.setdefault("_source_document", document_ref)
        row.setdefault("_source_row_ref", str(idx))
        row.setdefault("_extraction_confidence", "high")
    return ext, rows



def validate_row_detailed(raw: Dict[str, Any]) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    """Validate and normalize one extracted row. Returns (normalized, error_details)."""
    details: List[Dict[str, Any]] = []
    warnings: List[str] = []

    def add_error(field: str, code: str, message: str) -> None:
        details.append({"field": field, "code": code, "message": message, "severity": "error"})

    def clean_text(key: str, label: Optional[str] = None) -> Optional[str]:
        value = raw.get(key)
        if value is None:
            return None
        text = str(value).strip()
        if not text:
            return None
        if _has_control_chars(text):
            add_error(key, "invalid_characters", f"{label or key} contains unsupported control characters")
            text = "".join(ch for ch in text if ord(ch) >= 32 or ch in "\t\n\r").strip()
        max_len = MAX_FIELD_LENGTHS.get(key)
        if max_len and len(text) > max_len:
            add_error(key, "too_long", f"{key} exceeds {max_len} characters")
        return text or None

    product_name = clean_text("product_name") or ""
    if not product_name:
        add_error("product_name", "required", "Missing product_name")

    brand = clean_text("brand")
    category_name = clean_text("category_name")
    subcategory_name = clean_text("subcategory_name")
    material_type = clean_text("material_type")
    model_name = clean_text("model_name")
    sku_code = clean_text("sku_code")
    description = clean_text("description")
    specification = clean_text("specification")
    specifications_raw = raw.get("specifications")
    specifications_json: Optional[str] = None
    if isinstance(specifications_raw, (dict, list)):
        specifications_json = json.dumps(specifications_raw, ensure_ascii=False)
    elif isinstance(specifications_raw, str) and specifications_raw.strip():
        try:
            parsed_spec = json.loads(specifications_raw)
            if isinstance(parsed_spec, (dict, list)):
                specifications_json = json.dumps(parsed_spec, ensure_ascii=False)
            else:
                warnings.append("specifications column is not a JSON object/list; kept as text specification.")
                if not specification:
                    specification = str(specifications_raw).strip()[:MAX_FIELD_LENGTHS["specification"]]
        except Exception:
            warnings.append("specifications column is not JSON; kept as text specification.")
            if not specification:
                specification = str(specifications_raw).strip()[:MAX_FIELD_LENGTHS["specification"]]
    vendor_name = clean_text("vendor_name")
    unit = clean_text("unit") or "Unit"
    source_document = clean_text("source_document")
    if not source_document and raw.get("_source_document") is not None:
        source_document = str(raw.get("_source_document")).strip()[:MAX_FIELD_LENGTHS["source_document"]] or None
    source_row_ref = clean_text("source_row_ref")
    if not source_row_ref and raw.get("_source_row_ref") is not None:
        source_row_ref = str(raw.get("_source_row_ref")).strip()[:MAX_FIELD_LENGTHS["source_row_ref"]] or None

    if sku_code and not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/\- ]{0,119}", sku_code):
        add_error("sku_code", "invalid_format", "sku_code contains unsupported characters")

    if model_name and not brand:
        warnings.append("model_name supplied without brand; brand left missing for manual review.")
    if not specification and description:
        # Keep description separate; legacy specification remains empty rather than copied.
        pass

    raw_price = str(raw.get("unit_price") or raw.get("unit_price_inr") or "").strip().replace(",", "")
    unit_price_paise: Optional[int] = None
    if raw_price:
        cleaned_price = re.sub(r"[₹INRinr\s]", "", raw_price)
        try:
            pval = float(cleaned_price)
            if pval < 0:
                add_error("unit_price", "negative", "unit_price cannot be negative")
            elif pval > 1_000_000_000:
                add_error("unit_price", "too_large", "unit_price exceeds the supported maximum")
            else:
                unit_price_paise = int(round(pval * 100))
        except ValueError:
            add_error("unit_price", "invalid_number", f"Invalid numeric price '{raw_price}'")

    raw_gst = str(raw.get("gst_rate") or raw.get("gst_rate_bps") or "").strip().replace("%", "")
    gst_rate_bps: Optional[int] = None
    if raw_gst:
        try:
            gval = float(raw_gst)
            # Accept percentage (0..28) or bps (e.g. 1800)
            bps = int(round(gval)) if gval >= 100 else int(round(gval * 100))
            if not (0 <= bps <= 2800):
                add_error("gst_rate", "out_of_range", "GST rate must be between 0% and 28%")
            else:
                gst_rate_bps = bps
        except ValueError:
            add_error("gst_rate", "invalid_number", f"Invalid GST value '{raw_gst}'")

    raw_gst_inc = raw.get("gst_included")
    if isinstance(raw_gst_inc, bool):
        gst_included = raw_gst_inc
    else:
        gst_inc_text = str(raw_gst_inc or "").strip().lower()
        gst_included = gst_inc_text in {"true", "1", "yes", "y", "included"}

    raw_avail = str(raw.get("availability_status") or "in_stock").strip().lower().replace(" ", "_")
    avail_map = {"available": "in_stock", "instock": "in_stock", "yes": "in_stock", "out": "out_of_stock"}
    avail = avail_map.get(raw_avail, raw_avail)
    if avail not in ALLOWED_AVAIL:
        add_error("availability_status", "invalid_value", f"Invalid availability '{raw_avail}'")
        avail = "in_stock"

    raw_moq = str(raw.get("min_order_qty") or "").strip()
    moq: Optional[int] = None
    if raw_moq:
        try:
            mval = int(float(raw_moq))
            if mval < 1:
                add_error("min_order_qty", "out_of_range", "min_order_qty must be at least 1")
            elif mval > 10_000_000:
                add_error("min_order_qty", "too_large", "min_order_qty exceeds the supported maximum")
            else:
                moq = mval
        except ValueError:
            add_error("min_order_qty", "invalid_number", f"Invalid min_order_qty '{raw_moq}'")

    raw_page = raw.get("source_page")
    if (raw_page is None or str(raw_page).strip() == "") and raw.get("_source_page") is not None:
        raw_page = raw.get("_source_page")
    source_page: Optional[int] = None
    if raw_page is not None and str(raw_page).strip():
        try:
            source_page = int(float(str(raw_page).strip()))
            if source_page < 1:
                add_error("source_page", "out_of_range", "source_page must be a positive integer")
                source_page = None
        except ValueError:
            add_error("source_page", "invalid_number", f"Invalid source_page '{raw_page}'")

    if gst_included and gst_rate_bps is None:
        warnings.append("gst_included is set but gst_rate is missing.")

    raw_locs = raw.get("delivery_locations")
    if isinstance(raw_locs, list):
        locs = [str(x).strip() for x in raw_locs if str(x).strip()]
    else:
        locs = [x.strip() for x in re.split(r"[;|,]", str(raw_locs or "")) if x.strip()]

    confidence = str(raw.get("_extraction_confidence") or "high").strip().lower()
    if confidence not in {"high", "medium", "low"}:
        confidence = "medium"
    requires_manual = confidence == "low" or str(raw.get("_requires_manual_correction") or "").lower() in {"true", "1", "yes"}

    return {
        "product_name": product_name,
        "category_name": category_name,
        "subcategory_name": subcategory_name,
        "material_type": material_type,
        "model_name": model_name,
        "sku_code": sku_code,
        "description": description,
        "specification": specification,
        "specifications_json": specifications_json,
        "brand": brand,
        "vendor_name": vendor_name,
        "unit": unit,
        "unit_price_paise": unit_price_paise,
        "gst_rate_bps": gst_rate_bps,
        "gst_included": gst_included,
        "availability_status": avail,
        "min_order_qty": moq,
        "delivery_locations": json.dumps(locs) if locs else None,
        "material_ref": str(raw.get("material_ref") or "").strip() or None,
        "source_document": source_document,
        "source_page": source_page,
        "source_row_ref": source_row_ref,
        "extraction_confidence": confidence,
        "requires_manual_correction": requires_manual,
        "validation_warnings": warnings,
    }, details


def validate_and_normalize_import_row(raw: Dict[str, Any]) -> Tuple[Dict[str, Any], List[str]]:
    normalized, details = validate_row_detailed(raw)
    return normalized, [d["message"] for d in details]
