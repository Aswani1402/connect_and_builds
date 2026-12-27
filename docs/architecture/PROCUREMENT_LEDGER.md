# Builder procurement ledger

Open **Builder Portal → Procurement Ledger**. The report is read-only, covering only the signed-in builder's organisation. It filters by project, vendor, purchase-order status and purchase-order creation date (India Standard Time, inclusive). Amounts are the current state of matching orders, not a historical as-of-date balance or invoice/payment transaction-period accounting report.

The ledger uses the existing purchase-order, invoice, payment and goods receipt tables. No migration, payment gateway or additional accounting system is required. Results are paginated (50 orders per page) with exact filtered totals for the full result. Export all matching records as a CSV up to 1,000 orders per download; narrow filters for larger exports. Each row links to the existing authorised purchase-order detail and delivery/receipt management.

## Definitions

- **PO total:** the stored amount on each PO, including cancelled/rejected/pending orders.
- **Committed orders:** only issued, acknowledged, partially delivered and delivered POs. Pending/rejected/cancelled POs do not contribute to committed order value.
- **Invoiced:** recorded non-rejected invoices. Invoices awaiting approval are counted separately.
- **Approved invoices:** approved/paid invoices and supported partial-payment statuses.
- **Recorded payments:** sum of manual payment records, including unallocated advances; does not assert bank settlement.
- **Approved invoice outstanding:** each approved invoice amount less payments explicitly linked to that same invoice and PO (floor at zero). An excess payment on one invoice does not reduce another invoice's liability. Unallocated advances are displayed separately.
- **Committed PO amount remaining:** committed purchase-order amount less all recorded payments, floored at zero per PO. It is not the same as approved-invoice outstanding.
- **Receipt count:** receipts with at least one line belonging to the relevant PO. Incomplete receipt headers and pending exceptions are separately flagged for review, not hidden.
- **Overdue delivery:** still-open committed PO with a known due date in the past, not marked delivered. Unknown dates are shown as unknown.
- Existing invoices/payments on noncommitted orders remain visible, rather than being erased from the financial report.

This is an operational procurement ledger, not a statutory ledger or bank account reconciliation. The same authenticated route serves JSON and spreadsheet-safe UTF-8 CSV with private/no-store caching. Calculations are integer paise and display in rupees.

## Testing

Run from `apps/web`: `node --test tests/procurement-ledger.test.cjs`. The real PostgreSQL case is optional, explicitly guarded to a disposable loopback database named `nb_test_ledger` (or `nb_test_ledger_SUFFIX`), e.g. set `LEDGER_TEST_DATABASE_URL=postgresql://...@127.0.0.1:5432/nb_test_ledger`. The test uses session-local temporary tables, exercises the actual GET handler and real signed-session/auth lookup, and checks isolation, date-boundary, no duplicate aggregation, invoice-linked payments, CSV and pagination. It never calls the production database.

The page and dedicated API route use the deployed Next.js backend; a separately hosted FastAPI ledger is not included.
