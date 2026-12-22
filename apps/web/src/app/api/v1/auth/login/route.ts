import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, sqlOne } from "@/lib/neon";
import { roleMatchesOrgType, signToken, verifyPassword } from "@/lib/server-auth";

export const dynamic = "force-dynamic";

// In-process failure throttle (per server instance). Defence-in-depth, not a replacement
// for an edge/WAF rate limit.
const WINDOW_MS = 15 * 60 * 1000;
const MAX_FAILURES = 8;
const failures = new Map<string, number[]>();

function clientKey(request: NextRequest, email: string): string {
  const forwarded = request.headers.get("x-forwarded-for") || "";
  const ip = forwarded.split(",")[0].trim() || request.headers.get("x-real-ip") || "unknown";
  return `${ip}:${email.toLowerCase()}`;
}

function isThrottled(key: string): boolean {
  const now = Date.now();
  const recent = (failures.get(key) || []).filter((t) => now - t < WINDOW_MS);
  failures.set(key, recent);
  return recent.length >= MAX_FAILURES;
}

function recordFailure(key: string) {
  const now = Date.now();
  const recent = (failures.get(key) || []).filter((t) => now - t < WINDOW_MS);
  recent.push(now);
  failures.set(key, recent);
}

export async function POST(request: NextRequest) {
  try {
    let username = "";
    let password = "";

    const contentType = request.headers.get("content-type") || "";
    if (contentType.includes("application/x-www-form-urlencoded")) {
      const form = await request.formData();
      username = String(form.get("username") || "");
      password = String(form.get("password") || "");
    } else {
      const body = await request.json().catch(() => ({} as any));
      username = body.username || body.email || "";
      password = body.password || "";
    }

    const email = String(username).trim().toLowerCase();

    if (!email || !password) {
      return NextResponse.json({ detail: "Email and password are required." }, { status: 400 });
    }

    // The account identifier on this platform is the email address. A bare
    // username (e.g. "admin") is not a registered identifier; sending it to the
    // lookup would only produce a generic "incorrect email or password" and
    // mislead legitimate users. Return a precise, safe message as a 401 so
    // authentication failures stay indistinguishable (anti-enumeration).
    const emailRe = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRe.test(email)) {
      return NextResponse.json(
        { detail: "Sign in with your registered email address (e.g. name@company.com). A bare username is not recognised." },
        { status: 401 }
      );
    }

    const throttleKey = clientKey(request, email);
    if (isThrottled(throttleKey)) {
      return NextResponse.json(
        { detail: "Too many failed sign-in attempts. Please try again later." },
        { status: 429 }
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

    const user = await sqlOne<any>(
      `select u.id, u.email, u.full_name, u.role, u.org_id, u.hashed_password, u.token_version,
              o.name as org_name, o.org_type
       from users u join organizations o on o.id = u.org_id
       where lower(u.email) = $1 and u.is_active = true and o.is_active = true`,
      [email]
    );

    if (!user || !verifyPassword(password, user.hashed_password)) {
      recordFailure(throttleKey);
      return NextResponse.json({ detail: "Incorrect email or password." }, { status: 401 });
    }
    if (!roleMatchesOrgType(user.role, user.org_type)) {
      recordFailure(throttleKey);
      return NextResponse.json({ detail: "Incorrect email or password." }, { status: 401 });
    }

    failures.delete(throttleKey);

    const token = signToken({
      sub: user.id,
      role: user.role,
      org_id: user.org_id,
      email: user.email,
      tv: Number(user.token_version || 0),
    });

    return NextResponse.json({
      access_token: token,
      token_type: "bearer",
      user_id: user.id,
      email: user.email,
      full_name: user.full_name,
      role: user.role,
      org_id: user.org_id,
      org_name: user.org_name,
      org_type: user.org_type,
    });
  } catch (error: any) {
    if (error?.name === "SigningConfigError" || error?.message?.includes("signing secret")) {
      return NextResponse.json({ detail: "Server signing configuration error." }, { status: 500 });
    }
    return NextResponse.json({ detail: "Authentication error" }, { status: 500 });
  }
}
