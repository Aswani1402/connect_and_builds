import crypto from "crypto";
import { newId, num, sql, sqlOne } from "@/lib/neon";

/**
 * Official WhatsApp Cloud API foundation for the Next.js runtime.
 *
 * This mirrors the FastAPI implementation in
 * `apps/api/src/core/whatsapp.py` so the deployed portal (which serves
 * `/api/v1/*` from Next.js) has the same consent, OTP and template contract.
 *
 * Safety contract (Task 12C Batch 8/9):
 * - Default provider is `mock`. No network call happens unless
 *   `WHATSAPP_PROVIDER=meta` and both `WHATSAPP_ACCESS_TOKEN` and
 *   `WHATSAPP_PHONE_NUMBER_ID` are configured.
 * - Automated template messages require explicit consent under DPDP Act 2023.
 * - OTP messages are user-initiated authentication traffic and are allowed
 *   without marketing consent, but are still logged and rate-limited.
 */

export const DEFAULT_LANGUAGE = "en";
export const DEFAULT_CONSENT_VERSION = "2026-12";
export const OTP_PURPOSE_PHONE_VERIFICATION = "phone_verification";
export const OTP_PURPOSE_REGISTRATION = "registration";
export const DEFAULT_META_OTP_TEMPLATE = "connect_and_build_phone_otp";
export const OTP_TTL_MINUTES = 10;
export const OTP_MAX_ATTEMPTS = 5;
export const OTP_RATE_WINDOW_SECONDS = 900;
export const OTP_RATE_MAX_SENDS = 5;
export const OTP_RESEND_COOLDOWN_SECONDS = 5;
export const WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS = 300;

function isProductionRuntime(): boolean {
  const explicit = String(
    process.env.ENVIRONMENT || process.env.VERCEL_ENV || process.env.VERCEL_TARGET_ENV || ""
  )
    .trim()
    .toLowerCase();
  // Hosted previews can share the production database; never expose mock codes there.
  if (process.env.VERCEL || process.env.VERCEL_ENV || process.env.VERCEL_TARGET_ENV) return true;
  if (explicit) return explicit === "production" || explicit === "prod" || explicit === "preview";
  return process.env.NODE_ENV === "production";
}

export interface TemplateSpec {
  name: string;
  display_name: string;
  category: string;
  body_template: string;
  variables_json: string;
  meta_template_name: string;
}

export const DEFAULT_TEMPLATES: TemplateSpec[] = [
  {
    name: "otp_verification",
    display_name: "Phone Verification OTP",
    category: "authentication",
    body_template:
      "Your Connect and Build verification code is {{code}}. It expires in {{minutes}} minutes. Do not share this code.",
    variables_json: '["code", "minutes"]',
    meta_template_name: DEFAULT_META_OTP_TEMPLATE,
  },
  {
    name: "vendor_rfq_invite",
    display_name: "Vendor RFQ Invitation",
    category: "utility",
    body_template:
      "Namaste {{vendor_name}}, {{builder_name}} invited you to quote for {{rfq_title}}. Submit your quote here: {{quote_link}}",
    variables_json: '["vendor_name", "builder_name", "rfq_title", "quote_link"]',
    meta_template_name: "nanjil_vendor_rfq_invite",
  },
  {
    name: "vendor_quote_received",
    display_name: "Quote Received Confirmation",
    category: "utility",
    body_template:
      "Your quote {{quote_number}} for {{rfq_title}} has been received by {{builder_name}}. You will be notified when comparison is ready.",
    variables_json: '["quote_number", "rfq_title", "builder_name"]',
    meta_template_name: "nanjil_vendor_quote_received",
  },
  {
    name: "rfq_comparison_ready",
    display_name: "RFQ Comparison Ready",
    category: "utility",
    body_template:
      "Comparison for {{rfq_title}} is ready. {{quotes_count}} quotes were received. Review the comparison in your Connect and Build portal.",
    variables_json: '["rfq_title", "quotes_count"]',
    meta_template_name: "nanjil_rfq_comparison_ready",
  },
  {
    name: "purchase_order_issued",
    display_name: "Purchase Order Issued",
    category: "utility",
    body_template:
      "Purchase order {{po_number}} has been issued for {{rfq_title}}. Please acknowledge it in your Connect and Build portal.",
    variables_json: '["po_number", "rfq_title"]',
    meta_template_name: "nanjil_purchase_order_issued",
  },
  {
    name: "purchase_order_status_updated",
    display_name: "Purchase Order Status Updated",
    category: "utility",
    body_template:
      "Purchase order {{po_number}} is now {{status}}. Open your Connect and Build portal for details.",
    variables_json: '["po_number", "status"]',
    meta_template_name: "nanjil_purchase_order_status",
  },
];

export class WhatsAppError extends Error {
  status: number;
  constructor(message: string, status = 400) {
    super(message);
    this.name = "WhatsAppError";
    this.status = status;
  }
}

export class ConsentError extends WhatsAppError {
  constructor(message: string) {
    super(message, 400);
    this.name = "ConsentError";
  }
}

export class OTPError extends WhatsAppError {
  remainingAttempts?: number;
  constructor(message: string, remainingAttempts?: number) {
    super(message, 400);
    this.name = "OTPError";
    this.remainingAttempts = remainingAttempts;
  }
}

export function normalizePhone(raw: any): string {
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

export function renderTemplate(bodyTemplate: string, parameters: any): string {
  let rendered = bodyTemplate || "";
  if (parameters === null || parameters === undefined) return rendered;
  if (Array.isArray(parameters)) {
    parameters.forEach((value, idx) => {
      rendered = rendered.split(`{{${idx + 1}}}`).join(String(value));
    });
    return rendered;
  }
  if (typeof parameters === "object") {
    for (const [key, value] of Object.entries(parameters)) {
      rendered = rendered.split(`{{${key}}}`).join(String(value));
      rendered = rendered.split(`{{ ${key} }}`).join(String(value));
    }
  }
  return rendered;
}

export interface ProviderResult {
  provider: "mock" | "meta";
  status: string;
  messageId: string | null;
  raw: Record<string, any>;
  error: string | null;
}

export interface WhatsAppProvider {
  name: "mock" | "meta";
  configured: boolean;
  sendTemplate(
    to: string,
    template: { name: string; language: string; meta_template_name?: string | null },
    parameters: string[],
    metaTemplateName?: string | null
  ): Promise<ProviderResult>;
}

class MockWhatsAppProvider implements WhatsAppProvider {
  name = "mock" as const;
  configured = !isProductionRuntime();
  async sendTemplate(
    to: string,
    template: { name: string; language: string; meta_template_name?: string | null },
    parameters: string[]
  ): Promise<ProviderResult> {
    if (isProductionRuntime()) return {
      provider: "mock", status: "failed", messageId: null, raw: {},
      error: "WhatsApp provider is not configured.",
    };
    return {
      provider: "mock",
      status: "mock_sent",
      messageId: `wamid.mock.${crypto.randomBytes(10).toString("hex")}`,
      raw: { mock: true, template: template.name },
      error: null,
    };
  }
}

class MetaWhatsAppProvider implements WhatsAppProvider {
  name = "meta" as const;
  configured = true;
  constructor(
    private accessToken: string,
    private phoneNumberId: string,
    private apiVersion = "v21.0"
  ) {}

  async sendTemplate(
    to: string,
    template: { name: string; language: string; meta_template_name?: string | null },
    parameters: string[],
    metaTemplateName?: string | null
  ): Promise<ProviderResult> {
    const authentication = template.name === "otp_verification";
    // Existing seeded template rows may retain their old name. Always use the approved
    // AUTHENTICATION COPY_CODE template configured for this deployment.
    const templateName = authentication
      ? String(process.env.WHATSAPP_OTP_TEMPLATE_NAME || DEFAULT_META_OTP_TEMPLATE).trim()
      : metaTemplateName || template.meta_template_name || template.name;
    const code = String(parameters[0] || "");
    if (authentication && (!/^\+91[6-9]\d{9}$/.test(to) || !/^\d{6}$/.test(code) ||
        !/^[a-z0-9_]+$/.test(templateName))) {
      return { provider: "meta", status: "failed", messageId: null, raw: {},
        error: "Invalid WhatsApp authentication template or verification request." };
    }
    const payload: Record<string, any> = {
      messaging_product: "whatsapp",
      to: to.replace(/^\+/, ""),
      type: "template",
      template: {
        name: templateName,
        language: { code: template.language || DEFAULT_LANGUAGE },
      },
    };
    if (authentication) {
      // Meta COPY_CODE receives the same code in the body and URL button.
      // Expiration is configured on the approved template, not a body variable.
      payload.template.components = [
        { type: "body", parameters: [{ type: "text", text: code }] },
        { type: "button", sub_type: "url", index: "0", parameters: [{ type: "text", text: code }] },
      ];
    } else if (parameters.length > 0) {
      payload.template.components = [
        {
          type: "body",
          parameters: parameters.map((p) => ({ type: "text", text: String(p) })),
        },
      ];
    }

    const url = `https://graph.facebook.com/${this.apiVersion}/${this.phoneNumberId}/messages`;
    const controller = new AbortController();
    const timeoutMs = Math.max(1, num(process.env.WHATSAPP_TIMEOUT_SECONDS || "10")) * 1000;
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${this.accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      let raw: any = {};
      try { raw = await res.json(); } catch { /* never expose provider response text */ }
      if (!res.ok) {
        return {
          provider: "meta",
          status: "failed",
          messageId: null,
          raw: { http_status: res.status },
          error: `Meta Graph HTTP ${res.status}`,
        };
      }
      const messageId = Array.isArray(raw?.messages) && raw.messages[0]?.id ? raw.messages[0].id : null;
      if (typeof messageId !== "string" || !messageId.trim() || messageId.startsWith("wamid.mock.")) {
        return { provider: "meta", status: "failed", messageId: null, raw: { http_status: res.status },
          error: "Meta did not acknowledge the message." };
      }
      return { provider: "meta", status: "sent", messageId, raw: { http_status: res.status }, error: null };
    } catch {
      return {
        provider: "meta",
        status: "failed",
        messageId: null,
        raw: {},
        error: "Could not reach WhatsApp provider.",
      };
    } finally {
      clearTimeout(timer);
    }
  }
}

export function getWhatsAppProvider(): WhatsAppProvider {
  const provider = String(process.env.WHATSAPP_PROVIDER || "mock").trim().toLowerCase();
  if (provider === "meta") {
    const token = String(process.env.WHATSAPP_ACCESS_TOKEN || "").trim();
    const phoneId = String(process.env.WHATSAPP_PHONE_NUMBER_ID || "").trim();
    if (token && phoneId) {
      return new MetaWhatsAppProvider(
        token,
        phoneId,
        String(process.env.WHATSAPP_API_VERSION || "v21.0").trim()
      );
    }
  }
  return new MockWhatsAppProvider();
}

export function isMockProvider(): boolean {
  return getWhatsAppProvider().name === "mock";
}

// ---------------------------------------------------------------------------
// Template registry
// ---------------------------------------------------------------------------

export async function ensureDefaultTemplates(): Promise<void> {
  const existingRows = await sql<{ name: string }>(`select name from whatsapp_templates`);
  const existing = new Set(existingRows.map((r) => r.name));
  for (const spec of DEFAULT_TEMPLATES) {
    if (existing.has(spec.name)) continue;
    await sql(
      `insert into whatsapp_templates
         (id, name, display_name, language, category, body_template, variables_json,
          meta_template_name, status, is_active, created_at, updated_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8, 'approved', true, now(), now())
       on conflict (name) do nothing`,
      [
        newId("wtp"),
        spec.name,
        spec.display_name,
        DEFAULT_LANGUAGE,
        spec.category,
        spec.body_template,
        spec.variables_json,
        spec.meta_template_name,
      ]
    );
  }
}

export async function getTemplate(name: string): Promise<any | null> {
  return sqlOne<any>(`select * from whatsapp_templates where name = $1`, [name]);
}

// ---------------------------------------------------------------------------
// Consent ledger
// ---------------------------------------------------------------------------

async function revokeActiveConsents(phone: string): Promise<void> {
  await sql(
    `update whatsapp_consents
        set status = 'revoked', revoked_at = now(), updated_at = now()
      where phone = $1 and status = 'granted'`,
    [phone]
  );
}

export async function recordConsent(
  phone: string,
  opts: {
    vendorId?: string | null;
    userId?: string | null;
    source?: string;
    ipAddress?: string | null;
    userAgent?: string | null;
    consentTextVersion?: string;
    notes?: string | null;
  } = {}
): Promise<any> {
  const normalized = normalizePhone(phone);
  if (!normalized) {
    throw new ConsentError("A valid phone number is required to record consent.");
  }
  const source = opts.source || "vendor_portal";
  const version = opts.consentTextVersion || DEFAULT_CONSENT_VERSION;
  const previousRows = await sql<any>(
    `select * from whatsapp_consents where phone = $1 order by created_at desc limit 1`,
    [normalized]
  );
  const previous = previousRows[0] || null;
  if (
    previous &&
    previous.status === "granted" &&
    (previous.vendor_id || null) === (opts.vendorId || null)
  ) {
    const rows = await sql<any>(
      `update whatsapp_consents
          set source = $2, consent_text_version = $3, ip_address = $4, user_agent = $5,
              notes = $6, granted_at = coalesce(granted_at, now()), updated_at = now()
        where id = $1
        returning *`,
      [previous.id, source, version, opts.ipAddress || null, opts.userAgent || null, opts.notes || null]
    );
    if (opts.vendorId) {
      await sql(`update vendors set whatsapp_opt_in = true, updated_at = now() where id = $1`, [
        opts.vendorId,
      ]);
    }
    return rows[0];
  }

  await revokeActiveConsents(normalized);
  const rows = await sql<any>(
    `insert into whatsapp_consents
       (id, vendor_id, user_id, phone, status, source, consent_text_version,
        ip_address, user_agent, granted_at, notes, created_at, updated_at)
     values ($1, $2, $3, $4, 'granted', $5, $6, $7, $8, now(), $9, now(), now())
     returning *`,
    [
      newId("wcs"),
      opts.vendorId || null,
      opts.userId || null,
      normalized,
      source,
      version,
      opts.ipAddress || null,
      opts.userAgent || null,
      opts.notes || null,
    ]
  );
  if (opts.vendorId) {
    await sql(`update vendors set whatsapp_opt_in = true, updated_at = now() where id = $1`, [
      opts.vendorId,
    ]);
  }
  return rows[0];
}

export async function revokeConsent(
  phone: string,
  opts: { vendorId?: string | null; source?: string; notes?: string | null } = {}
): Promise<boolean> {
  const normalized = normalizePhone(phone);
  if (!normalized) return false;
  const source = opts.source || "vendor_portal";
  const active = await sql<any>(
    `select id from whatsapp_consents where phone = $1 and status = 'granted'`,
    [normalized]
  );
  await revokeActiveConsents(normalized);
  let vendorId = opts.vendorId || null;
  if (!vendorId) {
    const vendor = await sqlOne<any>(
      `select id from vendors where phone like $1 limit 1`,
      [`%${normalized.slice(-10)}`]
    );
    vendorId = vendor?.id || null;
  }
  if (vendorId) {
    await sql(`update vendors set whatsapp_opt_in = false, updated_at = now() where id = $1`, [
      vendorId,
    ]);
  }
  if (active.length > 0) {
    await sql(
      `insert into whatsapp_consents
         (id, vendor_id, phone, status, source, consent_text_version, revoked_at, notes, created_at, updated_at)
       values ($1, $2, $3, 'revoked', $4, $5, now(), $6, now(), now())`,
      [newId("wcs"), vendorId, normalized, source, DEFAULT_CONSENT_VERSION, opts.notes || null]
    );
  }
  return Boolean(vendorId || active.length > 0);
}

export async function getActiveConsent(
  phone: string,
  opts: { vendorId?: string | null } = {}
): Promise<any | null> {
  const normalized = normalizePhone(phone);
  if (!normalized) return null;
  if (opts.vendorId) {
    return sqlOne<any>(
      `select * from whatsapp_consents
        where phone = $1 and status = 'granted' and vendor_id = $2
        order by created_at desc limit 1`,
      [normalized, opts.vendorId]
    );
  }
  return sqlOne<any>(
    `select * from whatsapp_consents
      where phone = $1 and status = 'granted'
      order by created_at desc limit 1`,
    [normalized]
  );
}

export async function hasConsent(
  phone: string,
  opts: { vendorId?: string | null } = {}
): Promise<boolean> {
  if (await getActiveConsent(phone, opts)) return true;
  if (opts.vendorId) {
    const vendor = await sqlOne<any>(`select whatsapp_opt_in from vendors where id = $1`, [
      opts.vendorId,
    ]);
    if (vendor?.whatsapp_opt_in) return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// OTP lifecycle
// ---------------------------------------------------------------------------

function otpPepper(): string {
  const raw = String(process.env.WHATSAPP_OTP_PEPPER || "").trim();
  if (raw) return raw;
  return String(process.env.JWT_SECRET_KEY || process.env.SECRET_KEY || "nanjil-otp-dev-pepper");
}

export function hashOtp(phone: string, code: string): string {
  const payload = `${normalizePhone(phone)}:${code}`;
  return crypto.createHmac("sha256", otpPepper()).update(payload).digest("hex");
}

export async function issueOtp(
  phone: string,
  opts: { purpose?: string; requestedIp?: string | null; ttlMinutes?: number; maxAttempts?: number } = {}
): Promise<Record<string, any>> {
  const normalized = normalizePhone(phone);
  if (!/^\+91[6-9]\d{9}$/.test(normalized)) throw new OTPError("Enter a valid Indian mobile number.");
  const purpose = opts.purpose || OTP_PURPOSE_PHONE_VERIFICATION;
  const ttlMinutes = Math.max(1, opts.ttlMinutes || OTP_TTL_MINUTES);
  const maxAttempts = opts.maxAttempts || OTP_MAX_ATTEMPTS;
  if (isProductionRuntime() && getWhatsAppProvider().name === "mock") {
    throw new OTPError("Verification service is not configured.");
  }
  await ensureDefaultTemplates();
  const recentRows = await sql<any>(
    `select created_at from whatsapp_otps
      where phone = $1 and purpose = $2 and created_at >= now() - interval '${OTP_RATE_WINDOW_SECONDS} seconds'
      order by created_at desc`,
    [normalized, purpose]
  );
  if (recentRows.length >= OTP_RATE_MAX_SENDS) {
    throw new OTPError("Too many verification code requests. Please try again later.");
  }
  if (recentRows.length > 0) {
    const latestMs = new Date(recentRows[0].created_at).getTime();
    if (Number.isFinite(latestMs) && Date.now() - latestMs < OTP_RESEND_COOLDOWN_SECONDS * 1000) {
      throw new OTPError("Please wait before requesting another verification code.");
    }
  }

  await sql(
    `update whatsapp_otps set consumed_at = now(), updated_at = now()
      where phone = $1 and purpose = $2 and consumed_at is null`,
    [normalized, purpose]
  );

  const code = String(crypto.randomInt(100000, 1000000));
  const otpId = newId("wot");
  await sql(
    `insert into whatsapp_otps
       (id, phone, purpose, code_hash, attempts, max_attempts, expires_at, delivery_status,
        requested_ip, created_at, updated_at)
     values ($1, $2, $3, $4, 0, $5, now() + ($6 || ' minutes')::interval, 'queued', $7, now(), now())`,
    [otpId, normalized, purpose, hashOtp(normalized, code), maxAttempts, String(ttlMinutes), opts.requestedIp || null]
  );

  const template = await getTemplate("otp_verification");
  if (!template) throw new OTPError("OTP template is not configured.");
  const parameters = { code, minutes: ttlMinutes };
  const rendered = renderTemplate(template.body_template, parameters);
  const storedParameters = { code: "[redacted]", minutes: ttlMinutes };
  const storedRendered = renderTemplate(template.body_template, storedParameters);
  const provider = getWhatsAppProvider();
  const result = await provider.sendTemplate(normalized, template, [code, String(ttlMinutes)]);

  await sql(
    `update whatsapp_otps
        set provider_message_id = $2, delivery_status = $3::text,
            consumed_at = case when $3::text = 'failed' then coalesce(consumed_at, now()) else consumed_at end,
            updated_at = now()
      where id = $1`,
    [otpId, result.messageId, result.status]
  );
  await sql(
    `insert into whatsapp_messages
       (id, template_name, recipient, parameters_json, rendered_body, provider,
        provider_message_id, status, error_message, sent_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, now(), now())`,
    [
      newId("wms"),
      template.name,
      normalized,
      JSON.stringify(storedParameters),
      storedRendered,
      result.provider,
      result.messageId,
      result.status,
      result.error,
      result.status === "failed" ? null : new Date().toISOString(),
    ]
  );
  await sql(
    `insert into notification_logs (id, channel, recipient, template_name, status, payload, created_at, updated_at)
     values ($1, 'whatsapp', $2, $3, $4, $5, now(), now())`,
    [newId("not"), normalized, template.name, result.status, JSON.stringify({ purpose, provider: result.provider })]
  );
  const expiresAt = new Date(Date.now() + ttlMinutes * 60_000).toISOString();
  const payload: Record<string, any> = {
    otp_id: otpId,
    phone: normalized,
    purpose,
    expires_at: expiresAt,
    provider: result.provider,
    delivery_status: result.status,
    message_id: result.messageId,
    max_attempts: maxAttempts,
  };
  if (result.provider === "mock" && !isProductionRuntime()) payload.debug_code = code;
  if (result.error) payload.provider_error = result.error;
  return payload;
}

export async function verifyOtp(
  phone: string,
  code: string,
  opts: { purpose?: string } = {}
): Promise<any> {
  const normalized = normalizePhone(phone);
  const candidate = String(code || "").trim();
  const purpose = opts.purpose || OTP_PURPOSE_PHONE_VERIFICATION;
  if (!/^\+91[6-9]\d{9}$/.test(normalized) || !/^\d{6}$/.test(candidate)) {
    throw new OTPError("Enter the 6-digit verification code and a valid Indian mobile number.");
  }
  const row = await sqlOne<any>(
    `select * from whatsapp_otps
      where phone = $1 and purpose = $2 and consumed_at is null
      order by created_at desc limit 1`,
    [normalized, purpose]
  );
  if (!row) throw new OTPError("No active verification code. Please request a new one.");
  if (!row.provider_message_id || !["sent", "delivered", "read", "mock_sent"].includes(String(row.delivery_status)) ||
      (isProductionRuntime() && String(row.provider_message_id).startsWith("wamid.mock."))) {
    throw new OTPError("Verification code was not delivered. Please request a new one.");
  }

  const expiresAt = new Date(row.expires_at);
  if (!Number.isFinite(expiresAt.getTime()) || expiresAt.getTime() <= Date.now()) {
    await sql(`update whatsapp_otps set consumed_at = now(), updated_at = now() where id = $1`, [
      row.id,
    ]);
    throw new OTPError("Verification code expired. Please request a new one.");
  }
  const attempts = num(row.attempts);
  const maxAttempts = num(row.max_attempts) || OTP_MAX_ATTEMPTS;
  if (attempts >= maxAttempts) {
    throw new OTPError("Too many incorrect attempts. Please request a new code.", 0);
  }
  const expected = Buffer.from(String(row.code_hash), "utf8");
  const actual = Buffer.from(hashOtp(normalized, candidate), "utf8");
  const matches = expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
  if (!matches) {
    await sql(`update whatsapp_otps set attempts = attempts + 1, updated_at = now() where id = $1`, [
      row.id,
    ]);
    throw new OTPError("Incorrect verification code.", Math.max(0, maxAttempts - attempts - 1));
  }
  if (purpose.startsWith("vendor_verify:")) {
    // A concurrent phone edit or newer OTP must not resurrect an invalidated proof.
    const confirmed = await sqlOne<any>(`update whatsapp_otps
      set consumed_at=now(), delivery_status='verified', updated_at=now()
      where id=$1 and consumed_at is null and delivery_status in ('sent','delivered','read','mock_sent')
        and provider_message_id is not null and expires_at > now() and attempts < max_attempts returning id`, [row.id]);
    if (!confirmed) throw new OTPError("Verification code is no longer active. Request a new one.");
  } else {
    await sql(
      `update whatsapp_otps
          set consumed_at = now(), delivery_status = 'verified', updated_at = now()
        where id = $1`,
      [row.id]
    );
  }
  return { ...row, consumed_at: new Date().toISOString(), delivery_status: "verified" };
}

// ---------------------------------------------------------------------------
// Template sending with consent enforcement
// ---------------------------------------------------------------------------

export async function sendTemplateMessage(opts: {
  templateName: string;
  recipient: string;
  parameters?: any;
  vendorId?: string | null;
  requireConsent?: boolean;
  purpose?: string | null;
}): Promise<Record<string, any>> {
  if (opts.templateName === "otp_verification") throw new WhatsAppError("Use the protected verification code workflow.");
  const normalized = normalizePhone(opts.recipient);
  if (!normalized) throw new WhatsAppError("A valid recipient phone number is required.");
  await ensureDefaultTemplates();
  const template = await getTemplate(opts.templateName);
  if (!template) throw new WhatsAppError(`Unknown WhatsApp template: ${opts.templateName}`);
  if (!template.is_active || template.status !== "approved") {
    throw new WhatsAppError(`WhatsApp template '${opts.templateName}' is not approved for sending.`);
  }
  const requireConsent = opts.requireConsent !== false;
  if (requireConsent && !(await hasConsent(normalized, { vendorId: opts.vendorId || null }))) {
    throw new ConsentError(
      "Recipient has not granted explicit WhatsApp communication consent under the DPDP Act 2023."
    );
  }
  const consent = await getActiveConsent(normalized, { vendorId: opts.vendorId || null });
  const values = opts.parameters || {};
  let ordered: string[] = [];
  let variables: string[] = [];
  try {
    variables = JSON.parse(template.variables_json || "[]");
  } catch {
    variables = [];
  }
  if (Array.isArray(values)) {
    ordered = values.map((v) => String(v));
  } else if (values && typeof values === "object") {
    ordered = variables.map((key) => String((values as any)[key] ?? ""));
  }
  const rendered = renderTemplate(template.body_template, values);
  const provider = getWhatsAppProvider();
  const result = await provider.sendTemplate(normalized, template, ordered);
  const messageId = newId("wms");
  await sql(
    `insert into whatsapp_messages
       (id, vendor_id, consent_id, template_name, recipient, parameters_json, rendered_body,
        provider, provider_message_id, status, error_message, sent_at, created_at, updated_at)
     values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, now(), now())`,
    [
      messageId,
      opts.vendorId || null,
      consent?.id || null,
      template.name,
      normalized,
      JSON.stringify(values),
      rendered,
      result.provider,
      result.messageId,
      result.status,
      result.error,
      result.status === "failed" ? null : new Date().toISOString(),
    ]
  );
  await sql(
    `insert into notification_logs (id, channel, recipient, template_name, status, payload, created_at, updated_at)
     values ($1, 'whatsapp', $2, $3, $4, $5, now(), now())`,
    [
      newId("not"),
      normalized,
      template.name,
      result.status,
      JSON.stringify({ provider: result.provider, purpose: opts.purpose || null }),
    ]
  );
  return {
    message_id: messageId,
    provider_message_id: result.messageId,
    provider: result.provider,
    status: result.status,
    rendered_body: rendered,
    error: result.error,
  };
}

// ---------------------------------------------------------------------------
// Meta webhook helpers
// ---------------------------------------------------------------------------

export function verifyMetaSignature(rawBody: string, signatureHeader: string | null | undefined): boolean {
  const secret = String(process.env.WHATSAPP_APP_SECRET || "").trim();
  if (!secret) return false;
  if (!signatureHeader || !rawBody) return false;
  const expected =
    "sha256=" + crypto.createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(String(signatureHeader).trim(), "utf8");
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export function verifyMetaChallenge(
  mode: string | null | undefined,
  token: string | null | undefined,
  challenge: string | null | undefined
): string | null {
  const expected = String(process.env.WHATSAPP_VERIFY_TOKEN || "").trim();
  if (!expected || !token || !challenge) return null;
  if (mode !== "subscribe") return null;
  const a = Buffer.from(token, "utf8");
  const b = Buffer.from(expected, "utf8");
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  return challenge;
}

const WEBHOOK_REPLAY_SEEN: Map<string, number> = new Map();

export function checkAndRecordWebhookReplay(replayKey: string, nowMs = Date.now()): boolean {
  const cutoff = nowMs - WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS * 1000;
  for (const [key, seenAt] of WEBHOOK_REPLAY_SEEN.entries()) {
    if (seenAt < cutoff) WEBHOOK_REPLAY_SEEN.delete(key);
  }
  if (WEBHOOK_REPLAY_SEEN.has(replayKey)) return false;
  WEBHOOK_REPLAY_SEEN.set(replayKey, nowMs);
  return true;
}

export function validateMetaWebhookTimestamp(payload: any, nowSec = Math.floor(Date.now() / 1000)): boolean {
  if (!payload || typeof payload !== "object") return false;
  const entries = payload?.entry;
  if (!Array.isArray(entries)) return false;
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") return false;
    if (entry.timestamp !== undefined && entry.timestamp !== null) {
      const ts = typeof entry.timestamp === "number" ? entry.timestamp : Number(entry.timestamp);
      if (!Number.isFinite(ts)) return false;
      if (Math.abs(nowSec - ts) > WEBHOOK_TIMESTAMP_TOLERANCE_SECONDS) return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Lightweight per-process rate limiting
// ---------------------------------------------------------------------------

const OTP_RATE: Map<string, number[]> = new Map();

export function checkOtpRateLimit(
  identifier: string,
  opts: { maxRequests?: number; windowSeconds?: number } = {}
): boolean {
  const maxRequests = opts.maxRequests || 5;
  const windowSeconds = opts.windowSeconds || 900;
  const now = Date.now();
  const bucket = (OTP_RATE.get(identifier) || []).filter((t) => now - t < windowSeconds * 1000);
  if (bucket.length >= maxRequests) {
    OTP_RATE.set(identifier, bucket);
    return false;
  }
  bucket.push(now);
  OTP_RATE.set(identifier, bucket);
  return true;
}
