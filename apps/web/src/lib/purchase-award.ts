import { iso, isUniqueViolation, money, newId, num, sql, sqlOne, yearPrefix } from "@/lib/neon";
import {
  allocateSequential,
  hasDocumentCountersTable,
  resetDocumentCountersCache,
} from "@/lib/document-counters";
import { audit } from "@/lib/audit";

export const OPEN_RFQ_STATUSES = new Set(["open", "issued", "active", "submitted"]);

export class PurchaseAwardError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.name = "PurchaseAwardError";
    this.status = status;
  }
}

// Builder-configurable approval tiers (integer paise):
//   <= Rs 50,000 -> automatic; <= Rs 5,00,000 -> one approver; above -> two distinct approvers.
export function approvalRequirement(org: any, totalPaise: number) {
  const autoLimit = Number(org?.auto_approve_under_paise ?? 5000000) || 5000000;
  let secondLimit = Number(org?.second_approval_above_paise ?? 50000000) || 50000000;
  if (secondLimit < autoLimit) secondLimit = autoLimit;
  const total = Math.max(0, Math.trunc(totalPaise || 0));
  if (total <= autoLimit) return { required: 0, autoLimit, secondLimit };
  if (total <= secondLimit) return { required: 1, autoLimit, secondLimit };
  return { required: 2, autoLimit, secondLimit };
}

export async function buildPoSnapshot(po: any) {
  const items = await sql<any>(
    `select * from purchase_order_items where purchase_order_id = $1 order by id`,
    [po.id]
  );
  return {
    po_number: po.po_number,
    status: po.status,
    revision: num(po.revision) || 1,
    subtotal_paise: num(po.subtotal_paise),
    tax_paise: num(po.tax_paise),
    delivery_paise: num(po.delivery_paise),
    total_paise: num(po.total_paise),
    delivery_address: po.delivery_address || null,
    delivery_date: iso(po.delivery_date),
    expected_delivery_date: iso(po.expected_delivery_date),
    payment_terms: po.payment_terms || null,
    notes: po.notes || null,
    items: items.map((it) => ({
      id: it.id,
      material_name: it.material_name,
      quantity: num(it.quantity),
      unit: it.unit,
      unit_price_paise: num(it.unit_price_paise),
      tax_rate_bps: num(it.tax_rate_bps),
      tax_paise: num(it.tax_paise),
      total_paise: num(it.total_paise),
    })),
  };
}

export interface AwardQuoteInput {
  quoteId: string;
  actorUserId: string;
  actorOrgId: string;
  isAdmin: boolean;
  notes?: string | null;
  /**
   * True for an authenticated builder approver who is personally issuing the award.
   * False for an API-key selection: manual approval tiers stay pending and must be
   * completed by approvers through the portal workflow.
   */
  creditFirstApproval: boolean;
}

export async function awardQuoteCore(input: AwardQuoteInput) {
  const { quoteId, actorUserId, actorOrgId, isAdmin } = input;
  const quoteLookup = await sqlOne<any>(`select * from quotes where id = $1`, [quoteId]);
  if (!quoteLookup) throw new PurchaseAwardError(404, "Quote not found");

  const poPrefix = yearPrefix("PO-NGL");
  const awardNotes = input.notes ? String(input.notes) : null;

  const policyRfq = quoteLookup.rfq_id
    ? await sqlOne<any>(`select * from rfqs where id = $1`, [quoteLookup.rfq_id])
    : null;
  const policyOrg = policyRfq?.org_id
    ? await sqlOne<any>(`select * from organizations where id = $1`, [policyRfq.org_id])
    : null;
  const { required: requiredApprovals } = approvalRequirement(policyOrg, num(quoteLookup.total_paise));

  const poStatus =
    requiredApprovals === 0
      ? "issued"
      : requiredApprovals >= 2 || !input.creditFirstApproval
      ? "pending_approval"
      : "issued";
  const approvalStatus = requiredApprovals === 0 ? "not_required" : poStatus === "issued" ? "approved" : "pending";

  const executeAtomicAward = async (useCounters: boolean, fallbackPoNumber: string) => {
    const poId = newId("po");
    const poPdfUrl = `/api/v1/procurement/purchase-orders/${poId}/pdf`;

    const seqSql = useCounters
      ? `seq_next as (
           insert into document_counters (counter_key, last_value, created_at, updated_at)
           select $8::text,
                  coalesce((
                    select max(
                      case
                        when substring(po_number from (length($8) + 1)) ~ '^[0-9]+$'
                        then substring(po_number from (length($8) + 1))::bigint
                      end
                    )
                    from purchase_orders
                    where po_number like $9
                  ), 0) + 1,
                  now(), now()
           from upd_req
           on conflict (counter_key) do update
           set last_value = greatest(
                 document_counters.last_value,
                 coalesce((
                   select max(
                     case
                       when substring(po_number from (length($8) + 1)) ~ '^[0-9]+$'
                       then substring(po_number from (length($8) + 1))::bigint
                     end
                   )
                   from purchase_orders
                   where po_number like $9
                 ), 0)
               ) + 1,
               updated_at = now()
           returning last_value
         ),
         ins_po as (
           insert into purchase_orders (
             id, org_id, project_id, rfq_id, quote_id, vendor_id, po_number, status,
             subtotal_paise, tax_paise, delivery_paise, total_paise,
             delivery_date, delivery_address, payment_terms, notes, pdf_url,
             created_by, created_at, updated_at
           )
           select $4, e.rfq_org_id, e.project_id, e.rfq_id, e.quote_id, e.vendor_id,
                  $8::text || case
                    when length(s.last_value::text) >= 4 then s.last_value::text
                    else lpad(s.last_value::text, 4, '0')
                  end,
                  'issued',
                  e.subtotal_paise, e.tax_paise, e.delivery_paise, e.total_paise,
                  e.delivery_date, e.delivery_address, e.payment_terms,
                  coalesce($6, e.quote_notes), $7, $3, now(), now()
           from eligible e
           join upd_rfq ur on ur.id = e.rfq_id
           join upd_quote uq on uq.id = e.quote_id
           join upd_req ureq on ureq.id = e.requirement_id
           cross join seq_next s
           returning *
         )`
      : `ins_po as (
           insert into purchase_orders (
             id, org_id, project_id, rfq_id, quote_id, vendor_id, po_number, status,
             subtotal_paise, tax_paise, delivery_paise, total_paise,
             delivery_date, delivery_address, payment_terms, notes, pdf_url,
             created_by, created_at, updated_at
           )
           select $4, e.rfq_org_id, e.project_id, e.rfq_id, e.quote_id, e.vendor_id,
                  $5::text, 'issued',
                  e.subtotal_paise, e.tax_paise, e.delivery_paise, e.total_paise,
                  e.delivery_date, e.delivery_address, e.payment_terms,
                  coalesce($6, e.quote_notes), $7, $3, now(), now()
           from eligible e
           join upd_rfq ur on ur.id = e.rfq_id
           join upd_quote uq on uq.id = e.quote_id
           join upd_req ureq on ureq.id = e.requirement_id
           returning *
         )`;

    const params: any[] = [
      quoteLookup.rfq_id, // $1
      quoteId, // $2
      actorUserId, // $3
      poId, // $4
      fallbackPoNumber, // $5
      awardNotes, // $6
      poPdfUrl, // $7
    ];
    if (useCounters) {
      params.push(poPrefix, `${poPrefix}%`); // $8, $9
    }
    const adminParamIdx = params.length + 1;
    const orgParamIdx = params.length + 2;
    params.push(isAdmin, actorOrgId);

    return sqlOne<any>(
      `with locked_rfq as (
         select id, org_id, requirement_id, status
         from rfqs
         where id = $1
         for update
       ),
       locked_req as (
         select req.id, req.project_id, req.status, req.delivery_date, req.delivery_address
         from requirements req
         join locked_rfq r on r.requirement_id = req.id
         for update
       ),
       locked_quote as (
         select q.id, q.rfq_id, q.vendor_id, q.status,
                q.subtotal_paise, q.tax_paise, q.delivery_paise, q.total_paise,
                q.payment_terms, q.notes
         from quotes q
         where q.id = $2 and q.rfq_id = $1
         for update
       ),
       existing_pos as (
         select
           (select count(*)::int from purchase_orders where quote_id = $2) as quote_po_count,
           (select count(*)::int from purchase_orders where rfq_id = $1 and lower(status) <> 'cancelled') as rfq_po_count
       ),
       eligible as (
         select r.id as rfq_id, r.org_id as rfq_org_id,
                req.id as requirement_id, req.project_id, req.delivery_date, req.delivery_address,
                q.id as quote_id, q.vendor_id, q.subtotal_paise, q.tax_paise,
                q.delivery_paise, q.total_paise, q.payment_terms, q.notes as quote_notes
         from locked_rfq r
         join locked_req req on true
         join locked_quote q on true
         cross join existing_pos ep
         where ($${adminParamIdx}::boolean = true or r.org_id = $${orgParamIdx})
           and lower(r.status) in ('open', 'issued', 'active', 'submitted')
           and lower(q.status) not in ('awarded', 'rejected', 'cancelled', 'withdrawn')
           and lower(req.status) not in ('awarded', 'closed', 'cancelled', 'draft')
           and ep.quote_po_count = 0
           and ep.rfq_po_count = 0
           and not exists (
             select 1 from quotes newer
             where newer.rfq_id = q.rfq_id
               and newer.vendor_id = q.vendor_id
               and newer.id <> q.id
               and lower(coalesce(newer.status, '')) not in ('rejected', 'cancelled', 'withdrawn', 'draft')
               and (
                 newer.created_at > q.created_at
                 or (newer.created_at = q.created_at and newer.id > q.id)
               )
           )
       ),
       upd_rfq as (
         update rfqs
         set status = 'awarded', updated_at = now()
         from eligible e
         where rfqs.id = e.rfq_id
           and lower(rfqs.status) in ('open', 'issued', 'active', 'submitted')
         returning rfqs.id
       ),
       upd_quote as (
         update quotes
         set status = 'awarded', updated_at = now()
         from eligible e, upd_rfq
         where quotes.id = e.quote_id
           and lower(quotes.status) <> 'awarded'
         returning quotes.id
       ),
       upd_req as (
         update requirements
         set status = 'awarded', updated_at = now()
         from eligible e, upd_quote
         where requirements.id = e.requirement_id
           and lower(requirements.status) not in ('awarded', 'closed', 'cancelled')
         returning requirements.id
       ),
       ${seqSql},
       ins_po_items as (
         insert into purchase_order_items (
           id, purchase_order_id, quote_line_item_id, material_name, quantity, unit,
           unit_price_paise, tax_rate_bps, tax_basis_paise, tax_source, tax_notes,
           tax_paise, total_paise
         )
         select ('poi_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 26)),
                ins_po.id, qli.id, qli.material_name, qli.quantity, qli.unit,
                qli.unit_price_paise, qli.tax_rate_bps, qli.tax_basis_paise,
                qli.tax_source, qli.tax_notes, qli.tax_paise, qli.total_paise
         from ins_po
         join quote_line_items qli on qli.quote_id = ins_po.quote_id
         returning id
       )
       select r.id as rfq_id,
              r.org_id as rfq_org_id,
              r.status as rfq_status,
              req.id as req_id,
              req.status as req_status,
              q.id as quote_id,
              q.vendor_id as quote_vendor_id,
              q.status as quote_status,
              ep.quote_po_count,
              ep.rfq_po_count,
              po.id as po_id,
              po.po_number as po_number,
              po.vendor_id as vendor_id,
              po.pdf_url as pdf_url,
              po.total_paise as total_paise,
              $5::text as fallback_po_number
       from locked_rfq r
       left join locked_req req on true
       left join locked_quote q on true
       cross join existing_pos ep
       left join ins_po po on true`,
      params,
      { readOnly: false }
    );
  };

  let result: any = null;
  const maxAttempts = 5;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const useCounters = await hasDocumentCountersTable();
    const fallbackPoNumber = useCounters ? "" : await allocateSequential(poPrefix, "purchase_orders", "po_number", 4);
    try {
      result = await executeAtomicAward(useCounters, fallbackPoNumber);
      break;
    } catch (error: any) {
      if (useCounters && String(error?.message || "").toLowerCase().includes("document_counters")) {
        resetDocumentCountersCache();
        if (attempt < maxAttempts - 1) continue;
      }
      if (isUniqueViolation(error, ["uq_purchase_orders_quote_id", "quote_id"])) {
        throw new PurchaseAwardError(400, "This quotation has already been awarded.");
      }
      if (isUniqueViolation(error, ["po_number", "ix_purchase_orders_po_number"]) && attempt < maxAttempts - 1) {
        continue;
      }
      throw error;
    }
  }

  if (!result || !result.rfq_id) throw new PurchaseAwardError(404, "RFQ not found");
  if (!isAdmin && result.rfq_org_id !== actorOrgId) {
    throw new PurchaseAwardError(404, "RFQ not found or not owned by user organization");
  }
  if (!result.req_id) throw new PurchaseAwardError(404, "Linked requirement not found");
  if (!result.quote_id) throw new PurchaseAwardError(404, "Quote not found");

  if (!result.po_id) {
    const qStatus = String(result.quote_status || "").toLowerCase();
    const rfqStatus = String(result.rfq_status || "").toLowerCase();
    if (qStatus === "awarded" || num(result.quote_po_count) > 0) {
      throw new PurchaseAwardError(400, "This quotation has already been awarded.");
    }
    if (["rejected", "cancelled", "withdrawn"].includes(qStatus)) {
      throw new PurchaseAwardError(400, `Quotation in status '${result.quote_status}' cannot be awarded.`);
    }
    if (rfqStatus === "awarded" || num(result.rfq_po_count) > 0) {
      throw new PurchaseAwardError(400, "This RFQ has already been awarded.");
    }
    if (rfqStatus === "closed") throw new PurchaseAwardError(400, "Cannot award a closed RFQ.");
    if (rfqStatus === "cancelled") throw new PurchaseAwardError(400, "Cannot award a cancelled RFQ.");
    if (rfqStatus === "expired") throw new PurchaseAwardError(400, "Cannot award an expired RFQ.");
    if (!OPEN_RFQ_STATUSES.has(rfqStatus)) {
      throw new PurchaseAwardError(400, `This RFQ (${rfqStatus || "inactive"}) is not open for award.`);
    }
    const newer = await sqlOne<any>(
      `select newer.quote_number
       from quotes newer
       join quotes current on current.id = $3
       where newer.rfq_id = $1
         and newer.vendor_id = $2
         and newer.id <> $3
         and lower(coalesce(newer.status, '')) not in ('rejected', 'cancelled', 'withdrawn', 'draft')
         and (
           newer.created_at > current.created_at
           or (newer.created_at = current.created_at and newer.id > current.id)
         )
       order by newer.created_at desc, newer.id desc
       limit 1`,
      [result.rfq_id, result.quote_vendor_id, result.quote_id]
    );
    if (newer?.quote_number) {
      throw new PurchaseAwardError(
        400,
        `This quotation has been superseded by newer revision ${newer.quote_number}. Award the latest quotation instead.`
      );
    }
    throw new PurchaseAwardError(400, "This RFQ or quotation is no longer eligible to be awarded.");
  }

  const creditApproval = requiredApprovals > 0 && input.creditFirstApproval;
  if (requiredApprovals > 0) {
    await sql(
      `update purchase_orders
       set status = $1, approval_status = $2, required_approvals = $3,
           revision = coalesce(revision, 1), updated_at = now()
       where id = $4`,
      [poStatus, approvalStatus, requiredApprovals, result.po_id],
      { readOnly: false }
    );
    if (creditApproval) {
      await sql(
        `insert into purchase_order_approvals (
           id, purchase_order_id, approver_user_id, approval_level, decision, reason,
           created_at, updated_at
         ) values ($1, $2, $3, 1, 'approved', $4, now(), now())`,
        [newId("poa"), result.po_id, actorUserId, awardNotes || "Award approval"],
        { readOnly: false }
      );
    }
  }

  // Preserve the initial revision snapshot. Best-effort so an older database that has
  // not yet applied migration 0018 cannot block a valid award.
  try {
    const poRow = await sqlOne<any>(`select * from purchase_orders where id = $1`, [result.po_id]);
    if (poRow) {
      const snapshot = await buildPoSnapshot(poRow);
      await sql(
        `insert into purchase_order_revisions (
           id, purchase_order_id, revision_number, status, reason, snapshot_json,
           created_by, approved_by, approved_at, created_at, updated_at
         ) values ($1, $2, 1, $3, $4, $5, $6, $7, $8, now(), now())`,
        [
          newId("por"),
          result.po_id,
          poStatus === "issued" ? "approved" : "pending_approval",
          "Initial issue",
          JSON.stringify(snapshot),
          actorUserId,
          poStatus === "issued" ? actorUserId : null,
          poStatus === "issued" ? new Date().toISOString() : null,
        ],
        { readOnly: false }
      );
    }
  } catch {
    // Revision history is additive; never roll back an award because the table is absent.
  }

  await audit(
    poStatus === "issued" ? "QUOTE_AWARDED_PO_ISSUED" : "QUOTE_AWARDED_PO_PENDING_APPROVAL",
    "purchase_order",
    result.po_id,
    {
      orgId: actorOrgId,
      userId: actorUserId,
      details: {
        po_number: result.po_number,
        total_paise: num(result.total_paise),
        required_approvals: requiredApprovals,
        credit_first_approval: creditApproval,
      },
    }
  );

  return {
    status: "success",
    po_id: result.po_id,
    po_number: result.po_number,
    vendor_id: result.vendor_id,
    pdf_url: result.pdf_url || `/api/v1/procurement/purchase-orders/${result.po_id}/pdf`,
    total_paise: num(result.total_paise),
    total_inr: money(result.total_paise),
    po_status: poStatus,
    approval_status: approvalStatus,
    required_approvals: requiredApprovals,
    requires_second_approval: requiredApprovals >= 2,
    revision: 1,
  };
}
