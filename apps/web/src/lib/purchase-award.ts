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
    rfq_number: po.rfq_number || null,
    quote_number: po.quote_number || null,
    requirement_code: po.requirement_code || null,
    subtotal_paise: num(po.subtotal_paise),
    tax_paise: num(po.tax_paise),
    delivery_paise: num(po.delivery_paise),
    other_charges_paise: num(po.other_charges_paise),
    total_paise: num(po.total_paise),
    delivery_address: po.delivery_address || null,
    delivery_date: iso(po.delivery_date),
    expected_delivery_date: iso(po.expected_delivery_date),
    payment_terms: po.payment_terms || null,
    notes: po.notes || null,
    builder: {
      name: po.builder_name || null,
      contact_person: po.builder_contact_person || null,
      phone: po.builder_phone || null,
      address: po.builder_address || null,
      gstin: po.builder_gstin || null,
    },
    vendor: {
      name: po.vendor_name || null,
      contact_person: po.vendor_contact_person || null,
      phone: po.vendor_phone || null,
      address: po.vendor_address || null,
      town: po.vendor_town || null,
      gstin: po.vendor_gstin || null,
    },
    quoted_delivery_location: po.quoted_delivery_location || null,
    quoted_delivery_terms: po.quoted_delivery_terms || null,
    quoted_delivery_timeline: po.quoted_delivery_timeline || null,
    items: items.map((it) => ({
      id: it.id,
      material_name: it.material_name,
      material_id: it.material_id || null,
      category_id: it.category_id || null,
      subcategory_id: it.subcategory_id || null,
      material_code: it.material_code || null,
      brand: it.brand || null,
      manufacturer: it.manufacturer || null,
      variant: it.variant || null,
      sku: it.sku || null,
      spec_notes: it.spec_notes || null,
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
  /** Ready quote-revision approval request; copy its decisions in the PO transaction. */
  useQuotePreapproval?: boolean;
}

async function recordInitialDeliveryAndEvents(poRow: any, actorUserId: string, poStatus: string) {
  if (!poRow?.id) return;
  try {
    const deliveryId = newId("pod");
    await sql(
      `insert into purchase_order_deliveries (
         id, purchase_order_id, org_id, vendor_id, status, expected_delivery_date,
         status_updated_at, created_at, updated_at
       ) values ($1, $2, $3, $4, 'pending', $5, now(), now(), now())
       on conflict (purchase_order_id) do nothing`,
      [deliveryId, poRow.id, poRow.org_id, poRow.vendor_id, poRow.expected_delivery_date || poRow.delivery_date || null],
      { readOnly: false }
    );
    const deliveryRow = await sqlOne<any>(
      `select id from purchase_order_deliveries where purchase_order_id = $1`,
      [poRow.id]
    );
    const resolvedDeliveryId = deliveryRow?.id || deliveryId;
    await sql(
      `insert into purchase_order_delivery_events (
         id, purchase_order_id, delivery_id, org_id, vendor_id, status, note,
         actor_user_id, actor_role, created_at
       ) values ($1, $2, $3, $4, $5, 'pending', $6, $7, $8, now())`,
      [
        newId("pde"),
        poRow.id,
        resolvedDeliveryId,
        poRow.org_id,
        poRow.vendor_id,
        "Purchase Order issued; awaiting vendor acceptance",
        actorUserId,
        "system",
      ],
      { readOnly: false }
    );
    await sql(
      `insert into purchase_order_events (
         id, purchase_order_id, org_id, vendor_id, event_type, from_status, to_status,
         reason, payload_json, actor_user_id, actor_role, created_at
       ) values ($1, $2, $3, $4, 'po_created', $5, $6, $7, $8, $9, $10, now())`,
      [
        newId("poe"),
        poRow.id,
        poRow.org_id,
        poRow.vendor_id,
        poStatus === "issued" ? "pending" : "pending",
        poRow.status || poStatus,
        "Purchase Order generated from awarded quotation",
        JSON.stringify({
          quote_id: poRow.quote_id,
          quote_number: poRow.quote_number || null,
          rfq_id: poRow.rfq_id,
          rfq_number: poRow.rfq_number || null,
        }),
        actorUserId,
        "builder",
      ],
      { readOnly: false }
    );
    if (poStatus === "issued") {
      await sql(
        `update purchase_order_events
         set from_status = null, to_status = 'issued'
         where purchase_order_id = $1 and event_type = 'po_created'`,
        [poRow.id],
        { readOnly: false }
      );
    }
  } catch {
    // Delivery/event tables are additive (migration 0037); never roll back a valid award.
  }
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

  if (input.useQuotePreapproval && requiredApprovals === 0) {
    throw new PurchaseAwardError(409, "The approval policy has changed. Review this quotation again.");
  }
  const preapproved = Boolean(input.useQuotePreapproval && requiredApprovals > 0);
  const poStatus =
    requiredApprovals === 0 || preapproved
      ? "issued"
      : requiredApprovals >= 2 || !input.creditFirstApproval
      ? "pending_approval"
      : "issued";
  const approvalStatus = requiredApprovals === 0 ? "not_required" : poStatus === "issued" ? "approved" : "pending";

  const executeAtomicAward = async (useCounters: boolean, fallbackPoNumber: string) => {
    const poId = newId("po");
    const poPdfUrl = `/api/v1/procurement/purchase-orders/${poId}/pdf`;
    // All values in these two SQL fragments are constants or a bounded 0/1/2 policy tier.
    // Approval metadata and decisions must commit together with the newly issued PO.
    const approvalColumns = preapproved ? ", approval_status, required_approvals" : "";
    const approvalValues = preapproved ? `, 'approved', ${requiredApprovals}` : "";
    const approvalInsert = preapproved ? `ins_po_approvals as (
         insert into purchase_order_approvals (
           id, purchase_order_id, approver_user_id, approval_level, decision, reason, created_at, updated_at
         )
         select 'poa_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 26),
                p.id, d.approver_user_id,
                (row_number() over (order by d.created_at, d.approver_user_id))::integer,
                'approved', d.reason, d.created_at, now()
         from ins_po p join quote_approval_decisions d on d.quote_id = p.quote_id
         returning id
       ),` : "";
    const approvalGuard = preapproved
      ? `and cb_quote_preapproval_ready(r.org_id, q.id, ${requiredApprovals})`
      : `and cb_quote_legacy_award_allowed(r.org_id, q.id, ${requiredApprovals})`;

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
             subtotal_paise, tax_paise, delivery_paise, other_charges_paise, total_paise,
             delivery_date, delivery_address, payment_terms, notes, pdf_url,
             rfq_number, quote_number, requirement_code,
             builder_name, builder_contact_person, builder_phone, builder_address, builder_gstin,
             vendor_name, vendor_contact_person, vendor_phone, vendor_address, vendor_town, vendor_gstin,
             quoted_delivery_location, quoted_delivery_terms, quoted_delivery_timeline,
             delivery_status, created_by, created_at, updated_at${approvalColumns}
           )
           select $4, e.rfq_org_id, e.project_id, e.rfq_id, e.quote_id, e.vendor_id,
                  $8::text || case
                    when length(s.last_value::text) >= 4 then s.last_value::text
                    else lpad(s.last_value::text, 4, '0')
                  end,
                  'issued',
                  e.subtotal_paise, e.tax_paise, e.delivery_paise, coalesce(e.other_charges_paise, 0), e.total_paise,
                  e.delivery_date, e.delivery_address, e.payment_terms,
                  coalesce($6, e.quote_notes), $7,
                  e.rfq_number, e.quote_number, e.requirement_code,
                  coalesce(nullif(e.builder_legal_name, ''), e.org_name),
                  coalesce(nullif(e.builder_profile_contact, ''), nullif(e.creator_full_name, ''), e.contact_name),
                  coalesce(nullif(e.builder_profile_phone, ''), nullif(e.creator_phone, ''), e.contact_phone),
                  coalesce(nullif(e.builder_profile_address, ''), e.delivery_address, e.org_name),
                  e.builder_gstin,
                  e.vendor_name, e.vendor_contact_person, e.vendor_phone, e.vendor_address, e.vendor_town, e.vendor_gstin,
                  e.quote_delivery_location, e.quote_delivery_terms, e.quote_delivery_timeline,
                  'pending',
                  $3, now(), now()${approvalValues}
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
             subtotal_paise, tax_paise, delivery_paise, other_charges_paise, total_paise,
             delivery_date, delivery_address, payment_terms, notes, pdf_url,
             rfq_number, quote_number, requirement_code,
             builder_name, builder_contact_person, builder_phone, builder_address, builder_gstin,
             vendor_name, vendor_contact_person, vendor_phone, vendor_address, vendor_town, vendor_gstin,
             quoted_delivery_location, quoted_delivery_terms, quoted_delivery_timeline,
             delivery_status, created_by, created_at, updated_at${approvalColumns}
           )
           select $4, e.rfq_org_id, e.project_id, e.rfq_id, e.quote_id, e.vendor_id,
                  $5::text, 'issued',
                  e.subtotal_paise, e.tax_paise, e.delivery_paise, coalesce(e.other_charges_paise, 0), e.total_paise,
                  e.delivery_date, e.delivery_address, e.payment_terms,
                  coalesce($6, e.quote_notes), $7,
                  e.rfq_number, e.quote_number, e.requirement_code,
                  coalesce(nullif(e.builder_legal_name, ''), e.org_name),
                  coalesce(nullif(e.builder_profile_contact, ''), nullif(e.creator_full_name, ''), e.contact_name),
                  coalesce(nullif(e.builder_profile_phone, ''), nullif(e.creator_phone, ''), e.contact_phone),
                  coalesce(nullif(e.builder_profile_address, ''), e.delivery_address, e.org_name),
                  e.builder_gstin,
                  e.vendor_name, e.vendor_contact_person, e.vendor_phone, e.vendor_address, e.vendor_town, e.vendor_gstin,
                  e.quote_delivery_location, e.quote_delivery_terms, e.quote_delivery_timeline,
                  'pending',
                  $3, now(), now()${approvalValues}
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
         select req.id, req.project_id, req.status, req.delivery_date, req.delivery_address,
                req.requirement_code, req.contact_name, req.contact_phone
         from requirements req
         join locked_rfq r on r.requirement_id = req.id
         for update
       ),
       locked_quote as (
         select q.id, q.rfq_id, q.vendor_id, q.status, q.quote_number,
                q.subtotal_paise, q.tax_paise, q.delivery_paise, q.total_paise,
                q.payment_terms, q.notes,
                q.other_charges_paise, q.delivery_timeline, q.delivery_location,
                q.delivery_terms, q.valid_until, q.revision_number, q.previous_quote_id, q.created_at,
                q.rejected_at, q.rejection_reason, q.cancellation_reason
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
                req.requirement_code, req.contact_name, req.contact_phone,
                q.id as quote_id, q.vendor_id, q.subtotal_paise, q.tax_paise,
                q.delivery_paise, q.total_paise, q.payment_terms, q.notes as quote_notes,
                coalesce(q.other_charges_paise, 0) as other_charges_paise,
                q.quote_number, q.revision_number as quote_revision_number,
                q.delivery_location as quote_delivery_location,
                q.delivery_terms as quote_delivery_terms,
                q.delivery_timeline as quote_delivery_timeline,
                q.valid_until as quote_valid_until,
                rfq_full.rfq_number as rfq_number,
                org_meta.name as org_name,
                bbp.legal_name as builder_legal_name,
                bbp.contact_person as builder_profile_contact,
                bbp.business_phone as builder_profile_phone,
                bbp.address as builder_profile_address,
                bbp.gstin as builder_gstin,
                creator_user.full_name as creator_full_name,
                creator_user.phone as creator_phone,
                vendor_meta.name as vendor_name,
                vendor_meta.contact_person as vendor_contact_person,
                vendor_meta.phone as vendor_phone,
                vendor_meta.address as vendor_address,
                vendor_meta.town as vendor_town,
                vendor_meta.gstin as vendor_gstin
         from locked_rfq r
         join locked_req req on true
         join locked_quote q on true
         left join rfqs rfq_full on rfq_full.id = r.id
         left join organizations org_meta on org_meta.id = r.org_id
         left join builder_business_profiles bbp on bbp.org_id = r.org_id
         left join users creator_user on creator_user.id = $3
         left join vendors vendor_meta on vendor_meta.id = q.vendor_id
         cross join existing_pos ep
         where ($${adminParamIdx}::boolean = true or r.org_id = $${orgParamIdx})
           and lower(r.status) in ('open', 'issued', 'active', 'submitted')
           and lower(q.status) not in ('awarded', 'rejected', 'cancelled', 'withdrawn')
           and (q.valid_until is null or q.valid_until >= current_date)
           and lower(req.status) not in ('awarded', 'closed', 'cancelled', 'draft')
           and ep.quote_po_count = 0
           and ep.rfq_po_count = 0
           ${approvalGuard}
           and not exists (
             select 1 from quotes newer
             where newer.rfq_id = q.rfq_id
               and newer.vendor_id = q.vendor_id
               and newer.id <> q.id
               and lower(coalesce(newer.status, '')) not in ('rejected', 'cancelled', 'withdrawn', 'draft')
               and (
                 (coalesce(newer.revision_number, 1), newer.created_at, newer.id)
                 > (coalesce(q.revision_number, 1), q.created_at, q.id)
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
         set status = 'awarded', awarded_at = now(), awarded_by = $3, updated_at = now()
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
       ${approvalInsert}
       ins_po_items as (
         insert into purchase_order_items (
           id, purchase_order_id, quote_line_item_id, requirement_line_item_id,
           material_name, material_id, category_id, subcategory_id, material_code,
           brand_id, product_id, product_variant_id, orderable_variant_id,
           selected_product_label, selected_variant_label,
           brand, manufacturer, variant, sku, spec_notes,
           quantity, unit, unit_price_paise, tax_rate_bps, tax_basis_paise, tax_source,
           tax_notes, tax_paise, total_paise
         )
         select ('poi_' || substr(replace(gen_random_uuid()::text, '-', ''), 1, 26)),
                ins_po.id, qli.id, qli.requirement_line_item_id,
                qli.material_name, qli.material_id, qli.category_id, qli.subcategory_id, qli.material_code,
                qli.brand_id, qli.product_id, qli.product_variant_id, qli.orderable_variant_id,
                qli.selected_product_label, qli.selected_variant_label,
                qli.brand, qli.manufacturer, qli.variant, qli.sku, qli.remarks,
                qli.quantity, qli.unit, qli.unit_price_paise, qli.tax_rate_bps, qli.tax_basis_paise,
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
              q.quote_number as quote_number,
              q.valid_until as quote_valid_until,
              q.revision_number as quote_revision_number,
              q.rejected_at as quote_rejected_at,
              q.rejection_reason as quote_rejection_reason,
              q.cancellation_reason as quote_cancellation_reason,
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
      const reason = result.quote_rejection_reason || result.quote_cancellation_reason;
      throw new PurchaseAwardError(
        400,
        reason
          ? `Quotation in status '${result.quote_status}' cannot be awarded (${String(reason).slice(0, 200)}).`
          : `Quotation in status '${result.quote_status}' cannot be awarded.`
      );
    }
    const validUntil = result.quote_valid_until ? String(result.quote_valid_until).slice(0, 10) : "";
    const todayUtc = new Date().toISOString().slice(0, 10);
    if (validUntil && validUntil < todayUtc) {
      throw new PurchaseAwardError(400, `This quotation expired on ${validUntil} and cannot be awarded.`);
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
           (coalesce(newer.revision_number, 1), newer.created_at, newer.id)
           > (coalesce(current.revision_number, 1), current.created_at, current.id)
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
    if (requiredApprovals > 0) {
      throw new PurchaseAwardError(409, "Approval has changed or is pending. Review the approval queue before issuing this PO.");
    }
    throw new PurchaseAwardError(400, "This RFQ or quotation is no longer eligible to be awarded.");
  }

  const creditApproval = requiredApprovals > 0 && input.creditFirstApproval && !preapproved;
  if (requiredApprovals > 0 && !preapproved) {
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

  // Preserve the initial revision snapshot and persistent delivery/order history.
  // Best-effort so older databases or additive tables cannot block a valid award.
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
      await recordInitialDeliveryAndEvents(poRow, actorUserId, poStatus);
    }
  } catch {
    // Revision/delivery history is additive; never roll back an award because a table is absent.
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
