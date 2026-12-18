import crypto from "crypto";
import { dbConfigured, newId, num, sql, sqlOne } from "@/lib/neon";
import { getJwtSigningSecret } from "@/lib/server-auth";

export const AUTH_OTP_PURPOSE_REGISTRATION = "registration";
export const AUTH_OTP_TTL_MINUTES = 10;
export const AUTH_OTP_MAX_ATTEMPTS = 5;
export const AUTH_OTP_RATE_WINDOW_SECONDS = 900;
export const AUTH_OTP_RATE_MAX_SENDS = 5;
export const AUTH_OTP_RESEND_COOLDOWN_SECONDS = 5;
const AUTH_OTP_PROOF_TTL_SECONDS = 300;

export class AuthOtpError extends Error {
  status: number;
  remainingAttempts?: number;
  constructor(message: string, status = 400, remainingAttempts?: number) {
    super(message);
    this.name = "AuthOtpError";
    this.status = status;
    this.remainingAttempts = remainingAttempts;
  }
}

export function isProductionRuntime(): boolean {
  const raw = String(
    process.env.ENVIRONMENT ||
      process.env.VERCEL_ENV ||
      process.env.VERCEL_TARGET_ENV ||
      ""
  )
    .trim()
    .toLowerCase();
  if (raw) return raw === "production" || raw === "prod";
  return process.env.NODE_ENV === "production";
}

export function normalizeAuthPhone(raw: unknown): string {
  if (raw === null || raw === undefined) return "";
  let digits = String(raw).replace(/\D/g, "");
  if (!digits) return "";
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (digits.length === 10 && /[6789]/.test(digits[0])) return `+91${digits}`;
  if (digits.length === 11 && digits[0] === "0" && /[6789]/.test(digits[1])) {
    return `+91${digits.slice(1)}`;
  }
  if (digits.length === 12 && digits.startsWith("91")) return `+${digits}`;
  if (String(raw).trim().startsWith("+")) return `+${digits}`;
  return digits;
}

export function isValidAuthPhone(phone: string): boolean {
  return /^\+\d{10,15}$/.test(phone);
}

function otpHashSecret(): string {
  const pepper = String(process.env.WHATSAPP_OTP_PEPPER || "").trim();
  if (pepper) return pepper;
  try {
    return getJwtSigningSecret();
  } catch {
    return "nanjil-otp-local-dev-pepper";
  }
}

export function hashAuthOtp(phone: string, purpose: string, code: string): string {
  return crypto
    .createHmac("sha256", otpHashSecret())
    .update(`${phone}:${purpose}:${code}`)
    .digest("hex");
}

function otpProofKey(): Buffer {
  return crypto
    .createHmac("sha256", getJwtSigningSecret())
    .update("nanjilbuilds:registration_otp_proof:v1")
    .digest();
}

export function createAuthOtpProof(otpId: string, phone: string, purpose: string): string {
  const now = Math.floor(Date.now() / 1000);
  const payload = Buffer.from(
    JSON.stringify({
      kind: "registration_otp_proof",
      otp_id: String(otpId),
      phone: String(phone),
      purpose: String(purpose),
      iat: now,
      exp: now + AUTH_OTP_PROOF_TTL_SECONDS,
    }),
    "utf8"
  ).toString("base64url");
  const sig = crypto.createHmac("sha256", otpProofKey()).update(payload).digest("base64url");
  return `${payload}.${sig}`;
}

export function verifyAuthOtpProof(token: unknown, expectedPhone: string): Record<string, any> | null {
  const raw = String(token || "").trim();
  if (!raw || raw.length > 4096) return null;
  const parts = raw.split(".");
  if (parts.length !== 2) return null;
  const expected = crypto.createHmac("sha256", otpProofKey()).update(parts[0]).digest("base64url");
  const a = Buffer.from(expected);
  const b = Buffer.from(parts[1]);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
    if (payload.kind !== "registration_otp_proof") return null;
    if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) return null;
    if (Date.now() / 1000 > payload.exp) return null;
    if (payload.phone !== expectedPhone) return null;
    if (typeof payload.otp_id !== "string" || !payload.otp_id) return null;
    if (typeof payload.purpose !== "string" || !payload.purpose) return null;
    return payload;
  } catch {
    return null;
  }
}

// ---------------------------------------------------------------------------
// Local (no database) development store: hashed codes only, never plaintext.
// Production requires the database-backed store.
// ---------------------------------------------------------------------------

type LocalEntry = {
  id: string;
  phone: string;
  purpose: string;
  codeHash: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: number;
  consumedAt: number | null;
  deliveryStatus: string;
};

const localCodes = new Map<string, LocalEntry>();
const localEvents: Map<string, number[]> = new Map();
const localUsedProofIds = new Set<string>();

function assertDatabaseInProduction(): void {
  if (isProductionRuntime() && !dbConfigured()) {
    throw new AuthOtpError("Verification service is temporarily unavailable.", 503);
  }
}

function providerConfigured(): boolean {
  return Boolean(String(process.env.FAST2SMS_API_KEY || "").trim());
}

async function deliverOtp(phone: string, code: string): Promise<{ sent: boolean; demo: boolean; provider: string }> {
  const apiKey = String(process.env.FAST2SMS_API_KEY || "").trim();
  if (isProductionRuntime() && !apiKey) {
    throw new AuthOtpError("Verification service is not configured.", 503);
  }
  if (!apiKey) {
    return { sent: true, demo: true, provider: "mock" };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  try {
    const res = await fetch("https://www.fast2sms.com/dev/bulkV2", {
      method: "POST",
      headers: {
        authorization: apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        route: "q",
        message: `Your Connect and Build verification code is ${code}. Valid for 10 minutes. Do not share this code.`,
        numbers: phone.replace(/^\+91/, ""),
        flash: 0,
      }),
      signal: controller.signal,
    });
    await res.text().catch(() => "");
    if (!res.ok) {
      throw new AuthOtpError("Could not send the verification code right now. Please try again.", 502);
    }
    return { sent: true, demo: false, provider: "fast2sms" };
  } catch (error) {
    if (error instanceof AuthOtpError) throw error;
    throw new AuthOtpError("Could not send the verification code right now. Please try again.", 502);
  } finally {
    clearTimeout(timer);
  }
}

export async function sendAuthOtp(opts: {
  phoneRaw: unknown;
  purpose?: string;
  ip?: string | null;
}): Promise<Record<string, any>> {
  assertDatabaseInProduction();
  const phone = normalizeAuthPhone(opts.phoneRaw);
  if (!isValidAuthPhone(phone)) {
    throw new AuthOtpError("Enter a valid 10-digit Indian mobile number.");
  }
  const purpose = opts.purpose || AUTH_OTP_PURPOSE_REGISTRATION;

  if (!dbConfigured()) {
    const now = Date.now();
    const key = `${phone}:${purpose}`;
    const recent = (localEvents.get(key) || []).filter((t) => now - t < AUTH_OTP_RATE_WINDOW_SECONDS * 1000);
    if (recent.length >= AUTH_OTP_RATE_MAX_SENDS) {
      throw new AuthOtpError("Too many verification code requests. Please try again later.", 429);
    }
    if (recent.length > 0 && now - recent[recent.length - 1] < AUTH_OTP_RESEND_COOLDOWN_SECONDS * 1000) {
      throw new AuthOtpError("Please wait before requesting another verification code.", 429);
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const finalDelivery = await deliverOtp(phone, code);
    recent.push(now);
    localEvents.set(key, recent);
    for (const entry of localCodes.values()) {
      if (entry.phone === phone && entry.purpose === purpose && entry.consumedAt === null) {
        entry.consumedAt = now;
      }
    }
    const otpId = newId("aot");
    const ttlMs = AUTH_OTP_TTL_MINUTES * 60_000;
    localCodes.set(otpId, {
      id: otpId,
      phone,
      purpose,
      codeHash: hashAuthOtp(phone, purpose, code),
      attempts: 0,
      maxAttempts: AUTH_OTP_MAX_ATTEMPTS,
      expiresAt: now + ttlMs,
      consumedAt: null,
      deliveryStatus: finalDelivery.demo ? "demo_sent" : "sent",
    });
    return {
      success: true,
      sent: true,
      demo: finalDelivery.demo,
      provider: finalDelivery.provider,
      version: 1,
      delivery_status: finalDelivery.demo ? "demo_sent" : "sent",
      expires_at: new Date(now + ttlMs).toISOString(),
      ...(finalDelivery.demo && !isProductionRuntime() ? { demo_code: code } : {}),
      message: finalDelivery.demo
        ? "SMS provider is not configured. Use the demo OTP shown below."
        : `OTP sent to ${phone}.`,
    };
  }

  const eventId = newId("aoe");
  const reserved = await sqlOne<any>(
    `insert into auth_otp_events (id, phone, purpose, ip_address, created_at, updated_at)
     select $1, $2, $3, $4, now(), now()
     where (
       select count(*) from auth_otp_events
        where phone = $2 and purpose = $3 and created_at >= now() - ($5 || ' seconds')::interval
     ) < $6
       and not exists (
         select 1 from auth_otp_events
          where phone = $2 and purpose = $3 and created_at > now() - ($7 || ' seconds')::interval
       )
     returning id`,
    [
      eventId,
      phone,
      purpose,
      opts.ip || null,
      String(AUTH_OTP_RATE_WINDOW_SECONDS),
      AUTH_OTP_RATE_MAX_SENDS,
      String(AUTH_OTP_RESEND_COOLDOWN_SECONDS),
    ]
  );
  if (!reserved) {
    throw new AuthOtpError("Too many verification code requests. Please try again later.", 429);
  }

  const code = String(crypto.randomInt(100000, 1000000));
  const otpId = newId("aot");
  await sql(`update auth_otp_codes set consumed_at = now(), updated_at = now()
             where phone = $1 and purpose = $2 and consumed_at is null`, [phone, purpose]);
  await sql(
    `insert into auth_otp_codes
       (id, phone, purpose, code_hash, attempts, max_attempts, expires_at, consumed_at,
        delivery_status, requested_ip, created_at, updated_at)
     values ($1, $2, $3, $4, 0, $5, now() + ($6 || ' minutes')::interval, null,
             'queued', $7, now(), now())`,
    [otpId, phone, purpose, hashAuthOtp(phone, purpose, code), AUTH_OTP_MAX_ATTEMPTS, String(AUTH_OTP_TTL_MINUTES), opts.ip || null]
  );

  let delivery: { sent: boolean; demo: boolean; provider: string };
  try {
    delivery = await deliverOtp(phone, code);
  } catch (error) {
    await sql(
      `update auth_otp_codes
          set consumed_at = now(), delivery_status = 'failed', updated_at = now()
        where id = $1`,
      [otpId]
    );
    throw error;
  }
  const status = delivery.demo ? "demo_sent" : "sent";
  await sql(`update auth_otp_codes set delivery_status = $2, updated_at = now() where id = $1`, [
    otpId,
    status,
  ]);
  const expiresAt = new Date(Date.now() + AUTH_OTP_TTL_MINUTES * 60_000).toISOString();
  return {
    success: true,
    sent: true,
    demo: delivery.demo,
    provider: delivery.provider,
    version: 1,
    otp_id: otpId,
    phone,
    purpose,
    delivery_status: status,
    expires_at: expiresAt,
    ...(delivery.demo && !isProductionRuntime() ? { demo_code: code } : {}),
    message: delivery.demo
      ? "SMS provider is not configured. Use the demo OTP shown below."
      : `OTP sent to ${phone}.`,
  };
}

export async function verifyAuthOtp(opts: {
  phoneRaw: unknown;
  code: unknown;
  purpose?: string;
}): Promise<Record<string, any>> {
  assertDatabaseInProduction();
  const phone = normalizeAuthPhone(opts.phoneRaw);
  const candidate = String(opts.code || "").trim();
  const purpose = opts.purpose || AUTH_OTP_PURPOSE_REGISTRATION;
  if (!isValidAuthPhone(phone) || !/^\d{6}$/.test(candidate)) {
    throw new AuthOtpError("Enter a valid mobile number and 6-digit OTP.");
  }

  if (!dbConfigured()) {
    const entries = Array.from(localCodes.values())
      .filter((e) => e.phone === phone && e.purpose === purpose && e.consumedAt === null)
      .sort((a, b) => b.expiresAt - a.expiresAt);
    const entry = entries[0];
    if (!entry) throw new AuthOtpError("Invalid or expired OTP. Please request a new code.");
    if (entry.expiresAt <= Date.now()) {
      entry.consumedAt = Date.now();
      throw new AuthOtpError("Invalid or expired OTP. Please request a new code.");
    }
    if (entry.attempts >= entry.maxAttempts) {
      throw new AuthOtpError("Too many incorrect attempts. Please request a new code.", 400, 0);
    }
    const expected = Buffer.from(entry.codeHash, "utf8");
    const actual = Buffer.from(hashAuthOtp(phone, purpose, candidate), "utf8");
    const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
    if (!matches) {
      entry.attempts += 1;
      throw new AuthOtpError(
        "Incorrect verification code.",
        400,
        Math.max(0, entry.maxAttempts - entry.attempts)
      );
    }
    entry.consumedAt = Date.now();
    entry.deliveryStatus = "verified";
    const proof = createAuthOtpProof(entry.id, phone, purpose);
    return {
      success: true,
      verified: true,
      phone,
      purpose,
      otp_proof: proof,
      registration_token: proof,
    };
  }

  const row = await sqlOne<any>(
    `select * from auth_otp_codes
      where phone = $1 and purpose = $2 and consumed_at is null
      order by created_at desc limit 1`,
    [phone, purpose]
  );
  if (!row) throw new AuthOtpError("Invalid or expired OTP. Please request a new code.");
  const expiresAt = new Date(row.expires_at);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    await sql(`update auth_otp_codes set consumed_at = now(), updated_at = now() where id = $1`, [row.id]);
    throw new AuthOtpError("Invalid or expired OTP. Please request a new code.");
  }
  const attempts = num(row.attempts);
  const maxAttempts = num(row.max_attempts) || AUTH_OTP_MAX_ATTEMPTS;
  if (attempts >= maxAttempts) {
    throw new AuthOtpError("Too many incorrect attempts. Please request a new code.", 400, 0);
  }
  const expected = Buffer.from(String(row.code_hash || ""), "utf8");
  const actual = Buffer.from(hashAuthOtp(phone, purpose, candidate), "utf8");
  const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!matches) {
    const updated = await sqlOne<any>(
      `update auth_otp_codes set attempts = attempts + 1, updated_at = now()
        where id = $1 returning attempts`,
      [row.id]
    );
    const nextAttempts = num(updated?.attempts ?? attempts + 1);
    throw new AuthOtpError(
      "Incorrect verification code.",
      400,
      Math.max(0, maxAttempts - nextAttempts)
    );
  }
  const verified = await sqlOne<any>(
    `update auth_otp_codes
        set consumed_at = now(), delivery_status = 'verified', updated_at = now()
      where id = $1 and consumed_at is null
      returning *`,
    [row.id]
  );
  if (!verified) throw new AuthOtpError("Invalid or expired OTP. Please request a new code.");
  const proof = createAuthOtpProof(verified.id, phone, purpose);
  return {
    success: true,
    verified: true,
    phone,
    purpose,
    otp_proof: proof,
    registration_token: proof,
  };
}

export async function consumeAuthOtpProof(proofRaw: unknown, phone: string): Promise<{ id: string; purpose: string }> {
  const payload = verifyAuthOtpProof(proofRaw, phone);
  if (!payload) {
    throw new AuthOtpError("Phone verification is required before registration.");
  }
  const purpose = String(payload.purpose);
  if (purpose !== "registration" && purpose !== "phone_verification") {
    throw new AuthOtpError("Phone verification is required before registration.");
  }
  if (!dbConfigured()) {
    const entry = localCodes.get(String(payload.otp_id));
    if (
      !entry ||
      entry.phone !== phone ||
      entry.purpose !== purpose ||
      entry.deliveryStatus !== "verified" ||
      entry.consumedAt === null ||
      localUsedProofIds.has(entry.id)
    ) {
      throw new AuthOtpError("Phone verification is required before registration.");
    }
    localUsedProofIds.add(entry.id);
    entry.deliveryStatus = "registration_used";
    return { id: entry.id, purpose: entry.purpose };
  }
  const row = await sqlOne<any>(
    `select id, phone, purpose, delivery_status, consumed_at from auth_otp_codes where id = $1`,
    [String(payload.otp_id)]
  );
  if (
    !row ||
    row.phone !== phone ||
    row.purpose !== purpose ||
    row.delivery_status !== "verified" ||
    !row.consumed_at
  ) {
    throw new AuthOtpError("Phone verification is required before registration.");
  }
  const consumed = await sqlOne<any>(
    `update auth_otp_codes
        set delivery_status = 'registration_used', updated_at = now()
      where id = $1 and phone = $2 and delivery_status = 'verified' and consumed_at is not null
      returning id, purpose`,
    [row.id, phone]
  );
  if (!consumed) {
    throw new AuthOtpError("Phone verification has already been used.");
  }
  return { id: consumed.id, purpose: consumed.purpose };
}
