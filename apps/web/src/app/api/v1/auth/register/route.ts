import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, newId, sql, sqlOne } from "@/lib/neon";
import { hashPassword, signToken } from "@/lib/server-auth";
import {
  AuthOtpError,
  consumeAuthOtpProof,
  isValidAuthPhone,
  normalizeAuthPhone,
  verifyAuthOtp,
  verifyAuthOtpProof,
} from "@/lib/auth-otp";

export const dynamic = "force-dynamic";

function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base || "org";
}

export async function POST(request: NextRequest) {
  try {
    const body = await request.json().catch(() => ({} as any));
    if (body.role === "admin" || body.org_type === "admin") {
      return NextResponse.json(
        { detail: "Public admin registration is not permitted. Admin accounts must be securely provisioned." },
        { status: 403 }
      );
    }

    const email = String(body.email || "").trim().toLowerCase();
    const fullName = String(body.full_name || "").trim();
    const password = String(body.password || "");
    const phone = normalizeAuthPhone(body.phone);
    const orgType = body.org_type === "vendor" ? "vendor" : "builder";
    const requestedOrgName = String(body.business_name || body.org_name || "").trim();
    const address = body.address ? String(body.address).trim() : null;
    const town = String(body.town || "").trim() || "Not specified";
    const pincode = String(body.pincode || "").trim();
    const district = String(body.district || "").trim();
    const state = String(body.state || "").trim();
    const productsSummary = body.products_summary ? String(body.products_summary).trim() : null;
    const whatsappOptIn = Boolean(body.whatsapp_opt_in);

    if (!email || !fullName) {
      return NextResponse.json({ detail: "Email and full name are required." }, { status: 400 });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return NextResponse.json({ detail: "Please enter a valid email address." }, { status: 400 });
    }
    if (password.length < 8) {
      return NextResponse.json({ detail: "Password must be at least 8 characters." }, { status: 400 });
    }
    if (!isValidAuthPhone(phone)) {
      return NextResponse.json(
        { detail: "A verified mobile number is required for registration." },
        { status: 400 }
      );
    }
    if (!dbConfigured()) {
      return NextResponse.json(
        {
          detail:
            "Server database is not configured. Add DATABASE_URL (your Neon Postgres connection string) to the deployment environment.",
        },
        { status: 503 }
      );
    }

    let proof = body.otp_proof || body.otp_token || "";
    if (!proof && body.otp_code) {
      let verified: Record<string, any> | null = null;
      try {
        verified = await verifyAuthOtp({ phoneRaw: phone, code: body.otp_code, purpose: "registration" });
      } catch (error) {
        if (error instanceof AuthOtpError) {
          try {
            verified = await verifyAuthOtp({
              phoneRaw: phone,
              code: body.otp_code,
              purpose: "phone_verification",
            });
          } catch {
            verified = null;
          }
        }
      }
      proof = verified?.otp_proof || "";
    }
    if (!verifyAuthOtpProof(proof, phone)) {
      return NextResponse.json(
        { detail: "Phone verification is required before registration." },
        { status: 400 }
      );
    }

    const existing = await sqlOne<any>(`select id from users where lower(email) = $1`, [email]);
    if (existing) {
      return NextResponse.json(
        { detail: "Unable to complete registration with these details. Please sign in or try a different email." },
        { status: 400 }
      );
    }

    await consumeAuthOtpProof(proof, phone);

    const orgId = newId("org");
    const userId = newId("usr");
    const role = orgType === "vendor" ? "vendor_admin" : "buyer";
    const orgName =
      requestedOrgName || `${fullName}'s ${orgType === "vendor" ? "Vendor Group" : "Builder Group"}`;
    const slug = `${slugify(orgName)}-${orgId.slice(-8).toLowerCase()}`;

    if (orgType === "vendor") {
      const dupVendor = await sqlOne<any>(
        `select id from vendors where lower(name) = lower($1) and phone = $2 and org_id is not null`,
        [orgName, phone]
      );
      if (dupVendor) {
        return NextResponse.json(
          { detail: "A supplier account with this business name and phone already exists." },
          { status: 409 }
        );
      }
    }

    await sql(
      `insert into organizations (id, name, slug, org_type, is_active, created_at, updated_at)
       values ($1, $2, $3, $4, true, now(), now())`,
      [orgId, orgName, slug, orgType]
    );

    await sql(
      `insert into users (id, org_id, email, phone, hashed_password, full_name, role, is_active, is_verified, token_version, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, true, $8, 0, now(), now())`,
      [userId, orgId, email, phone, hashPassword(password), fullName, role, orgType !== "vendor"]
    );

    let vendorId: string | null = null;
    if (orgType === "vendor") {
      vendorId = newId("vnd");
      await sql(
        `insert into vendors (
           id, org_id, name, phone, contact_person, address, town, pincode,
           district, state, products_summary, is_verified, verification_status,
           whatsapp_opt_in, is_active, is_public_directory, lead_origin,
           claimed_by_user_id, claimed_at, created_at, updated_at
         ) values (
           $1, $2, $3, $4, $5, $6, $7, $8,
           $12, $13, $9, false, 'pending',
           $10, true, false, 'self_registered',
           $11, now(), now(), now()
         )`,
        [
          vendorId,
          orgId,
          orgName,
          phone,
          fullName,
          address,
          town,
          pincode,
          productsSummary,
          whatsappOptIn,
          userId,
          district,
          state,
        ]
      );

      await sql(
        `insert into vendor_verifications (
           id, vendor_id, status, document_type, requested_by, reviewer_notes, created_at, updated_at
         ) values ($1, $2, 'pending', 'registration_onboarding', $3, $4, now(), now())`,
        [
          newId("vvr"),
          vendorId,
          userId,
          "Submitted during vendor registration; awaiting admin approval.",
        ]
      );
    }

    const token = signToken({ sub: userId, role, org_id: orgId, email, tv: 0 });

    return NextResponse.json({
      access_token: token,
      token_type: "bearer",
      user_id: userId,
      email,
      full_name: fullName,
      role,
      org_id: orgId,
      org_name: orgName,
      org_type: orgType,
      vendor_id: vendorId,
    });
  } catch (error: any) {
    if (error instanceof AuthOtpError) {
      return NextResponse.json({ detail: error.message }, { status: error.status });
    }
    return NextResponse.json(
      { detail: "Registration could not be completed. Please try again." },
      { status: 500 }
    );
  }
}
