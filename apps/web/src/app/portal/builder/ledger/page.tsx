"use client";

import { FormEvent, useEffect, useState } from "react";
import Link from "next/link";
import { LedgerMoney, LedgerReport, LEDGER_EXPORT_LIMIT, LEDGER_STATUSES, displayPaise } from "@/lib/procurement-ledger";

const signIn = "/auth?role=builder&mode=login&next=%2Fportal%2Fbuilder%2Fledger";
const field = "w-full border-2 border-[#2C2624] bg-[#FEF7EC] px-3 py-2 text-sm font-semibold";
const button = "inline-flex items-center justify-center min-h-10 border-2 border-[#2C2624] bg-white px-4 py-2 text-xs font-black uppercase transition hover:bg-[#FFE1C3] focus-visible:outline focus-visible:outline-2 disabled:opacity-50 disabled:cursor-not-allowed";
const emptyFilters = { project_id: "", vendor_id: "", date_from: "", date_to: "", status: "" };
const moneyCards: {key: keyof LedgerMoney; label: string; note: string}[] = [
  {key: "ordered_paise", label: "Committed orders", note: "Issued, acknowledged or delivered orders"},
  {key: "invoiced_paise", label: "Invoiced", note: "All non-rejected invoices"},
  {key: "paid_paise", label: "Payments recorded", note: "Manual payment records, not bank verification"},
  {key: "approved_outstanding_paise", label: "Approved invoice outstanding", note: "Approved invoices less their linked payments"},
  {key: "approved_invoiced_paise", label: "Approved invoices", note: "Includes approved and paid invoices"},
  {key: "pending_invoiced_paise", label: "Awaiting invoice approval", note: "Submitted or other non-approved invoices"},
  {key: "unallocated_paid_paise", label: "Unallocated payments", note: "Recorded payments without an invoice link"},
  {key: "order_remaining_paise", label: "Committed PO amount remaining", note: "Committed order value less recorded payments"},
];

function requestUrl(filters: typeof emptyFilters, page: number, format?: string) {
  const search = new URLSearchParams();
  Object.entries(filters).forEach(([key, value]) => { if (value) search.set(key, value); });
  search.set("page", String(page));
  if (format) search.set("format", format);
  return "/api/v1/procurement/ledger?" + search.toString();
}

async function responseError(response: Response) {
  if (response.status === 401) return "Your session has expired. Sign in again to view your ledger.";
  if (response.status === 403) return "Only builder accounts can view the procurement ledger.";
  const data = await response.json().catch(() => ({}));
  return data.detail || "Unable to load the procurement ledger. Please retry.";
}

export default function BuilderLedgerPage() {
  const [token, setToken] = useState<string | null>(null);
  const [draft, setDraft] = useState(emptyFilters);
  const [filters, setFilters] = useState(emptyFilters);
  const [page, setPage] = useState(1);
  const [refresh, setRefresh] = useState(0);
  const [report, setReport] = useState<LedgerReport | null>(null);
  const [choices, setChoices] = useState<Pick<LedgerReport, "projects" | "vendors">>({ projects: [], vendors: [] });
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const [authError, setAuthError] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportError, setExportError] = useState("");

  useEffect(() => {
    try { setToken(localStorage.getItem("nb_token") || ""); }
    catch { setToken(""); }
  }, []);
  useEffect(() => {
    if (!token) return;
    const controller = new AbortController();
    setLoading(true);
    setReport(null);
    setError("");
    setAuthError(false);
    setExportError("");
    (async () => {
      try {
        const response = await fetch(requestUrl(filters, page), {
          headers: { Authorization: `Bearer ${token}` }, cache: "no-store", signal: controller.signal,
        });
        if (!response.ok) {
          if (!controller.signal.aborted && response.status === 401) setAuthError(true);
          throw new Error(await responseError(response));
        }
        const result: LedgerReport = await response.json();
        if (!controller.signal.aborted) {
          setReport(result);
          setChoices({ projects: result.projects, vendors: result.vendors });
        }
      } catch (e) {
        if (!controller.signal.aborted) setError(e instanceof Error ? e.message : "Ledger failed to load.");
      } finally {
        if (!controller.signal.aborted) setLoading(false);
      }
    })();
    return () => controller.abort();
  }, [token, filters, page, refresh]);

  const apply = (event: FormEvent) => {
    event.preventDefault();
    setPage(1);
    setFilters({ ...draft });
  };
  const clear = () => {
    setDraft({ ...emptyFilters });
    setFilters({ ...emptyFilters });
    setPage(1);
  };
  const download = async () => {
    if (!token || !report || loading || exporting) return;
    setExporting(true);
    setExportError("");
    try {
      const response = await fetch(requestUrl(filters, 1, "csv"), {
        headers: { Authorization: `Bearer ${token}` }, cache: "no-store",
      });
      if (!response.ok) throw new Error(await responseError(response));
      const blob = await response.blob();
      const href = URL.createObjectURL(blob);
      const anchor = document.createElement("a");
      anchor.href = href;
      anchor.download = "procurement-ledger.csv";
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      // Let browser initiate download before releasing the object URL.
      setTimeout(() => URL.revokeObjectURL(href), 1000);
    } catch (e) {
      setExportError(e instanceof Error ? e.message : "CSV export failed.");
    } finally {
      setExporting(false);
    }
  };

  return (
    <section aria-labelledby="ledger-title" className="max-w-7xl mx-auto px-4 sm:px-6 py-8 text-[#2C2624] space-y-5">
      <header className="flex flex-wrap justify-between gap-4 items-start border-b-4 border-[#2C2624] pb-4">
        <div>
          <p className="text-xs font-black uppercase text-[#B94D24]">Builder Portal • Reports</p>
          <h1 id="ledger-title" className="text-2xl sm:text-3xl tracking-tight font-black uppercase">Procurement Ledger</h1>
          <p className="text-sm font-semibold mt-2">Purchase orders, delivery, goods receipts, invoices and manually recorded payments for your organisation.</p>
        </div>
        <Link href="/portal/builder" className={button}>Back to dashboard</Link>
      </header>
      {token === null ? <p role="status" className="font-bold">Loading account...</p> : !token ? (
        <div className="border-2 border-[#2C2624] bg-white p-5 space-y-3">
          <p className="font-bold">Sign in as a builder to view your private ledger.</p>
          <Link href={signIn} className={button}>Sign in</Link>
        </div>
      ) : (
        <>
          <form onSubmit={apply} className="border-2 border-[#2C2624] bg-white p-4 shadow-[3px_3px_0px_#2C2624] space-y-3">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3">
              <label className="min-w-0 space-y-1 text-xs font-black uppercase">Project
                <select aria-label="Project" value={draft.project_id} onChange={(e) => setDraft({...draft, project_id:e.target.value})} className={field}>
                  <option value="">All projects</option>
                  {choices.projects.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
                </select>
              </label>
              <label className="min-w-0 space-y-1 text-xs font-black uppercase">Vendor
                <select aria-label="Vendor" value={draft.vendor_id} onChange={(e) => setDraft({...draft, vendor_id:e.target.value})} className={field}>
                  <option value="">All vendors</option>
                  {choices.vendors.map((v) => <option key={v.id} value={v.id}>{v.name}</option>)}
                </select>
              </label>
              <label className="min-w-0 space-y-1 text-xs font-black uppercase">PO date from (IST)
                <input aria-label="PO date from (IST)" type="date" value={draft.date_from} onChange={(e) => setDraft({...draft, date_from:e.target.value})} className={field}/>
              </label>
              <label className="min-w-0 space-y-1 text-xs font-black uppercase">PO date to (IST)
                <input aria-label="PO date to (IST)" type="date" min={draft.date_from || undefined} value={draft.date_to} onChange={(e) => setDraft({...draft, date_to:e.target.value})} className={field}/>
              </label>
              <label className="min-w-0 space-y-1 text-xs font-black uppercase">PO status
                <select aria-label="PO status" value={draft.status} onChange={(e) => setDraft({...draft, status:e.target.value})} className={field}>
                  <option value="">All statuses</option>
                  {LEDGER_STATUSES.map((s) => <option key={s} value={s}>{s.replace(/_/g," ")}</option>)}
                </select>
              </label>
            </div>
            <p className="text-xs">Dates filter purchase-order creation, not individual invoice or payment dates. Totals show current balances of the matching orders.</p>
            <div className="flex flex-wrap gap-2">
              <button className={button + " !bg-[#B94D24] !text-white"} type="submit">Apply filters</button>
              <button className={button} type="button" onClick={clear}>Clear filters</button>
              <button className={button} type="button" onClick={() => setRefresh(r => r + 1)} disabled={loading}>Refresh</button>
              <button className={button} type="button" onClick={download} disabled={!report || loading || exporting || !report.total || report.total > LEDGER_EXPORT_LIMIT}>{exporting ? "Exporting..." : "Download filtered CSV"}</button>
            </div>
            {report && report.total > LEDGER_EXPORT_LIMIT && <p className="text-xs font-semibold">Narrow your filters to at most {LEDGER_EXPORT_LIMIT} orders to export.</p>}
            {exportError && <p role="alert" className="text-sm font-bold text-red-700">{exportError}</p>}
          </form>
          {loading && <p role="status" className="font-bold">Loading ledger...</p>}
          {error && <div role="alert" className="p-4 border-2 border-[#2C2624] bg-[#FFE1C3] space-y-3"><p className="font-bold">{error}</p>{authError ? <Link href={signIn} className={button}>Sign in again</Link> : <button onClick={() => setRefresh(r => r + 1)} className={button}>Retry</button>}</div>}
          {report && <>
            <div className="grid grid-cols-1 sm:grid-cols-2 xl:grid-cols-4 gap-3">
              {moneyCards.map(card => <div key={card.key} className="bg-white border-2 border-[#2C2624] p-4 shadow-[2px_2px_0px_#2C2624]">
                <h2 className="text-xs font-black uppercase">{card.label}</h2>
                <p className="text-xl font-black break-all mt-1">{displayPaise(report.totals[card.key])}</p>
                <p className="text-xs mt-1">{card.note}</p>
              </div>)}
            </div>
            <p className="text-xs border-l-4 border-[#B94D24] pl-3">Approved invoice outstanding is not the same as unpaid PO value. Unallocated advances are not deducted from a specific invoice. Cancelled, rejected and pending-approval orders are excluded from committed order totals; their existing invoices/payments remain visible. This is a procurement report, not a bank or tax ledger.</p>
            <div className="flex flex-wrap gap-3 font-semibold text-sm border-2 border-[#2C2624] bg-white p-3">
              <span>{report.total} matching order(s)</span>
              <span className={report.totals.overdue_count ? "text-red-800" : ""}>{report.totals.overdue_count} overdue delivery</span>
              <span>{report.totals.pending_grn_count} receipt exception(s) pending</span>
              {report.totals.incomplete_grn_count > 0 && <span className="text-red-800">{report.totals.incomplete_grn_count} incomplete receipt header(s), review required</span>}
            </div>
            {report.total === 0 ? <div className="bg-white border-2 border-[#2C2624] p-6 font-semibold">No purchase orders match these filters.</div> : <div className="space-y-3">
              {report.rows.map(row => (
                <article key={row.id} className="border-2 border-[#2C2624] bg-white p-4 shadow-[2px_2px_0px_#2C2624] space-y-3">
                  <div className="flex flex-wrap justify-between gap-2">
                    <div className="min-w-0">
                      <h3 className="font-black break-words">{row.po_number}</h3>
                      <p className="text-sm font-semibold break-words">{row.project_name} • {row.vendor_name}</p>
                      <p className="text-xs">Created {row.po_date} • {row.status.replace(/_/g," ")}</p>
                    </div>
                    <Link className={button} href={`/portal/builder?open_po=${encodeURIComponent(row.id)}`}>Open PO / delivery / receipts</Link>
                  </div>
                  <div className="grid grid-cols-2 md:grid-cols-4 gap-2 text-sm">
                    <div><p className="text-xs font-bold">PO total</p><p className="font-black break-words">{displayPaise(row.total_paise)}</p></div>
                    <div><p className="text-xs font-bold">Invoiced / awaiting approval</p><p className="font-black break-words">{displayPaise(row.invoiced_paise)}</p><p className="text-xs">Pending {displayPaise(row.pending_invoiced_paise)}</p></div>
                    <div><p className="text-xs font-bold">Paid / unallocated</p><p className="font-black break-words">{displayPaise(row.paid_paise)}</p><p className="text-xs">Unallocated {displayPaise(row.unallocated_paid_paise)}</p></div>
                    <div><p className="text-xs font-bold">Approved invoice outstanding</p><p className="font-black break-words">{displayPaise(row.approved_outstanding_paise)}</p></div>
                  </div>
                  <div className="flex flex-wrap gap-3 text-xs font-semibold border-t border-[#2C2624] pt-2">
                    <span className={row.overdue ? "text-red-800 font-black" : ""}>Delivery: {row.delivery_status.replace(/_/g," ")}{row.overdue ? " • overdue" : ""} {row.expected_delivery_date ? `(due ${row.expected_delivery_date})` : "(no expected date)"}</span>
                    <span>{row.grn_count} receipt(s) • {row.pending_grn_count} pending exception(s)</span>
                    {row.incomplete_grn_count > 0 && <span className="text-red-800">{row.incomplete_grn_count} incomplete receipt(s)</span>}
                    <span>{row.invoice_count} invoice(s) • {row.payment_count} payment(s)</span>
                  </div>
                </article>
              ))}
              <div className="flex items-center justify-between gap-2">
                <button type="button" className={button} disabled={page <= 1} onClick={() => setPage(p=>p-1)}>Previous</button>
                <span className="text-xs font-semibold">Page {page} of {Math.max(1, Math.ceil(report.total / report.page_size))}</span>
                <button type="button" className={button} disabled={page * report.page_size >= report.total} onClick={() => setPage(p=>p+1)}>Next</button>
              </div>
            </div>}
          </>}
        </>
      )}
    </section>
  );
}
