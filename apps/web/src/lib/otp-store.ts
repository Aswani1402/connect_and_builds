/**
 * Local-development OTP store.
 *
 * Used only when no database is configured. Only HMAC digests of codes are
 * retained in memory; plaintext OTP values are never stored.
 */
import crypto from "crypto";

type Entry = { id: string; codeHash: string; expiresAt: number; attempts: number };
type SendState = { timestamps: number[]; lastSentAt: number };

const store = new Map<string, Entry>();
const sendState = new Map<string, SendState>();

const TTL_MS = 10 * 60 * 1000;
const MAX_ATTEMPTS = 5;
const SEND_WINDOW_MS = 15 * 60 * 1000;
const MAX_SENDS = 5;
const RESEND_COOLDOWN_MS = 5 * 1000;

function hashLocalOtp(phone: string, code: string): string {
  const secret =
    process.env.WHATSAPP_OTP_PEPPER ||
    process.env.JWT_SECRET_KEY ||
    process.env.SECRET_KEY ||
    "nanjil-otp-local-dev-pepper";
  return crypto.createHmac("sha256", secret).update(`${phone}:${code}`).digest("hex");
}

export function canSendOtp(phone: string): boolean {
  const now = Date.now();
  const state = sendState.get(phone) || { timestamps: [], lastSentAt: 0 };
  const recent = state.timestamps.filter((t) => now - t < SEND_WINDOW_MS);
  state.timestamps = recent;
  sendState.set(phone, state);
  if (recent.length >= MAX_SENDS) return false;
  if (state.lastSentAt && now - state.lastSentAt < RESEND_COOLDOWN_MS) return false;
  return true;
}

export function recordOtpSent(phone: string, code: string): void {
  const now = Date.now();
  const state = sendState.get(phone) || { timestamps: [], lastSentAt: 0 };
  const recent = state.timestamps.filter((t) => now - t < SEND_WINDOW_MS);
  recent.push(now);
  sendState.set(phone, { timestamps: recent, lastSentAt: now });
  store.set(phone, {
    id: crypto.randomBytes(12).toString("hex"),
    codeHash: hashLocalOtp(phone, code),
    expiresAt: now + TTL_MS,
    attempts: 0,
  });
}

export function verifyLocalOtp(phone: string, code: string): { ok: boolean; reason?: string } {
  const entry = store.get(phone);
  if (!entry) return { ok: false, reason: "No active code. Request a new OTP." };
  if (Date.now() > entry.expiresAt) {
    store.delete(phone);
    return { ok: false, reason: "Code expired. Request a new OTP." };
  }
  if (entry.attempts >= MAX_ATTEMPTS) {
    store.delete(phone);
    return { ok: false, reason: "Too many attempts. Request a new OTP." };
  }
  const expected = Buffer.from(entry.codeHash, "utf8");
  const actual = Buffer.from(hashLocalOtp(phone, code), "utf8");
  const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!matches) {
    entry.attempts += 1;
    store.set(phone, entry);
    return { ok: false, reason: "Incorrect or expired OTP." };
  }
  store.delete(phone);
  return { ok: true };
}
