/** Read-only ledger contract. Monetary values are integer paise strings so that
 * aggregation/export does not lose precision above JavaScript's safe integer range. */
export const LEDGER_PAGE_SIZE = 50;
export const LEDGER_EXPORT_LIMIT = 1000;

export const LEDGER_STATUSES = ["pending_approval", "issued", "acknowledged", "part_delivered", "delivered", "rejected", "cancelled"] as const;

export const LEDGER_MONEY_FIELDS = [
  "ordered_paise", "invoiced_paise", "approved_invoiced_paise",
  "pending_invoiced_paise", "paid_paise", "unallocated_paid_paise",
  "approved_outstanding_paise", "order_remaining_paise",
] as const;
export type LedgerMoney = Record<typeof LEDGER_MONEY_FIELDS[number], string>;

export type LedgerRow = LedgerMoney & {
  id: string;
  po_number: string;
  project_id: string;
  project_name: string;
  vendor_id: string;
  vendor_name: string;
  status: string;
  delivery_status: string;
  po_date: string;
  expected_delivery_date: string | null;
  overdue: boolean;
  total_paise: string;
  invoice_count: number;
  pending_invoice_count: number;
  payment_count: number;
  grn_count: number;
  pending_grn_count: number;
  incomplete_grn_count: number;
};

export type LedgerReport = {
  rows: LedgerRow[];
  total: number;
  totals: LedgerMoney & { overdue_count: number; pending_grn_count: number; incomplete_grn_count: number };
  page: number;
  page_size: number;
  projects: { id: string; name: string }[];
  vendors: { id: string; name: string }[];
};

export function decimalPaise(value: string): string {
  if (!/^-?\d+$/.test(value)) throw new Error("Invalid ledger money");
  const negative = value.startsWith("-");
  const digits = (negative ? value.slice(1) : value).padStart(3, "0");
  return (negative ? "-" : "") + digits.slice(0, -2) + "." + digits.slice(-2);
}

export function displayPaise(value: string): string {
  const [whole, fraction] = decimalPaise(value).split(".");
  return `${whole.startsWith("-") ? "-₹" : "₹"}${new Intl.NumberFormat("en-IN").format(BigInt(whole.replace("-", "")))}.${fraction}`;
}

// CSV cells beginning with spreadsheet formula prefixes must remain plain text.
function textCell(value: unknown): string {
  let s = String(value ?? "");
  if (/^[\s\uFEFF]*[=+\-@]/u.test(s) || /^[\t\r\n]/.test(s)) s = "'" + s;
  return '"' + s.replace(/"/g, '""') + '"';
}

export function ledgerCsv(rows: LedgerRow[]): string {
  const headers = [
    "PO number", "PO date (IST)", "Project", "Vendor", "PO status", "Delivery status",
    "Expected delivery", "Delivery overdue", "PO total (INR)", "Committed ordered (INR)",
    "Invoiced non-rejected (INR)", "Approved invoices (INR)", "Awaiting approval (INR)",
    "Payments recorded (INR)", "Unallocated payments (INR)", "Approved invoice outstanding (INR)",
    "Committed PO amount remaining (INR)", "Invoices", "Invoices awaiting approval",
    "Payments", "GRNs with items", "GRN exceptions pending", "Incomplete GRN headers",
  ];
  const lines = rows.map((row) => [
    ...[row.po_number, row.po_date, row.project_name, row.vendor_name, row.status, row.delivery_status,
      row.expected_delivery_date ?? "", row.overdue ? "Yes" : "No"].map(textCell),
    decimalPaise(row.total_paise), ...LEDGER_MONEY_FIELDS.map((key) => decimalPaise(row[key])),
    row.invoice_count, row.pending_invoice_count, row.payment_count, row.grn_count,
    row.pending_grn_count, row.incomplete_grn_count,
  ].join(","));
  return "\uFEFF" + [headers.map(textCell).join(","), ...lines].join("\r\n") + "\r\n";
}
