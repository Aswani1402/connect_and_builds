import crypto from "crypto";
import dns from "dns";
import http from "http";
import https from "https";
import net from "net";

export const MAX_WEBHOOK_URL_LENGTH = 2048;
export const MAX_WEBHOOK_RESPONSE_BYTES = 64 * 1024;

export class OutboundUrlError extends Error {
  constructor(message = "Webhook URL is not permitted.") {
    super(message);
    this.name = "OutboundUrlError";
  }
}

function isProductionRuntime(): boolean {
  const explicit = String(
    process.env.ENVIRONMENT || process.env.VERCEL_ENV || process.env.VERCEL_TARGET_ENV || ""
  )
    .trim()
    .toLowerCase();
  if (explicit) return explicit === "production" || explicit === "prod";
  return false;
}

function ipv4Parts(ip: string): number[] | null {
  const parts = ip.split(".").map((p) => Number(p));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

function isForbiddenIpv4(parts: number[]): boolean {
  const [a, b, c] = parts;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 192 && b === 0 && c === 2) return true;
  if (a === 192 && b === 88 && c === 99) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  if (a === 198 && b === 51 && c === 100) return true;
  if (a === 203 && b === 0 && c === 113) return true;
  if (a >= 224) return true;
  return false;
}

function expandIpv6(raw: string): string[] | null {
  let ip = raw.toLowerCase();
  const zoneIdx = ip.indexOf("%");
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);
  if (!ip.includes(":")) return null;
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(":") : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  const missing = 8 - left.length - right.length;
  if (halves.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  return [...left, ...Array(missing).fill("0"), ...right].map((h) => h || "0");
}

function embeddedIpv4FromHextets(groups: string[]): string | null {
  const last = groups.slice(6, 8);
  const nums = last.map((g) => parseInt(g, 16));
  if (nums.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return null;
  return `${nums[0] >> 8}.${nums[0] & 0xff}.${nums[1] >> 8}.${nums[1] & 0xff}`;
}

function isForbiddenIpv6(raw: string): boolean {
  const groups = expandIpv6(raw);
  if (!groups) return true;
  const normalized = groups.map((g) => parseInt(g, 16));
  if (normalized.some((n) => !Number.isFinite(n) || n < 0 || n > 0xffff)) return true;
  const isZeroPrefix = normalized.slice(0, 5).every((n) => n === 0);
  if (isZeroPrefix && (normalized[5] === 0 || normalized[5] === 0xffff)) {
    if (normalized[5] === 0 && normalized[6] === 0 && (normalized[7] === 0 || normalized[7] === 1)) return true;
    if (normalized[5] === 0xffff) {
      const v4 = embeddedIpv4FromHextets(groups);
      const parts = v4 ? ipv4Parts(v4) : null;
      return !parts || isForbiddenIpv4(parts);
    }
  }
  if (isZeroPrefix && normalized[5] === 0 && normalized[6] === 0 && normalized[7] === 0) return true;
  const first = normalized[0];
  if ((first & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((first & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
  if ((first & 0xff00) === 0xff00) return true; // multicast
  if (first === 0x2001 && normalized[1] === 0x0db8) return true; // documentation
  if (first === 0x2001 && normalized[1] === 0x0000) return true; // teredo
  if (first === 0x2002) return true; // 6to4
  if ((first & 0xe000) !== 0x2000) return true; // only global unicast 2000::/3
  return false;
}

function isForbiddenIp(raw: string): boolean {
  const cleaned = raw.replace(/^\[|\]$/g, "").trim();
  const family = net.isIP(cleaned);
  if (family === 4) {
    const parts = ipv4Parts(cleaned);
    return !parts || isForbiddenIpv4(parts);
  }
  if (family === 6) return isForbiddenIpv6(cleaned);
  return true;
}

function validateHostnameSyntax(rawHost: string): string {
  const host = String(rawHost || "").trim().toLowerCase().replace(/\.$/, "");
  if (!host || host.length > 253) throw new OutboundUrlError();
  if (/[\s\\/\t\r\n@]/.test(host)) throw new OutboundUrlError();
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host === "ip6-localhost" ||
    host === "metadata.google.internal" ||
    host === "metadata" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host.endsWith(".localdomain") ||
    host.endsWith(".home.arpa")
  ) {
    throw new OutboundUrlError();
  }
  if (net.isIP(host)) {
    if (isForbiddenIp(host)) throw new OutboundUrlError();
    return host;
  }
  if (!host.includes(".")) throw new OutboundUrlError();
  return host;
}

export interface ParsedWebhookUrl {
  url: string;
  scheme: "http" | "https";
  hostname: string;
  port: number;
  path: string;
}

export function validateWebhookUrlSyntax(rawUrl: string): ParsedWebhookUrl {
  const raw = String(rawUrl || "").trim();
  if (!raw || raw.length > MAX_WEBHOOK_URL_LENGTH) throw new OutboundUrlError();
  if (/[\s\r\n\t\x00]/.test(raw)) throw new OutboundUrlError();
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new OutboundUrlError();
  }
  if (parsed.username || parsed.password) throw new OutboundUrlError();
  const scheme = parsed.protocol.replace(":", "").toLowerCase();
  if (scheme !== "http" && scheme !== "https") throw new OutboundUrlError();
  if (isProductionRuntime() && scheme !== "https") throw new OutboundUrlError();
  const hostname = validateHostnameSyntax(parsed.hostname);
  const port = parsed.port ? Number(parsed.port) : scheme === "https" ? 443 : 80;
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new OutboundUrlError();
  const path = `${parsed.pathname || "/"}${parsed.search || ""}`;
  return { url: raw, scheme: scheme as "http" | "https", hostname, port, path };
}

export async function validateOutboundWebhookUrl(rawUrl: string): Promise<ParsedWebhookUrl & { addresses: string[] }> {
  const parsed = validateWebhookUrlSyntax(rawUrl);
  let addresses: string[] = [];
  if (net.isIP(parsed.hostname)) {
    addresses = [parsed.hostname];
  } else {
    let resolved: Array<{ address: string; family: number }>;
    try {
      resolved = await dns.promises.lookup(parsed.hostname, { all: true, verbatim: true });
    } catch {
      throw new OutboundUrlError("Webhook URL host could not be resolved.");
    }
    if (!resolved || resolved.length === 0) throw new OutboundUrlError("Webhook URL host could not be resolved.");
    for (const entry of resolved) {
      if (!entry?.address || isForbiddenIp(entry.address)) {
        throw new OutboundUrlError("Webhook URL resolves to a non-public address.");
      }
      if (!addresses.includes(entry.address)) addresses.push(entry.address);
    }
  }
  if (addresses.length === 0) throw new OutboundUrlError();
  return { ...parsed, addresses };
}

export function isValidWebhookUrl(rawUrl: string): boolean {
  try {
    validateWebhookUrlSyntax(rawUrl);
    return true;
  } catch {
    return false;
  }
}

export async function postWebhookSafely(
  url: string,
  bodyBytes: Buffer,
  headers: Record<string, string>,
  timeoutMs = 5000,
  maxResponseBytes = MAX_WEBHOOK_RESPONSE_BYTES
): Promise<{ status: number; body: string }> {
  const parsed = await validateOutboundWebhookUrl(url);
  const pinnedIp = parsed.addresses[0];
  const family = net.isIP(pinnedIp) === 6 ? 6 : 4;
  const timeout = Math.max(500, Math.min(Number(timeoutMs) || 5000, 15000));
  const requestHeaders: Record<string, string> = { ...headers };
  if (!Object.keys(requestHeaders).some((k) => k.toLowerCase() === "host")) {
    requestHeaders.Host = parsed.port === 80 || parsed.port === 443 ? parsed.hostname : `${parsed.hostname}:${parsed.port}`;
  }
  const transport = parsed.scheme === "https" ? https : http;
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishReject = () => {
      if (settled) return;
      settled = true;
      reject(new Error("Webhook transport failed."));
    };
    const options: any = {
      method: "POST",
      hostname: parsed.hostname,
      port: parsed.port,
      path: parsed.path,
      headers: requestHeaders,
      timeout,
      lookup: (hostname: string, lookupOptions: any, cb: any) => {
        if (lookupOptions && typeof lookupOptions === "object" && lookupOptions.all) {
          cb(null, [{ address: pinnedIp, family }]);
        } else {
          cb(null, pinnedIp, family);
        }
      },
    };
    if (parsed.scheme === "https" && !net.isIP(parsed.hostname)) {
      options.servername = parsed.hostname;
    }
    const req = transport.request(options, (res) => {
      const status = Number(res.statusCode || 0);
      const declared = Number(res.headers["content-length"] || NaN);
      if (Number.isFinite(declared) && declared > maxResponseBytes) {
        res.destroy();
        if (!settled) {
          settled = true;
          resolve({ status, body: "" });
        }
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ status, body: Buffer.concat(chunks).toString("utf8").slice(0, maxResponseBytes) });
      };
      res.on("data", (chunk: Buffer) => {
        if (total >= maxResponseBytes) {
          res.destroy();
          done();
          return;
        }
        const remaining = maxResponseBytes - total;
        const slice = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
        chunks.push(slice);
        total += slice.length;
        if (total >= maxResponseBytes) {
          res.destroy();
          done();
        }
      });
      res.on("end", done);
      res.on("error", finishReject);
    });
    const timer = setTimeout(() => {
      req.destroy(new Error("Webhook request timed out."));
    }, timeout);
    req.on("timeout", () => req.destroy(new Error("Webhook request timed out.")));
    req.on("error", () => {
      clearTimeout(timer);
      finishReject();
    });
    req.write(bodyBytes);
    req.end();
  });
}

export function webhookReplayKey(signature: string, rawBody: string | Buffer): string {
  const bodyBuf = typeof rawBody === "string" ? Buffer.from(rawBody, "utf8") : rawBody;
  return `${signature}:${crypto.createHash("sha256").update(bodyBuf).digest("hex")}`;
}
