import crypto from "crypto";
import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, sqlOne } from "@/lib/neon";
import { hashPassword, verifyPassword, verifyToken } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 5;
const failures = new Map<string, number[]>();

function json(body: Record<string, unknown>, status = 200) {
  return NextResponse.json(body, { status, headers: { "Cache-Control": "no-store" } });
}

function recentFailures(id: string) {
  const now = Date.now();
  const recent = (failures.get(id) || []).filter((t) => now - t < WINDOW_MS);
  if (recent.length) failures.set(id, recent);
  else failures.delete(id);
  return recent;
}

/** Admin-only, self-service security action; never accepts a target user ID. */
export async function POST(request: NextRequest) {
  try {
    if (!dbConfigured()) return json({ detail: "Database not configured." }, 503);
    const header = request.headers.get("authorization") || "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!token) return json({ detail: "Authentication required." }, 401);
    const claims = verifyToken(token);
    if (!claims || typeof claims.org_id !== "string" || !Number.isInteger(claims.tv)) {
      return json({ detail: "Invalid or expired session. Sign in again." }, 401);
    }
    if (claims.role !== "admin") return json({ detail: "Administrator access required." }, 403);

    const row = await sqlOne<any>(
      "select u.id, u.org_id, u.hashed_password, u.token_version from users u join organizations o on o.id = u.org_id where u.id = $1 and u.org_id = $2 and u.role = 'admin' and o.org_type = 'admin' and u.is_active = true and o.is_active = true and coalesce(u.token_version, 0) = $3",
      [claims.sub, claims.org_id, claims.tv]
    );
    if (!row) return json({ detail: "Invalid or expired session. Sign in again." }, 401);

    const body = await request.json().catch(() => null);
    if (!body || !["change_password", "revoke_sessions"].includes(body.action)) {
      return json({ detail: "Unsupported security action." }, 400);
    }
    if (typeof body.current_password !== "string" || !body.current_password || body.current_password.length > 1024) {
      return json({ detail: "Enter your current password." }, 400);
    }
    const recent = recentFailures(row.id);
    if (recent.length >= MAX_FAILURES) {
      return json({ detail: "Too many incorrect passwords. Try again later." }, 429);
    }
    if (!verifyPassword(body.current_password, row.hashed_password)) {
      failures.set(row.id, [...recent, Date.now()]);
      return json({ detail: "Current password is incorrect." }, 400);
    }
    failures.delete(row.id);

    let nextHash: string | null = null;
    let auditAction = "ADMIN_SESSIONS_REVOKED";
    if (body.action === "change_password") {
      const next = body.new_password;
      if (typeof next !== "string" || next.length < 12 || next.length > 128) {
        return json({ detail: "New password must be 12–128 characters long." }, 400);
      }
      if (next === body.current_password) {
        return json({ detail: "Use a different password." }, 400);
      }
      nextHash = hashPassword(next);
      auditAction = "ADMIN_PASSWORD_CHANGED";
    }
    // The credential mutation and audit event are committed together. The
    // version/hash predicates prevent concurrent or already-invalid sessions
    // from overwriting credentials or revoking newly issued sessions.
    const auditId = "aud_" + crypto.randomBytes(14).toString("hex");
    const updated = await sqlOne<any>(
      `with updated as (
         update users u
         set hashed_password = coalesce($6::text, u.hashed_password),
             token_version = coalesce(u.token_version, 0) + 1, updated_at = now()
         where u.id = $1 and u.org_id = $2 and u.role = 'admin' and u.is_active = true
           and coalesce(u.token_version, 0) = $3 and u.hashed_password = $4
           and exists (select 1 from organizations o where o.id = u.org_id and o.org_type = 'admin' and o.is_active = true)
         returning id, org_id
       ), logged as (
         insert into audit_logs (id, org_id, user_id, action, entity_type, entity_id, details, created_at)
         select $5, org_id, id, $7, 'user', id, '{}', now() from updated
         returning id
       )
       select updated.id from updated cross join logged`,
      [row.id, row.org_id, claims.tv, row.hashed_password, auditId, nextHash, auditAction]
    );
    if (!updated) return json({ detail: "Session was invalidated. Sign in again." }, 401);
    return json({ ok: true, message: "All sessions were signed out. Please sign in again." });
  } catch {
    return json({ detail: "Unable to complete the security action." }, 500);
  }
}
