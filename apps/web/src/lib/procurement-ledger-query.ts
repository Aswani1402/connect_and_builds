import { LEDGER_EXPORT_LIMIT, LEDGER_PAGE_SIZE, LEDGER_STATUSES } from "./procurement-ledger";

export class LedgerFilterError extends Error {}

function validDate(value: string | null): string | null {
  if (!value) return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith("0000")) {
    throw new LedgerFilterError("Use a valid date (YYYY-MM-DD).");
  }
  const date = new Date(value + "T00:00:00Z");
  if (!Number.isFinite(date.valueOf()) || date.toISOString().slice(0, 10) !== value) {
    throw new LedgerFilterError("Use a valid date (YYYY-MM-DD).");
  }
  return value;
}

export function ledgerQuery(orgId: string, sp: URLSearchParams, exportCsv: boolean) {
  const project = sp.get("project_id") || null;
  const vendor = sp.get("vendor_id") || null;
  if ([project, vendor].some((v) => v && v.length > 100)) throw new LedgerFilterError("Invalid project or vendor.");
  const start = validDate(sp.get("date_from"));
  const end = validDate(sp.get("date_to"));
  if (start && end && start > end) throw new LedgerFilterError("Start date cannot be after end date.");
  const status = sp.get("status") || null;
  if (status && !(LEDGER_STATUSES as readonly string[]).includes(status)) throw new LedgerFilterError("Invalid purchase order status.");
  const pageRaw = sp.get("page") || "1";
  if (!/^\d{1,7}$/.test(pageRaw) || Number(pageRaw) < 1) throw new LedgerFilterError("Invalid page.");
  const page = exportCsv ? 1 : Number(pageRaw);
  const limit = exportCsv ? LEDGER_EXPORT_LIMIT : LEDGER_PAGE_SIZE;
  const offset = (page - 1) * limit;
  // One statement, one snapshot. Aggregate independently to avoid invoice x payment x receipt fanout.
  // All child rows are reached via authorized PO IDs; project/delivery relationships check org as well.
  const query = `
    with owned as (
      select po.id, po.po_number, po.org_id, po.project_id, po.vendor_id, lower(po.status) as status,
             coalesce(d.status, po.delivery_status, 'pending') as delivery_status,
             case when pg_typeof(po.created_at) = 'timestamp without time zone'::regtype
                  then (po.created_at::timestamp at time zone 'UTC' at time zone 'Asia/Kolkata')::date
                  else (po.created_at::timestamptz at time zone 'Asia/Kolkata')::date end as po_date,
             po.created_at, coalesce(d.expected_delivery_date, po.expected_delivery_date, po.delivery_date) as expected_delivery_date,
             coalesce(p.name, 'Project not available') as project_name,
             coalesce(nullif(po.vendor_name, ''), v.name, 'Vendor not available') as vendor_name,
             po.total_paise,
             lower(po.status) in ('issued','acknowledged','part_delivered','delivered') as committed
        from purchase_orders po
        left join projects p on p.id = po.project_id and p.org_id = po.org_id
        left join vendors v on v.id = po.vendor_id
        left join purchase_order_deliveries d on d.purchase_order_id = po.id and d.org_id = po.org_id and d.vendor_id = po.vendor_id
       where po.org_id = $1
    ), filtered as (
      select * from owned
       where ($2::text is null or project_id = $2)
         and ($3::text is null or vendor_id = $3)
         and ($4::date is null or po_date >= $4)
         and ($5::date is null or po_date <= $5)
         and ($6::text is null or status = $6)
    ), invoice_paid as (
      select pay.purchase_order_id, pay.invoice_id, sum(pay.amount_paise) as paid
        from po_payments pay join filtered po on po.id = pay.purchase_order_id
       where pay.invoice_id is not null
       group by pay.purchase_order_id, pay.invoice_id
    ), invoice_summary as (
      select inv.purchase_order_id,
             count(*)::int as invoice_count,
             count(*) filter (where lower(inv.status) not in ('approved','paid','partially_paid','part_paid','rejected'))::int as pending_invoice_count,
             coalesce(sum(inv.amount_paise) filter (where lower(inv.status) <> 'rejected'),0) as invoiced_paise,
             coalesce(sum(inv.amount_paise) filter (where lower(inv.status) in ('approved','paid','partially_paid','part_paid')),0) as approved_invoiced_paise,
             coalesce(sum(inv.amount_paise) filter (where lower(inv.status) not in ('approved','paid','partially_paid','part_paid','rejected')),0) as pending_invoiced_paise,
             coalesce(sum(greatest(inv.amount_paise - coalesce(ip.paid,0),0))
                 filter (where lower(inv.status) in ('approved','paid','partially_paid','part_paid')),0) as approved_outstanding_paise
        from po_invoices inv join filtered po on po.id = inv.purchase_order_id and inv.vendor_id = po.vendor_id
        left join invoice_paid ip on ip.invoice_id = inv.id and ip.purchase_order_id = inv.purchase_order_id
       group by inv.purchase_order_id
    ), payment_summary as (
      select pay.purchase_order_id, count(*)::int as payment_count, sum(pay.amount_paise) as paid_paise,
             coalesce(sum(pay.amount_paise) filter (where pay.invoice_id is null),0) as unallocated_paid_paise
        from po_payments pay join filtered po on po.id = pay.purchase_order_id
       group by pay.purchase_order_id
    ), receipts as (
      select grn.purchase_order_id, grn.exception_status,
             exists (select 1 from goods_receipt_items gi join purchase_order_items poi
                       on poi.id = gi.purchase_order_item_id and poi.purchase_order_id = grn.purchase_order_id
                      where gi.grn_id = grn.id) as has_items
        from goods_receipt_notes grn join filtered po on po.id = grn.purchase_order_id and grn.org_id = po.org_id
    ), receipt_summary as (
      select purchase_order_id, count(*) filter (where has_items)::int as grn_count,
             count(*) filter (where has_items and exception_status = 'pending')::int as pending_grn_count,
             count(*) filter (where not has_items)::int as incomplete_grn_count
        from receipts group by purchase_order_id
    ), balances as (
      select po.id, po.po_number, po.project_id, po.project_name, po.vendor_id, po.vendor_name, po.status, po.delivery_status,
             po.po_date, po.created_at, po.expected_delivery_date, po.total_paise,
             coalesce(po.committed and po.status <> 'delivered' and lower(po.delivery_status) <> 'delivered'
               and po.expected_delivery_date < (now() at time zone 'Asia/Kolkata')::date,false) as overdue,
             case when po.committed then po.total_paise else 0 end as ordered_paise,
             coalesce(i.invoiced_paise,0) as invoiced_paise,
             coalesce(i.approved_invoiced_paise,0) as approved_invoiced_paise,
             coalesce(i.pending_invoiced_paise,0) as pending_invoiced_paise,
             coalesce(p.paid_paise,0) as paid_paise, coalesce(p.unallocated_paid_paise,0) as unallocated_paid_paise,
             coalesce(i.approved_outstanding_paise,0) as approved_outstanding_paise,
             case when po.committed then greatest(po.total_paise - coalesce(p.paid_paise,0),0) else 0 end as order_remaining_paise,
             coalesce(i.invoice_count,0) as invoice_count, coalesce(i.pending_invoice_count,0) as pending_invoice_count,
             coalesce(p.payment_count,0) as payment_count,
             coalesce(g.grn_count,0) as grn_count, coalesce(g.pending_grn_count,0) as pending_grn_count,
             coalesce(g.incomplete_grn_count,0) as incomplete_grn_count
        from filtered po
        left join invoice_summary i on i.purchase_order_id = po.id
        left join payment_summary p on p.purchase_order_id = po.id
        left join receipt_summary g on g.purchase_order_id = po.id
    ), page as (
      select id, po_number, project_id, project_name, vendor_id, vendor_name, status, delivery_status, po_date,
             expected_delivery_date, overdue, total_paise::text,
             ordered_paise::text, invoiced_paise::text, approved_invoiced_paise::text, pending_invoiced_paise::text,
             paid_paise::text, unallocated_paid_paise::text, approved_outstanding_paise::text, order_remaining_paise::text,
             invoice_count, pending_invoice_count, payment_count, grn_count, pending_grn_count, incomplete_grn_count,
             created_at
       from balances order by created_at desc, id desc limit $7 offset $8
    ), summary as (
      select count(*)::int as total,
             coalesce(sum(ordered_paise),0)::text as ordered_paise,
             coalesce(sum(invoiced_paise),0)::text as invoiced_paise,
             coalesce(sum(approved_invoiced_paise),0)::text as approved_invoiced_paise,
             coalesce(sum(pending_invoiced_paise),0)::text as pending_invoiced_paise,
             coalesce(sum(paid_paise),0)::text as paid_paise,
             coalesce(sum(unallocated_paid_paise),0)::text as unallocated_paid_paise,
             coalesce(sum(approved_outstanding_paise),0)::text as approved_outstanding_paise,
             coalesce(sum(order_remaining_paise),0)::text as order_remaining_paise,
             count(*) filter (where overdue)::int as overdue_count,
             coalesce(sum(pending_grn_count),0)::int as pending_grn_count,
             coalesce(sum(incomplete_grn_count),0)::int as incomplete_grn_count
       from balances
    )
    select summary.total, to_jsonb(summary) - 'total' as totals,
           coalesce((select jsonb_agg(to_jsonb(page) - 'created_at' order by created_at desc, id desc) from page),'[]'::jsonb) as rows,
           coalesce((select jsonb_agg(to_jsonb(p) order by p.name, p.id) from
                        (select project_id as id, min(project_name) as name from owned group by project_id) p),'[]'::jsonb) as projects,
           coalesce((select jsonb_agg(to_jsonb(v) order by v.name, v.id) from
                        (select vendor_id as id, min(vendor_name) as name from owned group by vendor_id) v),'[]'::jsonb) as vendors
      from summary`;
  return { query, params: [orgId, project, vendor, start, end, status, limit, offset], page, limit };
}
