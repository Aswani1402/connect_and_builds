import crypto from "crypto";
import { sqlOne } from "@/lib/neon";

const INSECURE_PLACEHOLDER_SECRETS = new Set([
  "nanjilbuilds_super_secure_secret_key_kanyakumari_2026",
  "changeme",
  "secret",
  "test-secret",
  "default-secret",
]);

export class SigningConfigError extends Error {
  status = 500;
  constructor(message = "Server signing secret is not configured.") {
    super(message);
    this.name = "SigningConfigError";
  }
}

function validateSecretValue(raw: string | undefined, label: string): string {
  const val = (raw || "").trim();
  if (!val || val.length < 16 || INSECURE_PLACEHOLDER_SECRETS.has(val)) {
    throw new SigningConfigError(`${label} is missing or invalid on the server.`);
  }
  return val;
}

export function getJwtSigningSecret(): string {
  const raw = process.env.JWT_SECRET_KEY || process.env.SECRET_KEY;
  return validateSecretValue(raw, "Session signing secret");
}

export function getVendorInviteSigningKey(): Buffer {
  const dedicated = (process.env.RFQ_INVITE_SECRET || "").trim();
  if (dedicated) {
    return Buffer.from(validateSecretValue(dedicated, "RFQ invite signing secret"), "utf8");
  }
  const baseSecret = getJwtSigningSecret();
  return crypto.createHmac("sha256", baseSecret).update("nanjilbuilds:rfq_vendor_invite:v1").digest();
}

const TOKEN_TTL_SECONDS = 60 * 60 * 24 * 7;
const MAX_TOKEN_LENGTH = 8192;

export interface SessionUser {
  id: string;
  email: string;
  full_name: string;
  role: string;
  org_id: string;
  org_type: string | null;
  org_name: string | null;
}

function b64url(input: Buffer | string): string {
  return Buffer.from(input).toString("base64url");
}

function signWithKey(data: string, key: string | Buffer): string {
  return crypto.createHmac("sha256", key).update(data).digest("base64url");
}

export function signToken(payload: Record<string, any>, ttlSeconds = TOKEN_TTL_SECONDS): string {
  const secret = getJwtSigningSecret();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const body = { ...payload, iat: now, exp: now + ttlSeconds };
  const segment = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}`;
  return `${segment}.${signWithKey(segment, secret)}`;
}

const VENDOR_INVITE_TTL_SECONDS = 60 * 60 * 24 * 30;

export interface VendorInviteClaims {
  rfq_id: string;
  vendor_id: string;
  invitation_id?: string;
  nonce?: string;
}

export function signVendorInviteToken(
  rfqId: string,
  vendorId: string,
  invitationId?: string,
  nonce?: string,
  expiresAtEpochSeconds?: number
): string {
  const key = getVendorInviteSigningKey();
  const now = Math.floor(Date.now() / 1000);
  const header = { alg: "HS256", typ: "JWT" };
  const requestedExp = Number(expiresAtEpochSeconds);
  const exp = Number.isFinite(requestedExp) && requestedExp > 0 ? Math.floor(requestedExp) : now + VENDOR_INVITE_TTL_SECONDS;
  const body: Record<string, any> = {
    kind: "vendor_invite",
    rfq_id: rfqId,
    vendor_id: vendorId,
    iat: now,
    exp,
  };
  if (invitationId && nonce) {
    body.invitation_id = invitationId;
    body.nonce = nonce;
  }
  const segment = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}`;
  return `${segment}.${signWithKey(segment, key)}`;
}

// A share link is a capability to start a NEW guest invitation, never a vendor identity.
export function signRfqShareToken(rfqId: string, orgId: string, expiresAtEpochSeconds?: number): string {
  const now = Math.floor(Date.now() / 1000);
  const exp = Number.isFinite(expiresAtEpochSeconds) && Number(expiresAtEpochSeconds) > now
    ? Math.ceil(Number(expiresAtEpochSeconds)) : now + 86400;
  const segment = `${b64url(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${b64url(JSON.stringify({
    kind: "rfq_share", rfq_id: rfqId, org_id: orgId, iat: now, exp,
  }))}`;
  return `${segment}.${signWithKey(segment, getVendorInviteSigningKey())}`;
}

export function verifyRfqShareToken(token: string, rfqId: string, orgId: string): { exp: number } | null {
  const p = verifySignedJwt(token, getVendorInviteSigningKey());
  if (!p || p.kind !== "rfq_share" || p.rfq_id !== rfqId || p.org_id !== orgId ||
      typeof p.exp !== "number" || !Number.isFinite(p.exp) || p.exp <= Date.now()/1000) return null;
  return { exp: p.exp };
}

function parseAllowedHeader(encoded: string): boolean {
  try {
    const header = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
    if (!header || typeof header !== "object" || Array.isArray(header)) return false;
    if (header.alg !== "HS256") return false;
    if (header.typ !== undefined && header.typ !== "JWT") return false;
    return true;
  } catch {
    return false;
  }
}

function verifySignedJwt(token: string, key: string | Buffer): Record<string, any> | null {
  const raw = String(token || "");
  if (!raw || raw.length > MAX_TOKEN_LENGTH) return null;
  const parts = raw.split(".");
  if (parts.length !== 3) return null;
  if (!parseAllowedHeader(parts[0])) return null;
  const segment = `${parts[0]}.${parts[1]}`;
  const expected = signWithKey(segment, key);
  const supplied = parts[2];
  if (expected.length !== supplied.length) return null;
  if (!crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(supplied))) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    return payload;
  } catch {
    return null;
  }
}

export function verifyVendorInviteToken(
  token: string,
  expectedRfqId?: string
): VendorInviteClaims | null {
  const key = getVendorInviteSigningKey();
  const payload = verifySignedJwt(token, key);
  if (!payload) return null;
  if (payload.kind !== "vendor_invite") return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
  if (Date.now() / 1000 > payload.exp) return null;
  if (!payload.rfq_id || !payload.vendor_id) return null;
  if (typeof payload.rfq_id !== "string" || typeof payload.vendor_id !== "string") return null;
  if (expectedRfqId && payload.rfq_id !== expectedRfqId) return null;
  const claims: VendorInviteClaims = {
    rfq_id: payload.rfq_id,
    vendor_id: payload.vendor_id,
  };
  if (payload.invitation_id) claims.invitation_id = String(payload.invitation_id);
  if (payload.nonce) claims.nonce = String(payload.nonce);
  return claims;
}

export function verifyToken(token: string): Record<string, any> | null {
  const secret = getJwtSigningSecret();
  const payload = verifySignedJwt(token, secret);
  if (!payload) return null;
  const now = Date.now() / 1000;
  if (typeof payload.sub !== "string" || !payload.sub.trim()) return null;
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp) || now > payload.exp) return null;
  if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat) || payload.iat > now + 60) return null;
  if (payload.tv !== undefined && (typeof payload.tv !== "number" || !Number.isInteger(payload.tv) || payload.tv < 0)) {
    return null;
  }
  if (payload.role !== undefined && typeof payload.role !== "string") return null;
  if (payload.org_id !== undefined && typeof payload.org_id !== "string") return null;
  return payload;
}

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const dk = crypto.pbkdf2Sync(password, salt, 600000, 32, "sha256").toString("hex");
  return `pbkdf2:sha256:600000$${salt}$${dk}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!stored) return false;
  if (stored.startsWith("pbkdf2:sha256:")) {
    const parts = stored.split("$");
    if (parts.length !== 3) return false;
    const salt = parts[1];
    const expected = parts[2];
    const dk = crypto.pbkdf2Sync(password, salt, 600000, 32, "sha256").toString("hex");
    if (dk.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(dk), Buffer.from(expected));
  }
  const legacy = crypto.createHash("sha256").update(password).digest("hex");
  if (legacy.length !== stored.length) return false;
  return crypto.timingSafeEqual(Buffer.from(legacy), Buffer.from(stored));
}

const BUILDER_ROLES = new Set(["buyer", "approver", "builder", "viewer"]);
const VENDOR_ROLES = new Set(["vendor", "vendor_admin"]);

export function isPlatformAdmin(user: Pick<SessionUser, "role" | "org_type">): boolean {
  return user.role === "admin" && user.org_type === "admin";
}

export function roleMatchesOrgType(role: unknown, orgType: unknown): boolean {
  if (role === "admin") return orgType === "admin";
  if (orgType === "builder") return BUILDER_ROLES.has(String(role));
  if (orgType === "vendor") return VENDOR_ROLES.has(String(role));
  return false;
}

export async function getAuthUser(request: Request): Promise<SessionUser | null> {
  const header = request.headers.get("authorization") || "";
  const token = header.toLowerCase().startsWith("bearer ") ? header.slice(7).trim() : "";
  if (!token) return null;
  let payload: Record<string, any> | null = null;
  try {
    payload = verifyToken(token);
  } catch {
    return null;
  }
  if (!payload || !payload.sub) return null;

  const row = await sqlOne<any>(
    `select u.id, u.email, u.full_name, u.role, u.org_id, u.token_version, o.org_type, o.name as org_name
     from users u join organizations o on o.id = u.org_id
     where u.id = $1 and u.is_active = true and o.is_active = true`,
    [payload.sub]
  );
  if (!row || !row.org_id || !row.org_type) return null;
  if (!roleMatchesOrgType(row.role, row.org_type)) return null;

  if (payload.org_id !== undefined && String(payload.org_id) !== String(row.org_id)) return null;
  if (payload.role !== undefined && String(payload.role) !== String(row.role)) return null;

  const claimVersion = Number(payload.tv || 0);
  const currentVersion = Number(row.token_version || 0);
  if (claimVersion !== currentVersion) return null;

  return {
    id: row.id,
    email: row.email,
    full_name: row.full_name,
    role: row.role,
    org_id: row.org_id,
    org_type: row.org_type || null,
    org_name: row.org_name || null,
  };
}

export function isBuilder(user: SessionUser): boolean {
  if (isPlatformAdmin(user)) return true;
  return user.org_type === "builder" && BUILDER_ROLES.has(user.role);
}

export function isVendor(user: SessionUser): boolean {
  return user.org_type === "vendor" && VENDOR_ROLES.has(user.role);
}
