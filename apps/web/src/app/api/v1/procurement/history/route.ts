import { NextRequest, NextResponse } from "next/server";
import { iso, money, num, sql, sqlOne } from "@/lib/neon";
import { getAuthUser, isPlatformAdmin, isVendor } from "@/lib/server-auth";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

function isAdminUser(user: { role: string; org_type: string | null }): boolean {
  return isPlatformAdmin(user) || user.role === "admin";
}

function emptyHistory() {
  return { total: 0, count: 0, orders: [], records: [], events: [] };
}

export async function GET(request: NextRequest) {
  const user = await getAuthUser(request);
  if (!user) {
    return NextResponse.json({ detail: "Could not validate credentials" }, { status: 401 });
  }

  const sp = request.nextUrl.searchParams;
  const rfqId = String(sp.get("rfq_id") || "").trim();
  const poId = String(sp.get("po_id") || "").trim();
  const vendorIdFilter = String(sp.get("vendor_id") || "").trim();
  const statusFilter = String(sp.get("status") || "").trim().toLowerCase();
  const q = String(sp.get("q") || "").trim().toLowerCase();
  const limitRaw = Number.parseInt(sp.get("limit") || "50", 10);
  const offsetRaw = Number.parseInt(sp.get("offset") || "0", 10);
  const limit = Number.isFinite(limitRaw) ? Math.min(200, Math.max(1, limitRaw)) : 50;
  const offset = Number.isFinite(offsetRaw) ? Math.max(0, offsetRaw) : 0;

  const admin = isAdminUser(user);
  let scopedVendorId: string | null = null;
  const where: string[] = [];
  const params: any[] = [];

  if (admin) {
    // Admins may view all procurement history.
  } else if (isVendor(user)) {
    if (!user.org_id) return NextResponse.json(emptyHistory());
    const vendor = await sqlOne<any>(
      `select id from vendors where org_id = $1 order by created_at asc limit 1`,
      [user.org_id]
    );
    if (!vendor) return NextResponse.json(emptyHistory());
    scopedVendorId = String(vendor.id);
    params.push(scopedVendorId);
    where.push(`po.vendor_id = $${params.length}`);
  } else {
    params.push(user.org_id);
    where.push(`po.org_id = $${params.length}`);
  }

  if (vendorIdFilter) {
    if (scopedVendorId && vendorIdFilter !== scopedVendorId) {
      return NextResponse.json(emptyHistory());
    }
    params.push(vendorIdFilter);
    where.push(`po.vendor_id = $${params.length}`);
  }
  if (rfqId) {
    params.push(rfqId);
    where.push(`po.rfq_id = $${params.length}`);
  }
  if (poId) {
    params.push(poId);
    where.push(`(po.id = $${params.length} or po.po_number = $${params.length})`);
  }

  const whereSql = where.length ? `where ${where.join(" and ")}` : "";
  const poRows = await sql<any>(
    `select po.*,
            v.name as joined_vendor_name, v.phone as joined_vendor_phone,
            v.town as joined_vendor_town, v.contact_person as joined_vendor_contact_person,
            v.address as joined_vendor_address, v.gstin as joined_vendor_gstin,
            p.name as joined_project_name, p.project_code as joined_project_code,
            r.rfq_number as joined_rfq_number, r.title as joined_rfq_title,
            r.status as joined_rfq_status, r.submission_deadline as joined_rfq_deadline,
            r.created_at as joined_rfq_created_at,
            req.id as joined_requirement_id, req.requirement_code as joined_requirement_code,
            req.title as joined_requirement_title, req.status as joined_requirement_status,
            req.delivery_address as joined_requirement_delivery_address,
            req.delivery_date as joined_requirement_delivery_date
     from purchase_orders po
     left join vendors v on v.id = po.vendor_id
     left join projects p on p.id = po.project_id
     left join rfqs r on r.id = po.rfq_id
     left join requirements req on req.id = r.requirement_id
     ${whereSql}
     order by po.created_at desc`,
    params
  );

  const filteredPos = poRows.filter((po: any) => {
    if (!statusFilter) return true;
    return (
      String(po.status || "").toLowerCase() === statusFilter ||
      String(po.delivery_status || "").toLowerCase() === statusFilter
    );
  });

  const orders: any[] = [];
  const records: any[] = [];
  const events: any[] = [];

  for (const po of filteredPos) {
    const rfqKey = po.rfq_id;
    const [poItems, quoteRows, inviteRows, orderEvents, deliveries, deliveryEvents, grns, invoices, payments] =
      await Promise.all([
        sql<any>(`select * from purchase_order_items where purchase_order_id = $1 order by id asc`, [po.id]).catch(() => []),
        rfqKey
          ? sql<any>(`select * from quotes where rfq_id = $1 order by created_at asc`, [rfqKey]).catch(() => [])
          : Promise.resolve([]),
        rfqKey
          ? sql<any>(`select * from rfq_vendor_invitations where rfq_id = $1 order by created_at asc`, [rfqKey]).catch(
              () => []
            )
          : Promise.resolve([]),
        sql<any>(`select * from purchase_order_events where purchase_order_id = $1 order by created_at asc`, [po.id]).catch(
          () => []
        ),
        sql<any>(`select * from purchase_order_deliveries where purchase_order_id = $1 limit 1`, [po.id]).catch(() => []),
        sql<any>(
          `select * from purchase_order_delivery_events where purchase_order_id = $1 order by created_at asc`,
          [po.id]
        ).catch(() => []),
        sql<any>(`select * from goods_receipt_notes where purchase_order_id = $1 order by received_at asc`, [po.id]).catch(
          () => []
        ),
        sql<any>(`select * from po_invoices where purchase_order_id = $1 order by created_at asc`, [po.id]).catch(() => []),
        sql<any>(`select * from po_payments where purchase_order_id = $1 order by paid_at asc`, [po.id]).catch(() => []),
      ]);

    const scopedQuotes = scopedVendorId
      ? quoteRows.filter((qq: any) => String(qq.vendor_id) === scopedVendorId)
      : quoteRows;
    const scopedInvites = scopedVendorId
      ? inviteRows.filter((ii: any) => String(ii.vendor_id) === scopedVendorId)
      : inviteRows;

    const vendorName = po.vendor_name || po.joined_vendor_name || null;
    const rfqNumber = po.rfq_number || po.joined_rfq_number || null;
    const searchBlob = [
      po.po_number,
      rfqNumber,
      po.quote_number,
      vendorName,
      po.builder_name,
      po.joined_project_name,
      po.joined_project_code,
      po.joined_requirement_title,
      po.joined_requirement_code,
      ...poItems.map((it: any) => `${it.material_name || ""} ${it.sku || ""} ${it.brand || ""}`),
      ...scopedQuotes.map((qq: any) => qq.quote_number || ""),
    ]
      .join(" ")
      .toLowerCase();
    if (q && !searchBlob.includes(q)) continue;

    const timeline: any[] = [];
    if (rfqKey) {
      timeline.push({
        entity_type: "rfq",
        entity_id: rfqKey,
        event: "rfq_created",
        at: iso(po.joined_rfq_created_at),
        status: po.joined_rfq_status || null,
      });
    }
    for (const inv of scopedInvites) {
      timeline.push({
        entity_type: "rfq_invitation",
        entity_id: inv.id,
        vendor_id: inv.vendor_id,
        event: "vendor_invited",
        status: inv.status,
        at: iso(inv.created_at),
      });
    }
    for (const qq of scopedQuotes) {
      timeline.push({
        entity_type: "quote",
        entity_id: qq.id,
        quote_number: qq.quote_number,
        vendor_id: qq.vendor_id,
        event: Number(qq.revision_number || 1) <= 1 ? "quote_submitted" : "quote_revised",
        revision_number: Number(qq.revision_number || 1),
        previous_quote_id: qq.previous_quote_id || null,
        submission_outcome: qq.submission_outcome || null,
        status: qq.status,
        total_paise: num(qq.total_paise),
        at: iso(qq.created_at),
      });
      if (qq.awarded_at) {
        timeline.push({
          entity_type: "quote",
          entity_id: qq.id,
          event: "quote_awarded",
          status: qq.status,
          at: iso(qq.awarded_at),
          actor_user_id: qq.awarded_by || null,
        });
      }
      if (qq.rejected_at) {
        timeline.push({
          entity_type: "quote",
          entity_id: qq.id,
          event: "quote_rejected",
          status: qq.status,
          at: iso(qq.rejected_at),
          reason: qq.rejection_reason || null,
          actor_user_id: qq.rejected_by || null,
        });
      }
    }
    for (const ev of orderEvents) {
      timeline.push({
        entity_type: "purchase_order",
        entity_id: po.id,
        po_number: po.po_number,
        event: ev.event_type,
        status: ev.to_status,
        reason: ev.reason || null,
        actor_user_id: ev.actor_user_id || null,
        actor_role: ev.actor_role || null,
        at: iso(ev.created_at),
      });
    }
    const deliveryRow = deliveries[0] || null;
    for (const ev of deliveryEvents) {
      timeline.push({
        entity_type: "delivery",
        entity_id: deliveryRow?.id || po.id,
        event: "delivery_status",
        status: ev.status,
        tracking_ref: ev.tracking_ref || null,
        note: ev.note || null,
        actor_user_id: ev.actor_user_id || null,
        actor_role: ev.actor_role || null,
        at: iso(ev.created_at),
      });
    }
    for (const g of grns) {
      timeline.push({
        entity_type: "grn",
        entity_id: g.id,
        grn_number: g.grn_number,
        event: "grn_recorded",
        status: g.exception_status || "none",
        at: iso(g.received_at),
      });
    }
    for (const inv of invoices) {
      timeline.push({
        entity_type: "po_invoice",
        entity_id: inv.id,
        event: "invoice_submitted",
        status: inv.status,
        amount_paise: num(inv.amount_paise),
        at: iso(inv.created_at),
      });
    }
    for (const pay of payments) {
      timeline.push({
        entity_type: "po_payment",
        entity_id: pay.id,
        event: "payment_recorded",
        status: "recorded",
        amount_paise: num(pay.amount_paise),
        at: iso(pay.paid_at),
      });
    }
    timeline.sort((a, b) => String(a.at || "").localeCompare(String(b.at || "")));
    for (const ev of timeline) {
      ev.po_id = po.id;
      ev.po_number = po.po_number;
      events.push(ev);
    }

    const deliveryStatus = deliveryRow?.status || po.delivery_status || "pending";
    const orderSummary = {
      id: po.id,
      po_id: po.id,
      po_number: po.po_number,
      status: po.status,
      delivery_status: deliveryStatus,
      quote_id: po.quote_id,
      quote_number: po.quote_number || null,
      rfq_id: po.rfq_id,
      rfq_number: rfqNumber,
      vendor_id: po.vendor_id,
      vendor_name: vendorName,
      project_id: po.project_id,
      project_name: po.joined_project_name || "Direct Order",
      total_paise: num(po.total_paise),
      total_inr: money(po.total_paise),
      created_at: iso(po.created_at),
    };
    orders.push(orderSummary);

    records.push({
      ...orderSummary,
      subtotal_paise: num(po.subtotal_paise),
      tax_paise: num(po.tax_paise),
      delivery_paise: num(po.delivery_paise),
      other_charges_paise: num(po.other_charges_paise),
      vendor_accepted_at: iso(po.vendor_accepted_at),
      vendor_rejected_at: iso(po.vendor_rejected_at),
      vendor_rejection_reason: po.vendor_rejection_reason || null,
      builder: {
        org_id: po.org_id,
        name: po.builder_name || null,
        contact_person: po.builder_contact_person || null,
        phone: po.builder_phone || null,
        address: po.builder_address || null,
        gstin: po.builder_gstin || null,
      },
      project: {
        id: po.project_id,
        name: po.joined_project_name || "Direct Order",
        project_code: po.joined_project_code || null,
      },
      requirement: {
        id: po.joined_requirement_id || null,
        requirement_code: po.joined_requirement_code || null,
        title: po.joined_requirement_title || null,
        status: po.joined_requirement_status || null,
        delivery_address: po.joined_requirement_delivery_address || null,
        delivery_date: iso(po.joined_requirement_delivery_date),
      },
      rfq: {
        id: po.rfq_id,
        rfq_number: rfqNumber,
        title: po.joined_rfq_title || null,
        status: po.joined_rfq_status || null,
        submission_deadline: iso(po.joined_rfq_deadline),
        created_at: iso(po.joined_rfq_created_at),
      },
      vendor: {
        id: po.vendor_id,
        name: vendorName,
        town: po.vendor_town || po.joined_vendor_town || null,
        phone: po.vendor_phone || po.joined_vendor_phone || null,
        contact_person: po.vendor_contact_person || po.joined_vendor_contact_person || null,
        address: po.vendor_address || po.joined_vendor_address || null,
        gstin: po.vendor_gstin || po.joined_vendor_gstin || null,
      },
      invitations: scopedInvites.map((inv: any) => ({
        id: inv.id,
        vendor_id: inv.vendor_id,
        status: inv.status,
        first_opened_at: iso(inv.first_opened_at),
        first_responded_at: iso(inv.first_responded_at),
      })),
      quotes: scopedQuotes.map((qq: any) => ({
        id: qq.id,
        quote_id: qq.id,
        quote_number: qq.quote_number,
        vendor_id: qq.vendor_id,
        status: qq.status,
        revision_number: Number(qq.revision_number || 1),
        previous_quote_id: qq.previous_quote_id || null,
        submission_outcome: qq.submission_outcome || null,
        subtotal_paise: num(qq.subtotal_paise),
        tax_paise: num(qq.tax_paise),
        delivery_paise: num(qq.delivery_paise),
        other_charges_paise: num(qq.other_charges_paise),
        total_paise: num(qq.total_paise),
        valid_until: iso(qq.valid_until),
        payment_terms: qq.payment_terms || null,
        notes: qq.notes || null,
        created_at: iso(qq.created_at),
        awarded_at: iso(qq.awarded_at),
        rejected_at: iso(qq.rejected_at),
        rejection_reason: qq.rejection_reason || null,
      })),
      purchase_order: {
        id: po.id,
        po_number: po.po_number,
        status: po.status,
        delivery_status: deliveryStatus,
        quote_id: po.quote_id,
        rfq_id: po.rfq_id,
        vendor_id: po.vendor_id,
        project_id: po.project_id,
        delivery_address: po.delivery_address,
        delivery_date: iso(po.delivery_date),
        expected_delivery_date: iso(po.expected_delivery_date),
        delivery_schedule_notes: po.delivery_schedule_notes || null,
        payment_terms: po.payment_terms || null,
        notes: po.notes || null,
        pdf_url: po.pdf_url || `/api/v1/procurement/purchase-orders/${po.id}/pdf`,
        items: poItems.map((it: any) => ({
          id: it.id,
          material_name: it.material_name,
          material_code: it.material_code || null,
          brand: it.brand || null,
          sku: it.sku || null,
          quantity: num(it.quantity),
          unit: it.unit,
          unit_price_paise: num(it.unit_price_paise),
          tax_rate_bps: num(it.tax_rate_bps),
          tax_paise: num(it.tax_paise),
          total_paise: num(it.total_paise),
        })),
      },
      delivery: {
        id: deliveryRow?.id || null,
        status: deliveryStatus,
        tracking_ref: deliveryRow?.tracking_ref || null,
        carrier: deliveryRow?.carrier || null,
        expected_delivery_date: iso(deliveryRow?.expected_delivery_date),
        dispatched_at: iso(deliveryRow?.dispatched_at),
        delivered_at: iso(deliveryRow?.delivered_at),
        history: deliveryEvents.map((ev: any) => ({
          status: ev.status,
          tracking_ref: ev.tracking_ref || null,
          note: ev.note || null,
          actor_user_id: ev.actor_user_id || null,
          actor_role: ev.actor_role || null,
          created_at: iso(ev.created_at),
        })),
      },
      order_events: orderEvents.map((ev: any) => ({
        id: ev.id,
        event_type: ev.event_type,
        from_status: ev.from_status || null,
        to_status: ev.to_status || null,
        reason: ev.reason || null,
        actor_user_id: ev.actor_user_id || null,
        actor_role: ev.actor_role || null,
        created_at: iso(ev.created_at),
      })),
      grns: grns.map((g: any) => ({
        id: g.id,
        grn_number: g.grn_number,
        delivery_challan_no: g.delivery_challan_no || null,
        received_date: iso(g.received_date),
        received_at: iso(g.received_at),
        exception_status: g.exception_status || "none",
        exception_reason: g.exception_reason || null,
      })),
      invoices: invoices.map((inv: any) => ({
        id: inv.id,
        invoice_number: inv.invoice_number,
        invoice_date: iso(inv.invoice_date),
        amount_paise: num(inv.amount_paise),
        status: inv.status,
        created_at: iso(inv.created_at),
      })),
      payments: payments.map((pay: any) => ({
        id: pay.id,
        payment_reference: pay.payment_reference,
        payment_mode: pay.payment_mode,
        amount_paise: num(pay.amount_paise),
        paid_at: iso(pay.paid_at),
      })),
      timeline,
    });
  }

  const total = records.length;
  const pagedRecords = records.slice(offset, offset + limit);
  const pagedOrders = orders.slice(offset, offset + limit);
  const pagedPoIds = new Set(pagedRecords.map((r) => r.po_id));
  const pagedEvents = events.filter((ev) => pagedPoIds.has(ev.po_id));

  return NextResponse.json({
    total,
    count: pagedRecords.length,
    orders: pagedOrders,
    records: pagedRecords,
    events: pagedEvents,
  });
}
