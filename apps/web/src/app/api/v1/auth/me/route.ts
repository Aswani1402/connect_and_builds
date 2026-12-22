import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, sqlOne } from "@/lib/neon";
import { getAuthUser, roleMatchesOrgType, verifyToken } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

/**
 * Returns the authenticated user's profile from the JWT token.
 * Used by frontend pages that need to refresh user data without re-logging in.
 *
 * POST /api/v1/auth/logout — no-op on server; token invalidation is client-side
 *   (token_version bump on the user record makes existing JWTs invalid).
 *   A real logout would POST here to bump token_version server-side.
 *
 * GET /api/v1/auth/me — returns current user from JWT, verifying:
 *   - Token signature
 *   - Token expiry
 *   - User still exists and is_active
 *   - token_version matches (supports logout invalidation)
 */
export async function POST(request: NextRequest) {
  // Server-side logout: bump token_version to invalidate all existing JWTs.
  // The frontend clears its localStorage token, making this a clean logout.
  try {
    if (!dbConfigured()) {
      return NextResponse.json({ detail: "Database not configured." }, { status: 503 });
    }
    const header = request.headers.get("authorization") || "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!token) {
      return NextResponse.json({ detail: "No token provided." }, { status: 401 });
    }
    const payload = verifyToken(token);
    if (!payload || !payload.sub) {
      return NextResponse.json({ detail: "Invalid token." }, { status: 401 });
    }
    // An already-revoked token must not invalidate newly issued sessions.
    const caller = await getAuthUser(request);
    if (!caller) return NextResponse.json({ detail: "Invalid or expired session." }, { status: 401 });
    const updated = await sqlOne(
      `UPDATE users SET token_version = COALESCE(token_version, 0) + 1, updated_at = now()
       WHERE id = $1 AND is_active = true AND COALESCE(token_version, 0) = $2
         AND role = $3 AND org_id = $4
         AND EXISTS (SELECT 1 FROM organizations o WHERE o.id = users.org_id AND o.is_active = true)
       RETURNING id`,
      [caller.id, Number(payload.tv || 0), caller.role, caller.org_id]
    );
    if (!updated) return NextResponse.json({ detail: "Session has already been invalidated." }, { status: 401 });
    return NextResponse.json({ ok: true, message: "Logged out successfully." });
  } catch (error: any) {
    if (error?.name === "SigningConfigError" || error?.message?.includes("signing secret")) {
      return NextResponse.json({ detail: "Server signing configuration error." }, { status: 500 });
    }
    return NextResponse.json({ detail: "Logout error." }, { status: 500 });
  }
}

export async function GET(request: NextRequest) {
  try {
    if (!dbConfigured()) {
      return NextResponse.json({ detail: "Database not configured." }, { status: 503 });
    }
    const header = request.headers.get("authorization") || "";
    const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
    if (!token) {
      return NextResponse.json({ detail: "Authentication required." }, { status: 401 });
    }
    const payload = verifyToken(token);
    if (!payload || !payload.sub) {
      return NextResponse.json({ detail: "Invalid or expired token." }, { status: 401 });
    }
    const user = await sqlOne<any>(
      `select u.id, u.email, u.full_name, u.role, u.org_id, u.token_version,
              o.name as org_name, o.org_type
       from users u join organizations o on o.id = u.org_id
       where u.id = $1 and u.is_active = true and o.is_active = true`,
      [payload.sub]
    );
    if (!user) {
      return NextResponse.json({ detail: "User not found or deactivated." }, { status: 404 });
    }
    if (!user.org_type || !roleMatchesOrgType(user.role, user.org_type)) {
      return NextResponse.json({ detail: "User not found or deactivated." }, { status: 404 });
    }
    if (payload.org_id !== undefined && String(payload.org_id) !== String(user.org_id)) {
      return NextResponse.json({ detail: "Invalid or expired token." }, { status: 401 });
    }
    if (payload.role !== undefined && String(payload.role) !== String(user.role)) {
      return NextResponse.json({ detail: "Invalid or expired token." }, { status: 401 });
    }
    // Verify token_version matches (supports logout invalidation).
    const claimVersion = Number(payload.tv || 0);
    const currentVersion = Number(user.token_version || 0);
    if (claimVersion !== currentVersion) {
      return NextResponse.json({ detail: "Session has been invalidated. Please log in again." }, { status: 401 });
    }
    return NextResponse.json({
      id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      org_id: user.org_id,
      org_name: user.org_name,
      org_type: user.org_type,
      token_version: currentVersion,
    });
  } catch (error: any) {
    if (error?.name === "SigningConfigError" || error?.message?.includes("signing secret")) {
      return NextResponse.json({ detail: "Server signing configuration error." }, { status: 500 });
    }
    return NextResponse.json({ detail: "Session error." }, { status: 500 });
  }
}
