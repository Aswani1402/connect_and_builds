import { sql, sqlOne, newId, num, iso } from "@/lib/neon";
import { isPlatformAdmin, type SessionUser } from "@/lib/server-auth";
import { WorkflowError } from "@/lib/catalogue-workflow";

// These are platform-wide admin views, not builder-organization views.
function requireAdmin(user: SessionUser): void {
  if (!isPlatformAdmin(user)) throw new WorkflowError(403, "Administrator access required");
}

function fail(status: number, detail: string): never {
  throw new WorkflowError(status, detail);
}

function limitFor(req: Request): number {
  const raw = new URL(req.url).searchParams.get("limit");
  const limit = raw === null ? 100 : Number(raw);
  if (!Number.isInteger(limit) || limit < 1 || limit > 500) fail(422, "limit must be an integer from 1 to 500");
  return limit;
}

const requirementSelect = `select r.id, coalesce(r.requirement_code, r.id) as requirement_code,
  r.title, r.instructions as description, r.status, r.org_id, o.name as org_name,
  r.project_id, r.delivery_address, r.delivery_date::text as delivery_date, r.created_at, r.contact_name, r.contact_phone
  from requirements r left join organizations o on o.id = r.org_id`;

function requirementRecord(row: any) {
  return { ...row, created_at: iso(row.created_at), delivery_date: row.delivery_date ? iso(row.delivery_date)?.slice(0, 10) : null };
}

export async function adminListRequirements(user: SessionUser, req: Request) {
  requireAdmin(user);
  const rows = await sql<any>(requirementSelect + " order by r.created_at desc, r.id desc limit $1", [limitFor(req)]);
  return Response.json({ requirements: rows.map(requirementRecord) });
}

export async function adminRequirementDetail(user: SessionUser, requirementId: string) {
  requireAdmin(user);
  const row = await sqlOne<any>(requirementSelect + ` where r.id = $1::text or r.requirement_code = $1::text
    order by (r.id = $1::text) desc limit 1`, [requirementId]);
  if (!row) fail(404, "Requirement not found");
  return Response.json(requirementRecord(row));
}

const notReviewable = ["matched_unique_preserve_id", "mapped"];
const terminal = [...notReviewable, "approved", "rejected"];
const queuePredicate = "mapping_status not in ('matched_unique_preserve_id', 'mapped', 'approved', 'rejected')";

export async function adminCatalogueReview(user: SessionUser, req: Request) {
  requireAdmin(user);
  const limit = limitFor(req);
  const [counts, byType, byStatus, items] = await Promise.all([
    sqlOne<any>(`select
      (select count(*) from materials)::int as materials,
      (select count(*) from materials where is_active = true)::int as active_materials,
      (select count(*) from material_categories)::int as categories,
      (select count(*) from material_subcategories)::int as subcategories,
      (select count(*) from material_aliases)::int as material_aliases,
      (select count(*) from catalogue_brands)::int as brands_total,
      (select count(*) from catalogue_brands where lower(verification_status) = 'needs verification')::int as brands_needs_verification,
      (select count(*) from catalogue_products)::int as products_total,
      (select count(*) from catalogue_products where lower(verification_status) = 'needs verification')::int as products_needs_verification,
      (select count(*) from catalogue_product_variants)::int as product_variants_total,
      (select count(*) from catalogue_orderable_variants)::int as orderable_variants_total,
      (select count(*) from catalogue_orderable_variants where is_orderable = true)::int as orderable_variants_orderable,
      (select count(*) from catalogue_source_mappings)::int as source_mappings_total,
      (select count(*) from catalogue_source_mappings where ${queuePredicate})::int as review_queue_total,
      (select count(*) from catalogue_source_mappings where mapping_status = 'approved')::int as approved_review_mappings,
      (select count(*) from catalogue_source_mappings where mapping_status = 'rejected')::int as rejected_review_mappings`),
    sql<any>(`select source_record_type as key, count(*)::int as count from catalogue_source_mappings
      where ${queuePredicate} group by source_record_type`),
    sql<any>(`select mapping_status as key, count(*)::int as count from catalogue_source_mappings
      where ${queuePredicate} group by mapping_status`),
    sql<any>(`select id, source_record_type, source_record_key, canonical_entity_type, canonical_entity_id,
      mapping_status, notes, updated_at from catalogue_source_mappings
      where ${queuePredicate} order by source_record_type, source_record_key, id limit $1`, [limit]),
  ]);
  const numericRecord = (rows: any[]) => Object.fromEntries(rows.map((row) => [row.key, num(row.count)]));
  return Response.json({
    counts: Object.fromEntries(Object.entries(counts || {}).map(([key, value]) => [key, num(value)])),
    review_counts_by_type: numericRecord(byType),
    review_counts_by_status: numericRecord(byStatus),
    review_items: items.map((row) => ({ ...row, updated_at: iso(row.updated_at) })),
    limit,
  });
}

export async function adminTransitionCatalogueReview(user: SessionUser, mappingId: string, body: any) {
  requireAdmin(user);
  const action = typeof body?.action === "string" ? body.action.trim().toLowerCase() : "";
  if (!["approve", "reject", "request_verification"].includes(action)) {
    fail(400, "Action must be approve, reject, or request_verification");
  }
  if (body?.reason != null && typeof body.reason !== "string") fail(400, "Reason must be text");
  const reason = body?.reason?.trim() || null;
  if (action !== "approve" && !reason) fail(400, "A reason is required for rejection or verification requests");

  const mapping = await sqlOne<any>(`select id, source_record_type, canonical_entity_id, mapping_status, notes, updated_at::text as updated_at_version
    from catalogue_source_mappings where id = $1`, [mappingId]);
  if (!mapping) fail(404, "Catalogue review record not found");
  if (notReviewable.includes(mapping.mapping_status)) fail(400, "Matched source mappings are not review-queue records");
  if (terminal.includes(mapping.mapping_status)) fail(409, `Review record is already ${mapping.mapping_status}`);

  let notes: any;
  try {
    notes = mapping.notes ? JSON.parse(mapping.notes) : {};
    if (!notes || typeof notes !== "object" || Array.isArray(notes)) notes = { raw_notes: mapping.notes };
  } catch {
    notes = { raw_notes: mapping.notes };
  }

  let aliasName: string | null = null;
  let locale: string | null = null;
  if (action === "approve") {
    if (mapping.source_record_type !== "material_alias_candidate") {
      fail(400, "Approve is enabled only for resolved material alias candidates. Brand, product, manufacturer and variant evidence requires primary-source verification; reject or request verification instead.");
    }
    if (!String(mapping.canonical_entity_id || "").startsWith("mat_")) {
      fail(400, "Alias candidate is not linked to an existing material; resolve the material mapping before approval");
    }
    aliasName = typeof notes.alias_name === "string" ? notes.alias_name.trim() : "";
    if (!aliasName || aliasName.length > 255) fail(400, "Alias evidence is missing a valid alias_name");
    locale = typeof notes.locale === "string" ? notes.locale.trim() || "en" : "en";
    if (locale.length > 16) fail(400, "Alias evidence has an invalid locale");
    if (!await sqlOne("select id from materials where id = $1", [mapping.canonical_entity_id])) {
      fail(404, "Linked material not found");
    }
  }

  const nextStatus = action === "approve" ? "approved" : action === "reject" ? "rejected" : "needs_verification";
  const auditAction = action === "approve" ? "CATALOGUE_REVIEW_APPROVED" : action === "reject" ? "CATALOGUE_REVIEW_REJECTED" : "CATALOGUE_REVIEW_REQUESTED_VERIFICATION";
  const reviewedAt = new Date().toISOString();
  notes.admin_review = { action, reason, by: user.id, at: reviewedAt };
  const details = {
    source_record_type: mapping.source_record_type, canonical_entity_id: mapping.canonical_entity_id,
    ...(aliasName ? { alias_name: aliasName } : {}), reason,
  };

  // A single PostgreSQL statement commits mapping, optional alias and audit together.
  // The optimistic compare guards against stale/concurrent reviews without a
  // transaction-spanning HTTP lock; inserted alias/audit rows depend on updated.
  const updated = await sqlOne<any>(`with updated as (
    update catalogue_source_mappings set mapping_status = $2::text, notes = $3::text, updated_at = now()
      where id = $1::text and mapping_status = $4::text and notes is not distinct from $5::text
        and updated_at::text = $6::text and canonical_entity_id = $7::text
        and source_record_type = $8::text
        and ${queuePredicate}
        and ($2::text <> 'approved' or exists (select 1 from materials where id = $7::text))
      returning id, source_record_type, canonical_entity_id, mapping_status, updated_at
  ), added_alias as (
    insert into material_aliases (id, material_id, alias_name, locale, created_at, updated_at)
      select $9::text, u.canonical_entity_id, $10::text, $11::text, now(), now() from updated u
      where u.mapping_status = 'approved' and not exists (
        select 1 from material_aliases a where a.material_id = u.canonical_entity_id and lower(a.alias_name) = lower($10::text)
      )
      on conflict (material_id, alias_name) do nothing returning id
  ), logged as (
    insert into audit_logs (id, org_id, user_id, action, entity_type, entity_id, details, ip_address, created_at)
      select $12, $13, $14, $15, 'catalogue_source_mapping', u.id, $16, 'server', now() from updated u returning id
  )
  select u.* from updated u cross join logged`,
    [mapping.id, nextStatus, JSON.stringify(notes), mapping.mapping_status, mapping.notes ?? null,
      mapping.updated_at_version, mapping.canonical_entity_id, mapping.source_record_type, newId("mal"), aliasName, locale,
      newId("aud"), user.org_id, user.id, auditAction, JSON.stringify(details)]);
  if (!updated) fail(409, "Catalogue review record changed. Refresh before reviewing again.");
  return Response.json({
    status: "success", id: updated.id, source_record_type: updated.source_record_type,
    canonical_entity_id: updated.canonical_entity_id, mapping_status: updated.mapping_status,
    reviewed_by: user.id, reviewed_at: reviewedAt,
  });
}
