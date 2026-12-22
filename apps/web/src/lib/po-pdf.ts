/**
 * Pure TypeScript PDF 1.4 Purchase Order generator (no native binaries or external font files).
 * Renders an official printable A4 GST Purchase Order document for Connect and Builds.
 */

export interface PurchaseOrderPdfItem {
  material_name: string;
  quantity: number;
  unit: string;
  unit_price_paise: number;
  tax_rate_bps: number;
  tax_paise: number;
  total_paise: number;
}

export interface PurchaseOrderPdfData {
  po_number: string;
  status: string;
  issued_date: string;
  delivery_date?: string | null;
  delivery_address: string;
  payment_terms?: string | null;
  notes?: string | null;
  buyer_org_name: string;
  project_name: string;
  project_code?: string | null;
  rfq_number?: string | null;
  quote_number?: string | null;
  vendor_name: string;
  vendor_contact?: string | null;
  vendor_phone?: string | null;
  vendor_town?: string | null;
  vendor_address?: string | null;
  subtotal_paise: number;
  tax_paise: number;
  delivery_paise: number;
  total_paise: number;
  items: PurchaseOrderPdfItem[];
}

function pdfEscape(input: string): string {
  return String(input || "")
    .replace(/[^\x20-\x7E]/g, " ")
    .replace(/\\/g, "\\\\")
    .replace(/\(/g, "\\(")
    .replace(/\)/g, "\\)");
}

function fmtInr(paise: number): string {
  const rupees = (Number(paise) || 0) / 100;
  return `Rs. ${rupees.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

function wrapText(text: string, maxChars: number): string[] {
  const words = String(text || "").trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [""];
  const lines: string[] = [];
  let current = "";
  for (const w of words) {
    if ((current + " " + w).trim().length <= maxChars) {
      current = (current + " " + w).trim();
    } else {
      if (current) lines.push(current);
      current = w.length > maxChars ? w.slice(0, maxChars) : w;
    }
  }
  if (current) lines.push(current);
  return lines;
}

export function buildPurchaseOrderPdf(data: PurchaseOrderPdfData): Buffer {
  // Page size: A4 (595.28 x 841.89 pt)
  const ops: string[] = [];

  const text = (x: number, y: number, str: string, size = 10, font: "F1" | "F2" | "F3" = "F1") => {
    ops.push(`BT /${font} ${size} Tf 1 0 0 1 ${x.toFixed(2)} ${y.toFixed(2)} Tm (${pdfEscape(str)}) Tj ET`);
  };

  const line = (x1: number, y1: number, x2: number, y2: number, width = 0.8) => {
    ops.push(`${width.toFixed(2)} w ${x1.toFixed(2)} ${y1.toFixed(2)} m ${x2.toFixed(2)} ${y2.toFixed(2)} l S`);
  };

  const rect = (x: number, y: number, w: number, h: number, fillRgb?: [number, number, number], stroke = true) => {
    if (fillRgb) {
      ops.push(`${fillRgb[0]} ${fillRgb[1]} ${fillRgb[2]} rg`);
    }
    ops.push(`${x.toFixed(2)} ${y.toFixed(2)} ${w.toFixed(2)} ${h.toFixed(2)} re ${fillRgb && stroke ? "B" : fillRgb ? "f" : "S"}`);
    if (fillRgb) {
      ops.push(`0 0 0 rg`);
    }
  };

  let y = 795;

  // Header Banner
  rect(40, y - 42, 515, 52, [0.49, 0.19, 0.10], true);
  ops.push("1 1 1 rg");
  text(54, y - 12, "CONNECT AND BUILDS", 16, "F2");
  text(54, y - 28, "CONSTRUCTION PROCUREMENT PLATFORM  |  INDIA", 8, "F1");
  text(385, y - 14, "PURCHASE ORDER", 15, "F2");
  text(385, y - 29, data.po_number, 10, "F3");
  ops.push("0 0 0 rg");

  y -= 62;

  // Metadata strip
  rect(40, y - 34, 515, 36, [0.97, 0.98, 0.99], true);
  text(50, y - 14, `PO NO: ${data.po_number}`, 9, "F2");
  text(200, y - 14, `STATUS: ${String(data.status || "issued").toUpperCase()}`, 9, "F2");
  text(370, y - 14, `ISSUED DATE: ${data.issued_date}`, 9, "F2");
  text(50, y - 28, `RFQ REF: ${data.rfq_number || "-"}`, 8, "F1");
  text(200, y - 28, `QUOTE REF: ${data.quote_number || "-"}`, 8, "F1");
  text(370, y - 28, `DELIVERY TARGET: ${data.delivery_date || "As scheduled"}`, 8, "F1");

  y -= 50;

  // Two-column Buyer / Supplier Boxes
  const boxH = 92;
  rect(40, y - boxH, 250, boxH, undefined, true);
  rect(305, y - boxH, 250, boxH, undefined, true);

  text(50, y - 15, "BUYER / ISSUING ORGANIZATION", 8, "F2");
  line(50, y - 20, 280, y - 20, 0.5);
  text(50, y - 34, data.buyer_org_name.slice(0, 40), 10, "F2");
  text(50, y - 48, `Project: ${data.project_name.slice(0, 34)}${data.project_code ? ` (${data.project_code})` : ""}`, 8, "F1");
  const addrLines = wrapText(`Site: ${data.delivery_address}`, 42).slice(0, 2);
  addrLines.forEach((ln, idx) => text(50, y - 62 - idx * 11, ln, 8, "F1"));

  text(315, y - 15, "SUPPLIER / VENDOR", 8, "F2");
  line(315, y - 20, 545, y - 20, 0.5);
  text(315, y - 34, data.vendor_name.slice(0, 40), 10, "F2");
  text(315, y - 48, `Contact: ${(data.vendor_contact || data.vendor_name).slice(0, 35)}`, 8, "F1");
  text(315, y - 60, `Phone: ${data.vendor_phone || "-"}`, 8, "F1");
  text(315, y - 72, `Town: ${data.vendor_town || "-"}`, 8, "F1");
  if (data.vendor_address) {
    text(315, y - 84, data.vendor_address.slice(0, 42), 7.5, "F1");
  }

  y -= boxH + 20;

  // Table Header
  rect(40, y - 20, 515, 22, [0.91, 0.93, 0.96], true);
  text(46, y - 13, "#", 8, "F2");
  text(68, y - 13, "MATERIAL / SPECIFICATION", 8, "F2");
  text(280, y - 13, "QTY & UNIT", 8, "F2");
  text(355, y - 13, "UNIT RATE", 8, "F2");
  text(425, y - 13, "GST %", 8, "F2");
  text(475, y - 13, "LINE TOTAL", 8, "F2");

  y -= 20;

  const maxRows = Math.min(data.items.length, 16);
  for (let i = 0; i < maxRows; i++) {
    const it = data.items[i];
    const rowH = 22;
    if (i % 2 === 1) {
      rect(40, y - rowH, 515, rowH, [0.99, 0.99, 0.99], true);
    } else {
      rect(40, y - rowH, 515, rowH, undefined, true);
    }
    text(46, y - 14, String(i + 1), 8.5, "F3");
    text(68, y - 14, String(it.material_name || "").slice(0, 38), 8.5, "F1");
    text(280, y - 14, `${it.quantity} ${it.unit}`.slice(0, 14), 8.5, "F1");
    text(355, y - 14, fmtInr(it.unit_price_paise), 8.5, "F3");
    text(425, y - 14, `${(Number(it.tax_rate_bps) || 0) / 100}%`, 8.5, "F3");
    text(475, y - 14, fmtInr(it.total_paise), 8.5, "F2");
    y -= rowH;
  }

  if (data.items.length > maxRows) {
    rect(40, y - 18, 515, 18, undefined, true);
    text(50, y - 12, `...and ${data.items.length - maxRows} additional line items attached in portal record.`, 8, "F1");
    y -= 18;
  }

  y -= 16;

  // Totals Summary Box
  rect(325, y - 78, 230, 78, [0.98, 0.98, 0.99], true);
  text(335, y - 16, "Material Subtotal:", 9, "F1");
  text(455, y - 16, fmtInr(data.subtotal_paise), 9, "F3");
  text(335, y - 32, "Total GST:", 9, "F1");
  text(455, y - 32, fmtInr(data.tax_paise), 9, "F3");
  text(335, y - 48, "Site Delivery / Freight:", 9, "F1");
  text(455, y - 48, fmtInr(data.delivery_paise), 9, "F3");
  line(335, y - 56, 545, y - 56, 0.8);
  text(335, y - 70, "GRAND TOTAL (INR):", 10, "F2");
  text(455, y - 70, fmtInr(data.total_paise), 10, "F2");

  // Commercial Terms on left side
  text(40, y - 16, "COMMERCIAL TERMS & NOTES", 9, "F2");
  text(40, y - 32, `Payment Terms: ${data.payment_terms || "Immediate on delivery"}`, 8.5, "F1");
  const noteLines = wrapText(`Notes: ${data.notes || "Supply as per approved technical specifications and batch test certificate."}`, 48).slice(0, 3);
  noteLines.forEach((ln, idx) => text(40, y - 46 - idx * 12, ln, 8.5, "F1"));

  // Footer Signatory
  line(40, 86, 555, 86, 0.8);
  text(40, 70, "Authorized Electronic Purchase Order - Connect and Builds Procurement Platform", 8, "F2");
  text(40, 56, "This document is system-generated from awarded quote totals stored in integer paise.", 7.5, "F1");
  text(410, 70, "Authorized Signatory", 8.5, "F2");

  const streamContent = ops.join("\n");
  const objects: string[] = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595.28 841.89] /Resources << /Font << /F1 4 0 R /F2 5 0 R /F3 6 0 R >> >> /Contents 7 0 R >>\nendobj\n",
    "4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
    "5 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>\nendobj\n",
    "6 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Courier >>\nendobj\n",
    `7 0 obj\n<< /Length ${Buffer.byteLength(streamContent, "utf8")} >>\nstream\n${streamContent}\nendstream\nendobj\n`,
  ];

  let body = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const obj of objects) {
    offsets.push(Buffer.byteLength(body, "utf8"));
    body += obj;
  }
  const xrefPos = Buffer.byteLength(body, "utf8");
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  for (let i = 1; i <= objects.length; i++) {
    body += `${String(offsets[i]).padStart(10, "0")} 00000 n \n`;
  }
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;

  return Buffer.from(body, "utf8");
}
