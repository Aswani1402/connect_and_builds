import { NextRequest, NextResponse } from "next/server";
import { dbConfigured, newId, sql, sqlOne } from "@/lib/neon";
import crypto from "crypto";
import { getJwtSigningSecret, hashPassword, signToken } from "@/lib/server-auth";
import { readGoogleOAuthConfig } from "@/lib/google-oauth-config";

export const GOOGLE_STATE_COOKIE_NAME = "nb_google_oauth_state";
const GOOGLE_STATE_COOKIE = GOOGLE_STATE_COOKIE_NAME;
const GOOGLE_STATE_TTL_SECONDS = 10 * 60;

function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === "production" ||
    process.env.VERCEL_ENV === "production" ||
    String(process.env.VERCEL_TARGET_ENV || "").toLowerCase() === "production"
  );
}

function normalizeConfiguredOrigin(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const value = raw.trim();
  const candidate = /^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`;
  try {
    const url = new URL(candidate);
    if (!["http:", "https:"].includes(url.protocol)) return null;
    if (url.username || url.password) return null;
    if (isProductionRuntime() && url.protocol !== "https:") return null;
    return url.origin;
  } catch {
    return null;
  }
}

function explicitOrigin(): string | null {
  return (
    normalizeConfiguredOrigin(process.env.GOOGLE_OAUTH_ORIGIN) ||
    normalizeConfiguredOrigin(process.env.NEXT_PUBLIC_APP_URL) ||
    normalizeConfiguredOrigin(process.env.PUBLIC_APP_URL) ||
    normalizeConfiguredOrigin(process.env.NEXT_PUBLIC_SITE_URL) ||
    normalizeConfiguredOrigin(process.env.APP_URL)
  );
}

export class GoogleOAuthOriginError extends Error {
  code = "google_origin_unconfigured" as const;
}

export function resolveGoogleOAuthOrigin(request: NextRequest): string {
  const configured = explicitOrigin();
  if (configured) return configured;

  // Preview deployments resolve from the platform-provided deployment URL,
  // never from request headers, and never from the production origin unless
  // GOOGLE_OAUTH_ORIGIN is set explicitly. Local `vercel dev` reports
  // VERCEL_ENV=development and is treated as local development below.
  if (String(process.env.VERCEL_ENV || "").trim().toLowerCase() === "preview") {
    const preview = normalizeConfiguredOrigin(process.env.VERCEL_URL);
    if (preview) return preview;
    throw new GoogleOAuthOriginError(
      "Google sign-in origin could not be resolved for this preview deployment. Set GOOGLE_OAUTH_ORIGIN explicitly."
    );
  }

  // Never trust arbitrary forwarded-host headers. In production the only
  // fallback is the platform-provided production domain.
  if (isProductionRuntime()) {
    const production = normalizeConfiguredOrigin(process.env.VERCEL_PROJECT_PRODUCTION_URL);
    if (production) return production;
    throw new GoogleOAuthOriginError(
      "Google sign-in origin is not configured. Set GOOGLE_OAUTH_ORIGIN to the canonical production origin (https://…) and redeploy."
    );
  }

  const url = new URL(request.url);
  const hostname = url.hostname === "127.0.0.1" || url.hostname === "[::1]" ? "localhost" : url.hostname;
  return `${url.protocol}//${hostname}${url.port ? `:${url.port}` : ""}`;
}

export function getGoogleOAuthOrigin(request: NextRequest): string {
  return resolveGoogleOAuthOrigin(request);
}

export function tryGetGoogleOAuthOrigin(request: NextRequest): { origin: string } | { error: string } {
  try {
    return { origin: resolveGoogleOAuthOrigin(request) };
  } catch (error) {
    return {
      error:
        error instanceof GoogleOAuthOriginError
          ? error.message
          : "Google sign-in origin could not be resolved.",
    };
  }
}

function stateSigningKey(): Buffer {
  return crypto
    .createHmac("sha256", getJwtSigningSecret())
    .update("nanjilbuilds:google_oauth_state:v2")
    .digest();
}

function signGoogleState(payload: Record<string, any>): string {
  const segment = Buffer.from(JSON.stringify(payload)).toString("base64url");
  const signature = crypto.createHmac("sha256", stateSigningKey()).update(segment).digest("base64url");
  return `${segment}.${signature}`;
}

export type GoogleOAuthState = {
  role: "builder" | "vendor";
  next: string;
  nonce: string;
  exp: number;
};

export function sanitizeGoogleNextPath(raw: unknown): string {
  const value = String(raw || "").trim();
  if (!value || !value.startsWith("/") || value.startsWith("//") || value.startsWith("/\\")) return "";
  if (value.includes("\\") || /[\u0000-\u001f\u007f]/.test(value)) return "";
  try {
    const parsed = new URL(value, "https://connectandbuilds.invalid");
    if (parsed.origin !== "https://connectandbuilds.invalid") return "";
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch {
    return "";
  }
}

export function createGoogleOAuthState(role: "builder" | "vendor", nextRaw?: string | null): string {
  const now = Math.floor(Date.now() / 1000);
  return signGoogleState({
    kind: "google_oauth_state",
    role,
    next: sanitizeGoogleNextPath(nextRaw),
    nonce: crypto.randomBytes(24).toString("base64url"),
    iat: now,
    exp: now + GOOGLE_STATE_TTL_SECONDS,
  });
}

function parseStrictState(stateRaw: string, cookieState: string | null): GoogleOAuthState | null {
  if (!stateRaw || !cookieState) return null;
  const cookieBuf = Buffer.from(cookieState);
  const stateBuf = Buffer.from(stateRaw);
  if (cookieBuf.length !== stateBuf.length || !crypto.timingSafeEqual(cookieBuf, stateBuf)) return null;
  const parts = stateRaw.split(".");
  if (parts.length !== 2) return null;
  const [segment, signature] = parts;
  const expected = crypto.createHmac("sha256", stateSigningKey()).update(segment).digest("base64url");
  const expectedBuf = Buffer.from(expected);
  const suppliedBuf = Buffer.from(signature);
  if (expectedBuf.length !== suppliedBuf.length || !crypto.timingSafeEqual(expectedBuf, suppliedBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (payload.kind !== "google_oauth_state") return null;
    if (!payload.nonce || typeof payload.nonce !== "string") return null;
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || now > payload.exp) return null;
    if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > now + 60) return null;
    if (payload.exp - payload.iat > GOOGLE_STATE_TTL_SECONDS + 60) return null;
    if (payload.role !== "builder" && payload.role !== "vendor") return null;
    return {
      role: payload.role,
      next: sanitizeGoogleNextPath(payload.next),
      nonce: String(payload.nonce),
      exp: Number(payload.exp),
    };
  } catch {
    return null;
  }
}

export function verifyGoogleOAuthState(
  stateRaw: string | null,
  cookieState: string | null
): GoogleOAuthState | null {
  if (!stateRaw || !cookieState) return null;
  return parseStrictState(stateRaw, cookieState);
}

const AUTH_HANDOFF_TTL_SECONDS = 120;

function authHandoffKey(): Buffer {
  return crypto
    .createHmac("sha256", getJwtSigningSecret())
    .update("nanjilbuilds:auth_handoff:v1")
    .digest();
}

function encryptHandoffPayload(payload: Record<string, any>): string {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", authHandoffKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(Buffer.from(JSON.stringify(payload), "utf8")),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  return `${iv.toString("base64url")}.${tag.toString("base64url")}.${ciphertext.toString("base64url")}`;
}

function decryptHandoffPayload(value: string): Record<string, any> | null {
  try {
    const parts = String(value || "").split(".");
    if (parts.length !== 3) return null;
    const decipher = crypto.createDecipheriv(
      "aes-256-gcm",
      authHandoffKey(),
      Buffer.from(parts[0], "base64url")
    );
    decipher.setAuthTag(Buffer.from(parts[1], "base64url"));
    const plaintext = Buffer.concat([
      decipher.update(Buffer.from(parts[2], "base64url")),
      decipher.final(),
    ]).toString("utf8");
    const parsed = JSON.parse(plaintext);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function hashHandoffCode(code: string): string {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

export async function createAuthHandoff(payload: Record<string, any>): Promise<string> {
  const code = crypto.randomBytes(32).toString("base64url");
  const id = newId("aho");
  const ciphertext = encryptHandoffPayload(payload);
  await sql(
    `insert into auth_handoffs
       (id, code_hash, payload_ciphertext, expires_at, consumed_at, created_at, updated_at)
     values ($1, $2, $3, now() + ($4 || ' seconds')::interval, null, now(), now())`,
    [id, hashHandoffCode(code), ciphertext, String(AUTH_HANDOFF_TTL_SECONDS)]
  );
  return code;
}

export async function consumeAuthHandoff(codeRaw: unknown): Promise<Record<string, any> | null> {
  const code = String(codeRaw || "").trim();
  if (!/^[A-Za-z0-9_-]{32,200}$/.test(code)) return null;
  const row = await sqlOne<any>(
    `update auth_handoffs
        set consumed_at = now(), updated_at = now()
      where code_hash = $1 and consumed_at is null and expires_at > now()
      returning payload_ciphertext`,
    [hashHandoffCode(code)]
  );
  if (!row) return null;
  const payload = decryptHandoffPayload(String(row.payload_ciphertext || ""));
  if (!payload) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || payload.exp <= nowSec) return null;
  return payload;
}

export function googleStateCookieOptions(request: NextRequest) {
  const origin = getGoogleOAuthOrigin(request);
  const secure = origin.startsWith("https://") || isProductionRuntime();
  return {
    httpOnly: true,
    secure,
    sameSite: "lax" as const,
    path: "/api",
    maxAge: GOOGLE_STATE_TTL_SECONDS,
  };
}

export function clearGoogleStateCookie(response: NextResponse, request: NextRequest) {
  const options = googleStateCookieOptions(request);
  response.cookies.set(GOOGLE_STATE_COOKIE, "", { ...options, maxAge: 0, expires: new Date(0) });
  return response;
}

export function getGoogleRedirectUri(request: NextRequest): string {
  return `${getGoogleOAuthOrigin(request)}/api/auth/callback/google`;
}

function slugify(value: string): string {
  const base = value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return base || "org";
}

type GoogleCallbackStage =
  | "provider_error"
  | "state_verification"
  | "config"
  | "token_exchange"
  | "userinfo"
  | "database_lookup"
  | "database_create_user"
  | "role_validation"
  | "session_sign"
  | "session_handoff"
  | "unexpected";

function sanitizeProviderError(value: unknown): string {
  const text = String(value || "").trim().toLowerCase();
  return /^[a-z0-9_.-]{1,64}$/.test(text) ? text : "unknown";
}

function safeErrorName(error: unknown): string {
  const name = String((error as any)?.name || "Error").replace(/[^A-Za-z0-9_.-]/g, "").slice(0, 40);
  return name || "Error";
}

function databaseErrorDetails(error: any) {
  const code = String(error?.code || "");
  const failureKind = String(error?.failureKind || "");
  const message = String(error?.message || "");
  // Postgres names the missing column/relation in these messages. Log only the
  // whitelisted identifier and the safe "does not exist" sentence, never the
  // full message (which can echo bound values for other SQL errors).
  const columnMatch = message.match(
    /\bcolumn\s+(?:"([A-Za-z_][A-Za-z0-9_.]*)"|(?:(?:[A-Za-z_][A-Za-z0-9_]*\.)?([A-Za-z_][A-Za-z0-9_]*)))\s+does not exist/i
  );
  const relationMatch = message.match(/\brelation\s+"([A-Za-z_][A-Za-z0-9_.]*)"\s+does not exist/i);
  const column = columnMatch ? columnMatch[1] || columnMatch[2] : undefined;
  const schemaSentence = message.match(
    /\b(?:column|relation)\s+"?[A-Za-z_][A-Za-z0-9_.]*"?\s+does not exist/i
  );
  return {
    sql_code: /^[0-9A-Z]{5}$/.test(code) ? code : undefined,
    failure_kind: /^[a-z_]{1,32}$/.test(failureKind) ? failureKind : undefined,
    http_status: typeof error?.httpStatus === "number" ? error.httpStatus : undefined,
    column: /^[A-Za-z_][A-Za-z0-9_.]{0,63}$/.test(column || "") ? column : undefined,
    relation: relationMatch ? relationMatch[1] : undefined,
    schema_error: schemaSentence ? schemaSentence[0].slice(0, 120) : undefined,
    error_name: safeErrorName(error),
  };
}

function isSchemaMismatch(details: ReturnType<typeof databaseErrorDetails>): boolean {
  return details.sql_code === "42703" || details.sql_code === "42P01";
}

// Safe structured diagnostics: stage plus provider/SQL codes only. Never log
// emails, names, authorization codes, tokens or secrets.
function logGoogleCallbackFailure(stage: GoogleCallbackStage, details: Record<string, unknown> = {}) {
  const safe: Record<string, unknown> = { stage };
  for (const [key, value] of Object.entries(details)) {
    if (value === undefined || value === null || value === "") continue;
    safe[key] = value;
  }
  console.error(`[google-oauth-callback] ${JSON.stringify(safe)}`);
}

export async function handleGoogleCallback(request: NextRequest) {
  const url = new URL(request.url);
  const code = url.searchParams.get("code");
  const oauthError = url.searchParams.get("error");
  const originResolution = tryGetGoogleOAuthOrigin(request);
  if ("error" in originResolution) {
    return NextResponse.json(
      { configured: false, error: "google_origin_unconfigured", message: originResolution.error },
      { status: 503 }
    );
  }
  const origin = originResolution.origin;
  const redirectUri = getGoogleRedirectUri(request);
  const cookieState = request.cookies.get(GOOGLE_STATE_COOKIE)?.value || null;
  const verifiedState = verifyGoogleOAuthState(url.searchParams.get("state"), cookieState);
  const role = verifiedState?.role || "builder";
  const nextPath = verifiedState?.next || "";
  const authUrl = (errorCode: string, extra: Record<string, string> = {}) => {
    const params = new URLSearchParams({ error: errorCode });
    if (role === "vendor") params.set("role", "vendor");
    if (nextPath) params.set("next", nextPath);
    for (const [key, value] of Object.entries(extra)) params.set(key, value);
    return `${origin}/auth?${params.toString()}`;
  };
  const fail = (errorCode: string, extra?: Record<string, string>) =>
    clearGoogleStateCookie(NextResponse.redirect(authUrl(errorCode, extra)), request);

  try {
    if (!verifiedState) {
      logGoogleCallbackFailure("state_verification");
      return fail("google_state_invalid");
    }
    if (oauthError) {
      const providerError = sanitizeProviderError(oauthError);
      logGoogleCallbackFailure("provider_error", { provider_error: providerError });
      if (providerError === "access_denied") return fail("google_cancelled");
      if (providerError === "redirect_uri_mismatch") return fail("google_redirect_uri_mismatch");
      if (providerError === "invalid_client") return fail("google_client_rejected");
      return fail("google_failed");
    }

    const googleConfig = readGoogleOAuthConfig();
    const clientId = googleConfig.clientId;
    const clientSecret = googleConfig.clientSecret;

    if (!code || code.length > 2048 || !googleConfig.configured || !clientId || !clientSecret) {
      logGoogleCallbackFailure("config", {
        missing_variables: googleConfig.missingVariables.join(",") || undefined,
        has_code: Boolean(code),
      });
      return fail("google_unavailable");
    }

    let tokenData: any = null;
    try {
      const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          code,
          client_id: clientId,
          client_secret: clientSecret,
          redirect_uri: redirectUri,
          grant_type: "authorization_code",
        }).toString(),
      });
      tokenData = await tokenRes.json().catch(() => ({}));
      if (!tokenRes.ok || !tokenData?.access_token) {
        const providerError = sanitizeProviderError(tokenData?.error);
        logGoogleCallbackFailure("token_exchange", {
          result: "rejected",
          http_status: tokenRes.status,
          provider_error: providerError,
        });
        if (providerError === "invalid_client") return fail("google_client_rejected");
        if (providerError === "redirect_uri_mismatch") return fail("google_redirect_uri_mismatch");
        return fail("google_token");
      }
    } catch (error) {
      logGoogleCallbackFailure("token_exchange", { result: "exception", error_name: safeErrorName(error) });
      return fail("google_token");
    }

    let profile: any = null;
    try {
      const profileRes = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
        headers: { Authorization: `Bearer ${tokenData.access_token}` },
      });
      profile = await profileRes.json().catch(() => ({}));
      const profileEmail = String(profile?.email || "").toLowerCase();
      if (!profileRes.ok || !profileEmail) {
        logGoogleCallbackFailure("userinfo", {
          result: profileRes.ok ? "missing_email" : "rejected",
          http_status: profileRes.status,
        });
        return fail("google_profile");
      }
      if (profile?.email_verified !== true) {
        logGoogleCallbackFailure("userinfo", { result: "email_unverified", http_status: profileRes.status });
        return fail("google_email_unverified");
      }
    } catch (error) {
      logGoogleCallbackFailure("userinfo", { result: "exception", error_name: safeErrorName(error) });
      return fail("google_profile");
    }

    const email = String(profile.email || "").toLowerCase();
    let user: any = null;

    if (!dbConfigured()) {
      logGoogleCallbackFailure("database_lookup", { result: "not_configured" });
      return fail("google_database_unavailable");
    }

    try {
      user = await sqlOne<any>(
        `select u.id, u.email, u.full_name, u.role, u.org_id, u.token_version, o.name as org_name, o.org_type
         from users u join organizations o on o.id = u.org_id
         where lower(u.email) = $1 and u.is_active = true and o.is_active = true`,
        [email]
      );
    } catch (error) {
      const details = databaseErrorDetails(error);
      logGoogleCallbackFailure("database_lookup", { result: "failed", ...details });
      if (isSchemaMismatch(details)) return fail("google_database_schema");
      return fail("google_database_error");
    }

    if (!user) {
      try {
        const orgId = newId("org");
        const userId = newId("usr");
        const fullName = String(profile.name || email.split("@")[0]);
        const newRole = role === "vendor" ? "vendor_admin" : "buyer";
        const orgName = `${fullName} ${role === "vendor" ? "Vendor Group" : "Builder Group"}`;
        const slug = `${slugify(fullName)}-${orgId.slice(-6).toLowerCase()}`;

        await sql(
          `insert into organizations (id, name, slug, org_type, is_active, created_at, updated_at)
           values ($1, $2, $3, $4, true, now(), now())`,
          [orgId, orgName, slug, role]
        );
        await sql(
          `insert into users (id, org_id, email, phone, hashed_password, full_name, role, is_active, is_verified, token_version, created_at, updated_at)
           values ($1, $2, $3, null, $4, $5, $6, true, true, 0, now(), now())`,
          [userId, orgId, email, hashPassword(newId("gp")), fullName, newRole]
        );

        user = {
          id: userId,
          email,
          full_name: fullName,
          role: newRole,
          org_id: orgId,
          org_name: orgName,
          org_type: role,
        };
      } catch (error) {
        const details = databaseErrorDetails(error);
        logGoogleCallbackFailure("database_create_user", { result: "failed", ...details });
        if (details.sql_code === "23505") return fail("google_account_conflict");
        if (isSchemaMismatch(details)) return fail("google_database_schema");
        return fail("google_database_error");
      }
    } else {
      // The browser-selected role must match the account that already exists.
      // It never converts or re-roles an account; a mismatch is reported back
      // so the user can pick the correct role or account.
      if (user.role === "admin") {
        logGoogleCallbackFailure("role_validation", { result: "admin_restricted" });
        return fail("google_admin_restricted");
      }
      const validVendor = user.org_type === "vendor" && (user.role === "vendor" || user.role === "vendor_admin");
      const validBuilder =
        user.org_type === "builder" &&
        ["buyer", "approver", "builder", "viewer"].includes(String(user.role || ""));
      const registeredRole = validVendor ? "vendor" : "builder";
      if (!validVendor && !validBuilder) {
        logGoogleCallbackFailure("role_validation", { result: "invalid_role_org" });
        return fail("google_role_mismatch", { registered: registeredRole });
      }
      if (role !== registeredRole) {
        logGoogleCallbackFailure("role_validation", {
          result: "mismatch",
          requested_role: role,
          registered_role: registeredRole,
        });
        return fail("google_role_mismatch", { registered: registeredRole, role: registeredRole });
      }
    }

    let token: string;
    try {
      token = signToken({ sub: user.id, role: user.role, org_id: user.org_id, email: user.email, tv: Number(user.token_version || 0) });
    } catch (error) {
      logGoogleCallbackFailure("session_sign", { error_name: safeErrorName(error) });
      return fail("google_session_error");
    }

    let handoffCode: string;
    try {
      handoffCode = await createAuthHandoff({
        access_token: token,
        token_type: "bearer",
        user_id: user.id,
        email: user.email,
        full_name: user.full_name,
        role: user.role,
        org_id: user.org_id,
        org_name: user.org_name,
        org_type: user.org_type,
        exp: Math.floor(Date.now() / 1000) + AUTH_HANDOFF_TTL_SECONDS,
      });
    } catch (error) {
      logGoogleCallbackFailure("session_handoff", { error_name: safeErrorName(error) });
      return fail("google_session_error");
    }

    const nextQuery = nextPath ? `&next=${encodeURIComponent(nextPath)}` : "";
    return clearGoogleStateCookie(
      NextResponse.redirect(`${origin}/auth/complete?code=${encodeURIComponent(handoffCode)}${nextQuery}`),
      request
    );
  } catch (error) {
    logGoogleCallbackFailure("unexpected", { error_name: safeErrorName(error) });
    return fail("google_failed");
  }
}
