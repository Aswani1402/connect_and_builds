import zlib from "node:zlib";

import { MAX_IMPORT_BYTES } from "./catalogue-upload-limits";
export { MAX_IMPORT_BYTES } from "./catalogue-upload-limits";
export const MAX_DECOMPRESSED_XML_BYTES = 20 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 1000;
const MAX_SHEET_ROWS = 2000;
const MAX_SHEET_COLS = 200;
const MAX_CELLS = 200_000;
const MAX_CELL_CHARS = 10_000;
const MAX_ZIP_ENTRIES = 256;
const MAX_ZIP_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_COMPRESSION_RATIO = 100;
const MAX_PDF_STREAMS = 200;
const MAX_SST_ITEMS = 50_000;
const MAX_SST_CHARS = 2_000_000;
const ALLOWED_EXT = new Set(["csv", "xlsx", "xls", "pdf"]);
const ALLOWED_AVAIL = new Set(["in_stock", "made_to_order", "limited", "out_of_stock"]);

export class CatalogImportError extends Error {
  statusCode: number;
  constructor(message: string, statusCode = 400) {
    super(message);
    this.statusCode = statusCode;
  }
}

function normHeader(h: string): string {
  const s = String(h || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
  const map: Record<string, string> = {
    product: "product_name",
    product_name: "product_name",
    item: "product_name",
    item_name: "product_name",
    material_name: "product_name",
    name: "product_name",
    material: "material_ref",
    material_code: "material_ref",
    brand: "brand",
    make: "brand",
    manufacturer: "brand",
    manufacturer_name: "brand",
    specification: "specification",
    spec: "specification",
    specs: "specification",
    specifications: "specifications",
    description: "description",
    product_description: "description",
    category: "category_name",
    category_name: "category_name",
    subcategory: "subcategory_name",
    sub_category: "subcategory_name",
    subcategory_name: "subcategory_name",
    material_type: "material_type",
    product_type: "material_type",
    model: "model_name",
    model_name: "model_name",
    model_number: "model_name",
    model_no: "model_name",
    product_model: "model_name",
    sku: "sku_code",
    sku_code: "sku_code",
    product_code: "sku_code",
    product_sku: "sku_code",
    item_code: "sku_code",
    supplier: "vendor_name",
    supplier_name: "vendor_name",
    vendor: "vendor_name",
    vendor_name: "vendor_name",
    source_document: "source_document",
    source_file: "source_document",
    source_page: "source_page",
    page: "source_page",
    source_row: "source_row_ref",
    source_row_ref: "source_row_ref",
    row_ref: "source_row_ref",
    unit: "unit",
    uom: "unit",
    price: "unit_price",
    unit_price: "unit_price",
    rate: "unit_price",
    unit_price_inr: "unit_price",
    price_inr: "unit_price",
    gst: "gst_rate",
    gst_rate: "gst_rate",
    gst_percent: "gst_rate",
    tax: "gst_rate",
    gst_included: "gst_included",
    availability: "availability_status",
    availability_status: "availability_status",
    stock: "availability_status",
    moq: "min_order_qty",
    min_order_qty: "min_order_qty",
    minimum_order_qty: "min_order_qty",
    delivery_locations: "delivery_locations",
    locations: "delivery_locations",
    delivery_towns: "delivery_locations",
  };
  return map[s] || s;
}

function splitCsvLine(line: string): string[] {
  const out: string[] = [];
  let cur = "";
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === "," && !inQuotes) {
      out.push(cur.trim());
      cur = "";
    } else {
      cur += ch;
    }
  }
  out.push(cur.trim());
  return out;
}

function enforceMatrixLimits(rows: number, cols: number, cells: number) {
  if (rows > MAX_SHEET_ROWS) throw new CatalogImportError("Worksheet exceeds the maximum supported row limit.", 422);
  if (cols > MAX_SHEET_COLS) throw new CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422);
  if (cells > MAX_CELLS) throw new CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422);
}

function rowsToDicts(matrix: string[][]): Record<string, string>[] {
  enforceMatrixLimits(
    matrix.length,
    matrix.reduce((m, r) => Math.max(m, r.length), 0),
    matrix.reduce((n, r) => n + r.length, 0)
  );
  const clean: string[][] = [];
  for (const r of matrix) {
    if (r.length > MAX_SHEET_COLS) throw new CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422);
    const row = r.map((c) => {
      const text = String(c ?? "").trim();
      if (text.length > MAX_CELL_CHARS) {
        throw new CatalogImportError("Worksheet cell value exceeds the maximum supported length.", 422);
      }
      return text;
    });
    if (row.some((c) => c.length > 0)) clean.push(row);
  }
  if (clean.length > MAX_IMPORT_ROWS + 1) {
    throw new CatalogImportError(`Uploaded file exceeds maximum allowed rows (${MAX_IMPORT_ROWS}).`, 422);
  }
  if (clean.length < 2) {
    throw new CatalogImportError("Uploaded file contains no data rows below header.", 422);
  }
  const headers = clean[0].map(normHeader);
  if (!headers.includes("product_name") && !headers.includes("material_ref")) {
    throw new CatalogImportError("Missing required column header (expected 'product_name' / 'item' / 'material_name').", 422);
  }
  const out: Record<string, string>[] = [];
  for (const row of clean.slice(1, MAX_IMPORT_ROWS + 1)) {
    const d: Record<string, string> = {};
    for (let i = 0; i < row.length; i++) {
      if (headers[i]) d[headers[i]] = row[i];
    }
    out.push(d);
  }
  return out;
}

function decodeXmlEntities(s: string): string {
  return s
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function unzipEntries(buf: Buffer): Record<string, Buffer> {
  if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
    throw new CatalogImportError("Invalid XLSX ZIP header.", 400);
  }
  const entries: Record<string, Buffer> = {};
  let totalUncomp = 0;
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw new CatalogImportError("Malformed XLSX ZIP central directory.", 400);
  const cdOffset = buf.readUInt32LE(eocd + 16);
  const cdCount = buf.readUInt16LE(eocd + 10);
  if (cdCount > MAX_ZIP_ENTRIES) {
    throw new CatalogImportError("XLSX archive contains too many entries.", 400);
  }
  let pos = cdOffset;
  let entryCount = 0;
  let actualDecompressed = 0;
  for (let i = 0; i < cdCount && pos + 46 <= buf.length; i++) {
    if (buf.readUInt32LE(pos) !== 0x02014b50) break;
    entryCount += 1;
    const flags = buf.readUInt16LE(pos + 8);
    if (flags & 0x1) throw new CatalogImportError("Encrypted XLSX archives are not supported.", 400);
    const compMethod = buf.readUInt16LE(pos + 10);
    const compSize = buf.readUInt32LE(pos + 20);
    const uncompSize = buf.readUInt32LE(pos + 24);
    const fnameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localOff = buf.readUInt32LE(pos + 42);
    const fname = buf.toString("utf8", pos + 46, pos + 46 + fnameLen);
    pos += 46 + fnameLen + extraLen + commentLen;
    if (uncompSize > MAX_ZIP_ENTRY_BYTES) {
      throw new CatalogImportError("XLSX archive entry exceeds safe size limit.", 400);
    }
    totalUncomp += uncompSize;
    if (totalUncomp > MAX_DECOMPRESSED_XML_BYTES) {
      throw new CatalogImportError("XLSX archive exceeds safe decompressed size limit.", 400);
    }
    if (totalUncomp > Math.max(1024, buf.length * MAX_ZIP_COMPRESSION_RATIO)) {
      throw new CatalogImportError("XLSX archive exceeds safe compression ratio limit.", 400);
    }
    if (localOff + 30 <= buf.length && buf.readUInt32LE(localOff) === 0x04034b50) {
      const lFnameLen = buf.readUInt16LE(localOff + 26);
      const lExtraLen = buf.readUInt16LE(localOff + 28);
      const dataStart = localOff + 30 + lFnameLen + lExtraLen;
      if (dataStart + compSize > buf.length) {
        throw new CatalogImportError("Malformed XLSX ZIP entry bounds.", 400);
      }
      const slice = buf.subarray(dataStart, dataStart + compSize);
      if (compMethod === 0) {
        if (slice.length > MAX_ZIP_ENTRY_BYTES) {
          throw new CatalogImportError("XLSX archive entry exceeds safe size limit.", 400);
        }
        entries[fname] = slice;
        actualDecompressed += slice.length;
      } else if (compMethod === 8) {
        try {
          const inflated = zlib.inflateRawSync(slice, {
            maxOutputLength: Math.min(MAX_DECOMPRESSED_XML_BYTES, MAX_ZIP_ENTRY_BYTES),
          });
          if (inflated.length > MAX_ZIP_ENTRY_BYTES) {
            throw new CatalogImportError("XLSX archive entry exceeds safe size limit.", 400);
          }
          entries[fname] = inflated;
          actualDecompressed += inflated.length;
        } catch (err: any) {
          if (err instanceof CatalogImportError) throw err;
          throw new CatalogImportError("XLSX archive exceeds safe decompressed size limit.", 400);
        }
      } else {
        throw new CatalogImportError("Unsupported XLSX archive compression method.", 400);
      }
      if (actualDecompressed > MAX_DECOMPRESSED_XML_BYTES) {
        throw new CatalogImportError("XLSX archive exceeds safe decompressed size limit.", 400);
      }
      if (actualDecompressed > Math.max(1024, buf.length * MAX_ZIP_COMPRESSION_RATIO)) {
        throw new CatalogImportError("XLSX archive exceeds safe compression ratio limit.", 400);
      }
    }
  }
  if (entryCount > MAX_ZIP_ENTRIES) {
    throw new CatalogImportError("XLSX archive contains too many entries.", 400);
  }
  return entries;
}

function colRefToIndex(ref: string): number {
  let col = 0;
  for (const ch of ref) {
    if (/[A-Za-z]/.test(ch)) col = col * 26 + (ch.toUpperCase().charCodeAt(0) - 64);
    else break;
  }
  return Math.max(0, col - 1);
}

function parseXlsx(buf: Buffer): Record<string, string>[] {
  const entries = unzipEntries(buf);
  for (const name of Object.keys(entries)) {
    if (/vbaproject|macrosheet|externallink/i.test(name)) {
      throw new CatalogImportError("XLSX file contains macros or external links and is not permitted.", 400);
    }
  }
  for (const name of Object.keys(entries)) {
    if (/\.xml$/i.test(name)) {
      const head = entries[name].subarray(0, 4096).toString("utf8").toLowerCase();
      if (head.includes("<!doctype") || head.includes("<!entity")) {
        throw new CatalogImportError("XML documents with DTD or entity declarations are not permitted.", 400);
      }
    }
  }
  const sheetKey = entries["xl/worksheets/sheet1.xml"]
    ? "xl/worksheets/sheet1.xml"
    : Object.keys(entries).find((k) => /^xl\/worksheets\/sheet\d+\.xml$/.test(k));
  if (!sheetKey) throw new CatalogImportError("XLSX file contains no readable worksheet.", 422);

  const shared: string[] = [];
  const sstXml = entries["xl/sharedStrings.xml"] ? entries["xl/sharedStrings.xml"].toString("utf8") : "";
  if (/<!doctype|<!entity/i.test(sstXml.slice(0, 4096))) {
    throw new CatalogImportError("XML documents with DTD or entity declarations are not permitted.", 400);
  }
  if (sstXml) {
    const siMatches = sstXml.match(/<si[\s>][\s\S]*?<\/si>/g) || [];
    if (siMatches.length > MAX_SST_ITEMS) {
      throw new CatalogImportError("XLSX shared strings table exceeds safe limit.", 400);
    }
    let sstChars = 0;
    for (const si of siMatches) {
      const tMatches = [...si.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1]));
      const joined = tMatches.join("");
      sstChars += joined.length;
      if (sstChars > MAX_SST_CHARS) {
        throw new CatalogImportError("XLSX shared strings table exceeds safe limit.", 400);
      }
      shared.push(joined);
    }
  }

  const wsXml = entries[sheetKey].toString("utf8");
  if (/<!doctype|<!entity/i.test(wsXml.slice(0, 4096))) {
    throw new CatalogImportError("XML documents with DTD or entity declarations are not permitted.", 400);
  }
  const matrix: string[][] = [];
  let cellCount = 0;
  for (const rowMatch of wsXml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)) {
    if (matrix.length >= MAX_SHEET_ROWS) {
      throw new CatalogImportError("Worksheet exceeds the maximum supported row limit.", 422);
    }
    const rowVals: Record<number, string> = {};
    let maxCol = -1;
    let seq = 0;
    for (const cMatch of rowMatch[1].matchAll(/<c([^>]*)>([\s\S]*?)<\/c>/g)) {
      cellCount += 1;
      if (cellCount > MAX_CELLS) {
        throw new CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422);
      }
      const attrs = cMatch[1];
      const inner = cMatch[2];
      const rAttr = attrs.match(/\br="([^"]+)"/)?.[1] || "";
      const tAttr = attrs.match(/\bt="([^"]+)"/)?.[1] || "";
      const colIdx = rAttr ? colRefToIndex(rAttr) : seq;
      if (colIdx < 0 || colIdx >= MAX_SHEET_COLS) {
        throw new CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422);
      }
      seq = colIdx + 1;
      maxCol = Math.max(maxCol, colIdx);
      let val = "";
      if (tAttr === "inlineStr") {
        val = [...inner.matchAll(/<t[^>]*>([\s\S]*?)<\/t>/g)].map((m) => decodeXmlEntities(m[1])).join("");
      } else {
        const vText = decodeXmlEntities(inner.match(/<v[^>]*>([\s\S]*?)<\/v>/)?.[1] || "");
        if (tAttr === "s" && /^\d+$/.test(vText)) {
          val = shared[parseInt(vText, 10)] ?? "";
        } else {
          val = vText;
        }
      }
      rowVals[colIdx] = val;
    }
    if (maxCol >= 0) {
      matrix.push(Array.from({ length: maxCol + 1 }, (_, i) => rowVals[i] || ""));
    }
  }
  return rowsToDicts(matrix);
}

function parsePdf(buf: Buffer): Record<string, string>[] {
  if (!buf.subarray(0, 5).equals(Buffer.from("%PDF-"))) {
    throw new CatalogImportError("Invalid PDF file signature.", 400);
  }
  const rawAscii = buf.toString("latin1");
  if (rawAscii.includes("/Encrypt")) {
    throw new CatalogImportError("Encrypted PDFs cannot be imported.", 422);
  }
  const chunks: string[] = [];
  const streamMatches = [...rawAscii.matchAll(/stream\r?\n([\s\S]*?)\r?\nendstream/g)];
  if (streamMatches.length > MAX_PDF_STREAMS) {
    throw new CatalogImportError("PDF contains too many content streams.", 422);
  }
  let totalDecoded = 0;
  for (const m of streamMatches) {
    const streamBuf = Buffer.from(m[1], "latin1");
    let decoded: Buffer = streamBuf;
    if (streamBuf.length > 2 && streamBuf[0] === 0x78) {
      const remaining = MAX_DECOMPRESSED_XML_BYTES - totalDecoded;
      if (remaining <= 0) throw new CatalogImportError("PDF content exceeds safe decompressed size limit.", 400);
      try {
        const inflated = zlib.inflateSync(streamBuf, { maxOutputLength: remaining });
        decoded = inflated;
      } catch (err: any) {
        if (err?.code === "ERR_BUFFER_TOO_LARGE" || String(err?.message || "").toLowerCase().includes("larger than")) {
          throw new CatalogImportError("PDF content exceeds safe decompressed size limit.", 400);
        }
        decoded = streamBuf;
      }
    }
    totalDecoded += decoded.length;
    if (totalDecoded > MAX_DECOMPRESSED_XML_BYTES) {
      throw new CatalogImportError("PDF content exceeds safe decompressed size limit.", 400);
    }
    chunks.push(decoded.toString("latin1"));
  }
  if (chunks.length === 0) chunks.push(rawAscii);
  const lines: string[] = [];
  for (const ch of chunks) {
    for (const m of ch.matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)\s*Tj|\[([\s\S]*?)\]\s*TJ/g)) {
      let txt = "";
      if (m[1] !== undefined) txt = m[1];
      else if (m[2] !== undefined) {
        txt = [...m[2].matchAll(/\(([^()\\]*(?:\\.[^()\\]*)*)\)/g)].map((p) => p[1]).join("");
      }
      txt = txt.replace(/\\\(/g, "(").replace(/\\\)/g, ")").replace(/\\\\/g, "\\").trim();
      if (txt) lines.push(txt);
    }
  }
  if (lines.length === 0) {
    throw new CatalogImportError("PDF contains no extractable text (scanned or image-only PDFs require CSV/XLSX upload).", 422);
  }
  const matrix: string[][] = [];
  for (const line of lines) {
    if (line.includes("|")) matrix.push(line.split("|").map((x) => x.trim()));
    else if (line.includes("\t")) matrix.push(line.split("\t").map((x) => x.trim()));
    else if (line.includes(",")) matrix.push(splitCsvLine(line));
    else {
      const cols = line.trim().split(/\s{2,}/);
      if (cols.length >= 2) matrix.push(cols);
    }
  }
  if (matrix.length === 0) throw new CatalogImportError("PDF text could not be parsed into tabular product rows.", 422);
  return rowsToDicts(matrix);
}

function parseXls(buf: Buffer): Record<string, string>[] {
  const txt = buf.toString("utf8").trimStart();
  if (txt.startsWith("<?xml") || txt.startsWith("<Workbook")) {
    const head = txt.slice(0, 4096).toLowerCase();
    if (head.includes("<!doctype") || head.includes("<!entity")) {

      throw new CatalogImportError("XML documents with DTD or entity declarations are not permitted.", 400);
    }
    const matrix: string[][] = [];
    let cellCount = 0;
    for (const rMatch of txt.matchAll(/<Row[^>]*>([\s\S]*?)<\/Row>/g)) {
      if (matrix.length >= MAX_SHEET_ROWS) {
        throw new CatalogImportError("Worksheet exceeds the maximum supported row limit.", 422);
      }
      const cells = [...rMatch[1].matchAll(/<Data[^>]*>([\s\S]*?)<\/Data>/g)].map((c) => decodeXmlEntities(c[1].trim()));
      if (cells.length > MAX_SHEET_COLS) {
        throw new CatalogImportError("Worksheet exceeds the maximum supported column limit.", 422);
      }
      cellCount += cells.length;
      if (cellCount > MAX_CELLS) {
        throw new CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422);
      }
      if (cells.some(Boolean)) matrix.push(cells);
    }
    return rowsToDicts(matrix);
  }
  if (buf.length < 512 || !buf.subarray(0, 8).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]))) {
    throw new CatalogImportError("Invalid XLS OLE2 header.", 400);
  }
  const sectorShift = buf.readUInt16LE(30);
  const sectorSize = 1 << sectorShift;
  if (sectorSize !== 512 && sectorSize !== 4096) {
    throw new CatalogImportError("Unsupported OLE2 sector size.", 400);
  }
  const sectorCount = Math.floor((buf.length - 512) / sectorSize);
  if (sectorCount <= 0) throw new CatalogImportError("Malformed OLE2 container.", 400);
  const firstDirSec = buf.readUInt32LE(48);
  const fat: number[] = [];
  const readSec = (s: number) => {
    if (!Number.isInteger(s) || s < 0 || s >= sectorCount) {
      throw new CatalogImportError("Malformed OLE2 sector reference.", 400);
    }
    return buf.subarray(512 + s * sectorSize, 512 + (s + 1) * sectorSize);
  };
  for (let i = 0; i < 109; i++) {
    const fsec = buf.readInt32LE(76 + i * 4);
    if (fsec < 0) continue;
    const sb = readSec(fsec);
    for (let j = 0; j + 4 <= sb.length; j += 4) {
      if (fat.length >= 1_000_000) throw new CatalogImportError("OLE2 allocation table exceeds safe limit.", 400);
      fat.push(sb.readInt32LE(j));
    }
  }
  const readChain = (start: number, maxLen?: number) => {
    const parts: Buffer[] = [];
    let cur = start;
    const seen = new Set<number>();
    let total = 0;
    const limit = maxLen !== undefined ? Math.min(maxLen, MAX_DECOMPRESSED_XML_BYTES) : MAX_DECOMPRESSED_XML_BYTES;
    while (cur >= 0 && !seen.has(cur) && total < limit) {
      if (cur >= sectorCount) throw new CatalogImportError("Malformed OLE2 sector chain.", 400);
      seen.add(cur);
      const sec = readSec(cur);
      parts.push(sec);
      total += sec.length;
      cur = cur < fat.length ? fat[cur] : -2;
    }
    const merged = Buffer.concat(parts);
    return maxLen !== undefined ? merged.subarray(0, maxLen) : merged;
  };
  const dirBuf = readChain(firstDirSec);
  let wb: Buffer | null = null;
  for (let off = 0; off + 128 <= dirBuf.length; off += 128) {
    const entry = dirBuf.subarray(off, off + 128);
    const nlen = entry.readUInt16LE(64);
    if (nlen < 2 || nlen > 64) continue;
    const name = entry.subarray(0, nlen - 2).toString("utf16le");
    if (name.toLowerCase() === "workbook" || name.toLowerCase() === "book") {
      wb = readChain(entry.readInt32LE(116), entry.readUInt32LE(120));
      break;
    }
  }
  if (!wb) throw new CatalogImportError("XLS file does not contain a readable Workbook stream.", 422);
  const sst: string[] = [];
  let sstChars = 0;
  const cells = new Map<string, string>();
  let maxR = 0;
  let maxC = 0;
  let p = 0;
  const putCell = (r: number, c: number, value: string) => {
    if (r < 0 || r >= MAX_SHEET_ROWS || c < 0 || c >= MAX_SHEET_COLS) {
      throw new CatalogImportError("Worksheet exceeds the maximum supported dimensions.", 422);
    }
    if (value.length > MAX_CELL_CHARS) {
      throw new CatalogImportError("Worksheet cell value exceeds the maximum supported length.", 422);
    }
    const key = `${r},${c}`;
    if (!cells.has(key) && cells.size >= MAX_CELLS) {
      throw new CatalogImportError("Worksheet exceeds the maximum supported cell count.", 422);
    }
    cells.set(key, value);
    maxR = Math.max(maxR, r);
    maxC = Math.max(maxC, c);
  };
  while (p + 4 <= wb.length) {
    const recId = wb.readUInt16LE(p);
    const recLen = wb.readUInt16LE(p + 2);
    const payload = wb.subarray(p + 4, p + 4 + recLen);
    p += 4 + recLen;
    if (recId === 0x00fc && payload.length >= 8) {
      const uniq = payload.readUInt32LE(4);
      let sp = 8;
      for (let i = 0; i < Math.min(uniq, MAX_SST_ITEMS) && sp + 3 <= payload.length; i++) {
        const clen = payload.readUInt16LE(sp);
        const flags = payload[sp + 2];
        sp += 3;
        const utf16 = Boolean(flags & 1);
        const rich = Boolean(flags & 8);
        const ext = Boolean(flags & 4);
        const cruns = rich && sp + 2 <= payload.length ? payload.readUInt16LE(sp) : 0;
        if (rich) sp += 2;
        const cext = ext && sp + 4 <= payload.length ? payload.readUInt32LE(sp) : 0;
        if (ext) sp += 4;
        const blen = Math.min(clen * (utf16 ? 2 : 1), Math.max(0, payload.length - sp));
        const text = payload.subarray(sp, sp + blen).toString(utf16 ? "utf16le" : "latin1");
        sstChars += text.length;
        if (sstChars > MAX_SST_CHARS) {
          throw new CatalogImportError("XLS shared strings table exceeds safe limit.", 400);
        }
        sst.push(text);
        sp += blen + cruns * 4 + cext;
      }
    } else if (recId === 0x00fd && payload.length >= 10) {
      const r = payload.readUInt16LE(0);
      const c = payload.readUInt16LE(2);
      const idx = payload.readUInt32LE(6);
      if (idx < sst.length) putCell(r, c, sst[idx]);
    } else if (recId === 0x0203 && payload.length >= 14) {
      const r = payload.readUInt16LE(0);
      const c = payload.readUInt16LE(2);
      const num = payload.readDoubleLE(6);
      putCell(r, c, String(Number.isInteger(num) ? num : Number(num.toFixed(4))));
    }
  }
  if (cells.size === 0) throw new CatalogImportError("XLS workbook yielded no extractable cells.", 422);
  const matrix: string[][] = Array.from({ length: maxR + 1 }, (_, r) =>
    Array.from({ length: maxC + 1 }, (_, c) => cells.get(`${r},${c}`) || "")
  );
  return rowsToDicts(matrix);
}

const EXT_MIME_ALLOW: Record<string, string[]> = {
  csv: ["text/csv", "text/plain", "application/csv", "application/vnd.ms-excel", "application/octet-stream"],
  xlsx: ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream", "application/zip"],
  xls: ["application/vnd.ms-excel", "application/octet-stream", "text/xml", "application/xml"],
  pdf: ["application/pdf", "application/octet-stream"],
};

export function validateUploadMime(filename: string, contentType?: string | null): void {
  const ext = filename.includes(".") ? filename.split(".").pop()!.trim().toLowerCase() : "";
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (!ext || !ALLOWED_EXT.has(ext)) {
    throw new CatalogImportError(`Unsupported file type '.${ext || "unknown"}'. Allowed: CSV, XLSX, XLS, PDF.`, 400);
  }
  if (ct && !EXT_MIME_ALLOW[ext].includes(ct)) {
    throw new CatalogImportError(`File MIME type '${ct}' does not match the .${ext} file extension.`, 400);
  }
}

export function parseUploadedCatalogFile(
  filename: string,
  buf: Buffer,
  contentType?: string | null
): { ext: string; rows: Record<string, string>[] } {
  if (!filename || !filename.includes(".")) {
    throw new CatalogImportError("Filename must include a valid extension (.csv, .xlsx, .xls, .pdf).", 400);
  }
  const ext = filename.split(".").pop()!.trim().toLowerCase();
  if (!ALLOWED_EXT.has(ext)) {
    throw new CatalogImportError(`Unsupported file type '.${ext}'. Allowed: CSV, XLSX, XLS, PDF.`, 400);
  }
  const ct = String(contentType || "").split(";")[0].trim().toLowerCase();
  if (ct && !EXT_MIME_ALLOW[ext].includes(ct)) {
    throw new CatalogImportError(`File MIME type '${ct}' does not match the .${ext} file extension.`, 400);
  }
  if (!buf || buf.length === 0) {
    throw new CatalogImportError("Uploaded file is empty.", 400);
  }
  if (buf.length > MAX_IMPORT_BYTES) {
    throw new CatalogImportError(`File exceeds maximum allowed size of ${MAX_IMPORT_BYTES / (1024 * 1024)} MB.`, 413);
  }
  let rows: Record<string, string>[] = [];
  let sourcePage = "";
  if (ext === "csv") {
    if (buf.includes(0)) throw new CatalogImportError("Malformed CSV file: contains binary NUL bytes.", 400);
    const text = buf.toString("utf8").replace(/^\uFEFF/, "");
    const ctrl = [...text].find((ch) => ch.charCodeAt(0) < 32 && ch !== "\t" && ch !== "\n" && ch !== "\r");
    if (ctrl !== undefined) throw new CatalogImportError("CSV contains unsupported control characters.", 400);
    rows = rowsToDicts(text.split(/\r?\n/).map(splitCsvLine));
  } else if (ext === "xlsx") {
    if (buf.length < 4 || buf.readUInt32LE(0) !== 0x04034b50) {
      throw new CatalogImportError("Invalid XLSX ZIP header.", 400);
    }
    rows = parseXlsx(buf);
  } else if (ext === "xls") {
    const xml = buf.toString("utf8").trimStart();
    if (!xml.startsWith("<?xml") && !xml.startsWith("<Workbook")) {
      const ole = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);
      if (buf.length < 8 || !buf.subarray(0, 8).equals(ole)) {
        throw new CatalogImportError("Invalid XLS file signature.", 400);
      }
    }
    rows = parseXls(buf);
  } else {
    rows = parsePdf(buf);
    sourcePage = "1";
  }
  if (rows.length > MAX_IMPORT_ROWS) {
    throw new CatalogImportError(`Uploaded file exceeds maximum supported record limit of ${MAX_IMPORT_ROWS} rows.`, 422);
  }
  rows = rows.map((r, i) => {
    const out: Record<string, string> = { ...r };
    if (!out._source_document) out._source_document = filename;
    if (!out._source_row_ref) out._source_row_ref = String(i + 2);
    if (sourcePage && !out._source_page) out._source_page = sourcePage;
    if (!out._extraction_confidence) out._extraction_confidence = "high";
    return out;
  });
  return { ext, rows };

}

const MAX_LEN: Record<string, number> = {
  product_name: 255,
  category_name: 255,
  subcategory_name: 255,
  material_type: 255,
  model_name: 255,
  sku_code: 120,
  brand: 150,
  vendor_name: 255,
  unit: 50,
  specification: 10000,
  description: 10000,
  source_document: 500,
  source_row_ref: 100,
};

export function validateAndNormalizeImportRow(raw: Record<string, any>) {
  const errors: string[] = [];
  const warnings: string[] = [];
  const clean = (key: string): string | null => {
    const value = raw[key];
    if (value === null || value === undefined) return null;
    let text = String(value).trim();
    if (!text) return null;
    const hasCtrl = [...text].some((ch) => ch.charCodeAt(0) < 32 && ch !== "\t" && ch !== "\n" && ch !== "\r");
    if (hasCtrl) {
      errors.push(`${key} contains unsupported control characters`);
      text = text.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, "").trim();
    }
    const max = MAX_LEN[key];
    if (max && text.length > max) {
      errors.push(`${key} exceeds ${max} characters`);
      // Keep the complete original in raw_json; the preview's constrained
      // columns must still fit the schema so the vendor can correct the row.
      text = text.slice(0, max);
    }
    return text || null;
  };

  const productName = clean("product_name") || "";
  if (!productName) errors.push("Missing product_name");
  const brand = clean("brand");
  const categoryName = clean("category_name");
  const subcategoryName = clean("subcategory_name");
  const materialType = clean("material_type");
  const modelName = clean("model_name");
  const skuCode = clean("sku_code");
  const description = clean("description");
  let specification = clean("specification");
  const vendorName = clean("vendor_name");
  const unit = clean("unit") || "Unit";
  const sourceDocument = clean("source_document") || clean("_source_document");
  const sourceRowRef = clean("source_row_ref") || clean("_source_row_ref");
  const rawPage = raw.source_page ?? raw._source_page;
  let sourcePage: number | null = null;
  if (rawPage !== undefined && rawPage !== null && String(rawPage).trim() !== "") {
    const p = Number(String(rawPage).replace(/[^0-9]/g, ""));
    if (Number.isFinite(p) && p >= 1 && p <= 2_147_483_647) sourcePage = Math.floor(p);
    else errors.push("source_page is outside the supported range");
  }
  let specificationsJson: string | null = null;
  const specsRaw = raw.specifications;
  if (specsRaw !== undefined && specsRaw !== null) {
    if (typeof specsRaw === "object") {
      specificationsJson = JSON.stringify(specsRaw);
    } else if (String(specsRaw).trim()) {
      try {
        const parsed = JSON.parse(String(specsRaw));
        if (parsed && typeof parsed === "object") specificationsJson = JSON.stringify(parsed);
        else {
          warnings.push("specifications column is not a JSON object/list; kept as text specification.");
          if (!specification) specification = String(specsRaw).trim().slice(0, 10000);
        }
      } catch {
        warnings.push("specifications column is not JSON; kept as text specification.");
        if (!specification) specification = String(specsRaw).trim().slice(0, 10000);
      }
    }
  }
  if (skuCode && !/^[A-Za-z0-9][A-Za-z0-9._/\- ]{0,119}$/.test(skuCode)) {
    errors.push("sku_code contains unsupported characters");
  }
  if (modelName && !brand) warnings.push("model_name supplied without brand; brand left missing for manual review.");

  const rawPrice = String(raw.unit_price ?? raw.unit_price_inr ?? "").trim().replace(/,/g, "");
  let unitPricePaise: number | null = null;
  if (rawPrice) {
    const cleaned = rawPrice.replace(/[₹INRinr\s]/g, "");
    const pval = Number(cleaned);
    if (!Number.isFinite(pval)) errors.push(`Invalid numeric price '${rawPrice}'`);
    else if (pval < 0) errors.push("unit_price cannot be negative");
    else if (pval > 1_000_000_000) errors.push("unit_price exceeds the supported maximum");
    else unitPricePaise = Math.round(pval * 100);
  }

  const rawGst = String(raw.gst_rate ?? raw.gst_rate_bps ?? "").trim().replace(/%/g, "");
  let gstRateBps: number | null = null;
  if (rawGst) {
    const gval = Number(rawGst);
    if (!Number.isFinite(gval)) errors.push(`Invalid GST value '${rawGst}'`);
    else {
      const bps = gval >= 100 ? Math.round(gval) : Math.round(gval * 100);
      if (bps < 0 || bps > 2800) errors.push("GST rate must be between 0% and 28%");
      else gstRateBps = bps;
    }
  }

  const gstIncluded = ["true", "1", "yes", "y", "included"].includes(String(raw.gst_included || "").trim().toLowerCase());
  const rawAvail = String(raw.availability_status || "in_stock").trim().toLowerCase().replace(/\s+/g, "_");
  const availMap: Record<string, string> = { available: "in_stock", instock: "in_stock", yes: "in_stock", out: "out_of_stock" };
  let avail = availMap[rawAvail] || rawAvail;
  if (!ALLOWED_AVAIL.has(avail)) {
    errors.push(`Invalid availability '${rawAvail}'`);
    avail = "in_stock";
  }

  const rawMoq = String(raw.min_order_qty ?? "").trim();
  let moq: number | null = null;
  if (rawMoq) {
    const mval = Math.floor(Number(rawMoq));
    if (!Number.isFinite(mval) || mval < 1) errors.push("min_order_qty must be at least 1");
    else if (mval > 2_147_483_647) errors.push("min_order_qty exceeds the supported maximum");
    else moq = mval;
  }

  const locs = Array.isArray(raw.delivery_locations)
    ? raw.delivery_locations.map((x: any) => String(x || "").trim()).filter(Boolean)
    : String(raw.delivery_locations || "").split(/[;|,]/).map((x) => x.trim()).filter(Boolean);

  let confidence = String(raw._extraction_confidence || raw.extraction_confidence || "high").trim().toLowerCase();
  if (!["high", "medium", "low"].includes(confidence)) confidence = "medium";
  const requiresManual = confidence === "low" || ["true", "1", "yes"].includes(String(raw._requires_manual_correction || "").toLowerCase());

  return {
    normalized: {
      product_name: productName,
      category_name: categoryName,
      subcategory_name: subcategoryName,
      material_type: materialType,
      model_name: modelName,
      sku_code: skuCode,
      description,
      specification,
      specifications_json: specificationsJson,
      brand,
      vendor_name: vendorName,
      unit,
      unit_price_paise: unitPricePaise,
      gst_rate_bps: gstRateBps,
      gst_included: gstIncluded,
      availability_status: avail,
      min_order_qty: moq,
      delivery_locations: locs.length > 0 ? JSON.stringify(locs) : null,
      material_ref: String(raw.material_ref || "").trim() || null,
      source_document: sourceDocument,
      source_page: sourcePage,
      source_row_ref: sourceRowRef,
      extraction_confidence: confidence,
      requires_manual_correction: requiresManual,
      validation_warnings: warnings,
    },
    errors,
    warnings,
  };
}
