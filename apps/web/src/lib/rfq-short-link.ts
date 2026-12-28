import crypto from "node:crypto";
import { sqlOne } from "@/lib/neon";
import { getVendorInviteSigningKey } from "@/lib/server-auth";

const OPEN_STATUSES = new Set(["open", "issued", "active", "submitted"]);
const BASE64URL_128 = /^[A-Za-z0-9_-]{21}[AQgw]$/;

/** Exactly 128 bits, represented canonically as 22 base64url characters. */
export function isRfqShareCode(value: string): boolean {
  return BASE64URL_128.test(value);
}

export function deriveRfqShareCode(rfqId: string, orgId: string): string {
  // Domain separation prevents this capability from being reused as a vendor
  // invitation or session credential. JSON array encoding avoids ambiguous IDs.
  return crypto.createHmac("sha256", getVendorInviteSigningKey())
    .update("connect-and-build:rfq-short-share:v1\0")
    .update(JSON.stringify([rfqId, orgId]))
    .digest().subarray(0, 16).toString("base64url");
}

export function rfqShareCodeHash(code: string): string {
  return crypto.createHash("sha256").update(code, "utf8").digest("hex");
}

export function matchesRfqShareCode(code: string, rfq: any): boolean {
  if (!isRfqShareCode(code) || !rfq?.id || !rfq?.org_id || typeof rfq.share_code_hash !== "string") return false;
  const actual = Buffer.from(code, "ascii");
  const expected = Buffer.from(deriveRfqShareCode(rfq.id, rfq.org_id), "ascii");
  // A rotated signing key rejects previously issued capabilities even if their
  // old lookup digest remains in the database.
  return crypto.timingSafeEqual(actual, expected) &&
    rfq.share_code_hash === rfqShareCodeHash(code);
}

/** The caller has already authorized the owning organisation and deadline.
 * Register only the digest; keep it stable for the same RFQ and signing key.
 * The update is tenant- and status-scoped; stale callers cannot issue a code
 * for an already-closed RFQ. Claiming also checks the live deadline and state.
 */
export async function ensureRfqShortSharePath(rfq: any): Promise<string | null> {
  if (!rfq?.id || !rfq?.org_id || !OPEN_STATUSES.has(String(rfq.status || "").toLowerCase())) return null;
  const code = deriveRfqShareCode(rfq.id, rfq.org_id);
  const digest = rfqShareCodeHash(code);
  if (rfq.share_code_hash !== digest) {
    const registered = await sqlOne<any>(`update rfqs set share_code_hash=$3
      where id=$1 and org_id=$2 and status in ('open','issued','active','submitted')
      returning id`, [rfq.id, rfq.org_id, digest], {readOnly: false});
    if (!registered) return null;
    rfq.share_code_hash = digest;
  }
  return "/q/" + code;
}

/** Indexed lookup plus current-key validation; no private data or raw secret
 * is returned for a missing, malformed, or rotated capability. */
export async function lookupRfqShortShare(code: string): Promise<any | null> {
  if (!isRfqShareCode(code)) return null;
  const rfq = await sqlOne<any>("select * from rfqs where share_code_hash=$1", [rfqShareCodeHash(code)]);
  return matchesRfqShareCode(code, rfq) ? rfq : null;
}
