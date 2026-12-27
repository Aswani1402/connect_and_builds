import crypto from "crypto";
import { AsyncLocalStorage } from "node:async_hooks";

const CONNECTION_STRING: string | undefined = [
  process.env.DATABASE_URL,
  process.env.POSTGRES_URL,
  process.env.DATABASE_URL_UNPOOLED,
  process.env.POSTGRES_URL_NON_POOLING,
  process.env.NEON_DATABASE_URL,
  process.env.NEON_POSTGRES_URL,
].find((v): v is string => typeof v === "string" && v.trim().length > 0);

export function dbConfigured(): boolean {
  return Boolean(CONNECTION_STRING);
}

function sqlEndpoint(): string {
  const raw = CONNECTION_STRING as string;
  const withProto = /^postgres(ql)?:\/\//.test(raw) ? raw : `postgresql://${raw}`;
  const url = new URL(withProto);
  return `https://${url.host}/sql`;
}

export type SqlFailureKind =
  | "constraint"
  | "database"
  | "transport"
  | "timeout"
  | "http_transient"
  | "invalid_response";

export interface SqlOptions {
  /** Override SQL auto-detection. Explicit `false` forbids any retry. */
  readOnly?: boolean;
  /** Optional override for base backoff delay (ms) between retries (primarily for tests). */
  retryDelayMs?: number;
  /** Optional custom fetch function (primarily for tests). */
  fetchImpl?: typeof fetch;
}

export class NeonSqlError extends Error {
  code?: string;
  constraint?: string;
  detail?: string;
  httpStatus?: number;
  readonly isWriteOperation: boolean;
  readonly failureKind: SqlFailureKind;
  readonly retryable: boolean;
  readonly definiteFailure: boolean;
  readonly commitOutcomeUncertain: boolean;

  constructor(
    message: string,
    opts: {
      code?: string;
      constraint?: string;
      detail?: string;
      httpStatus?: number;
      isWriteOperation: boolean;
      failureKind: SqlFailureKind;
      retryable: boolean;
      definiteFailure: boolean;
      commitOutcomeUncertain: boolean;
    }
  ) {
    super(message);
    this.name = "NeonSqlError";
    if (opts.code) this.code = opts.code;
    if (opts.constraint) this.constraint = opts.constraint;
    if (opts.detail) this.detail = opts.detail;
    if (opts.httpStatus !== undefined) this.httpStatus = opts.httpStatus;
    this.isWriteOperation = opts.isWriteOperation;
    this.failureKind = opts.failureKind;
    this.retryable = opts.retryable;
    this.definiteFailure = opts.definiteFailure;
    this.commitOutcomeUncertain = opts.commitOutcomeUncertain;
  }
}

function stripSqlCommentsAndLiterals(query: string): string {
  return String(query || "")
    .replace(/\/\*[\s\S]*?\*\//g, " ")
    .replace(/--[^\r\n]*/g, " ")
    .replace(/\$([a-zA-Z_][a-zA-Z0-9_]*)?\$[\s\S]*?\$\1\$/g, " '' ")
    .replace(/'(?:''|[^'])*'/g, " '' ");
}

/**
 * Determine whether a SQL statement is strictly read-only.
 * Rejects writable CTEs (`WITH ... INSERT/UPDATE/DELETE/MERGE`), locking reads (`FOR UPDATE`),
 * DDL, multi-statement batches, and any statement containing DML keywords outside comments/literals.
 */
export function isReadOnlySql(query: string): boolean {
  const cleaned = stripSqlCommentsAndLiterals(query).trim();
  if (!cleaned) return false;
  const withoutTrailingSemi = cleaned.replace(/;+\s*$/, "");
  if (withoutTrailingSemi.includes(";")) return false;
  if (!/^(?:\(+\s*)?(?:select|with)\b/i.test(withoutTrailingSemi)) {
    return false;
  }
  if (
    /\b(?:insert|update|delete|merge|returning|create|alter|drop|truncate|copy|call|do|grant|revoke|lock)\b/i.test(
      withoutTrailingSemi
    ) ||
    /\bfor\s+(?:update|no\s+key\s+update|share|key\s+share)\b/i.test(withoutTrailingSemi)
  ) {
    return false;
  }
  return true;
}

let _localPgPool: any = null;
let _transactionPool: any = null;

interface TransactionScope {
  client: any;
  active: boolean;
  failure: unknown;
  afterCommit: Array<() => Promise<unknown>>;
}

const transactionScope = new AsyncLocalStorage<TransactionScope>();

/**
 * The Neon HTTP endpoint executes independent queries, so BEGIN/COMMIT across
 * multiple sql() HTTP calls cannot provide a transaction. Use the existing pg
 * driver on the Node.js runtime for explicitly transactional workflows, with
 * one checked-out PostgreSQL connection for every read, lock and write.
 * Do not fall back to HTTP or automatically retry a transaction.
 */
export async function withSqlTransaction<T>(work: () => Promise<T>): Promise<T> {
  const existing = transactionScope.getStore();
  if (existing) {
    if (!existing.active) throw new Error("Transaction is no longer active.");
    return work();
  }
  if (!CONNECTION_STRING) throw new Error("Database is not configured on the server.");
  // The pg driver honors the SSL/channel-binding parameters in the configured
  // connection string. Local loopback tests may use an unencrypted local URL.
  // @ts-ignore - pg has no type declaration in the current project
  const pg = await import("pg");
  if (!_transactionPool) {
    _transactionPool = new pg.Pool({
      connectionString: CONNECTION_STRING,
      max: 2,
      connectionTimeoutMillis: 10_000,
      idleTimeoutMillis: 10_000,
      enableChannelBinding: true,
      // Keep calendar dates as YYYY-MM-DD instead of local-time Date objects.
      // A UTC conversion must never change a receipt's calendar date.
      types: {
        getTypeParser: (oid: number, format: "text" | "binary") =>
          oid === 1082 && format !== "binary" ? (value: string) => value : pg.types.getTypeParser(oid, format),
      },
    });
    _transactionPool.on("error", () => {
      // An idle disconnected client is removed by pg; never retry a write.
    });
  }
  const client = await _transactionPool.connect();
  const scope: TransactionScope = { client, active: true, failure: null, afterCommit: [] };
  let result: T;
  let committing = false;
  let destroy = false;
  try {
    await client.query("BEGIN");
    await client.query("SET LOCAL lock_timeout = '8s'");
    await client.query("SET LOCAL statement_timeout = '20s'");
    result = await transactionScope.run(scope, work);
    // PostgreSQL marks a transaction failed after a rejected statement. Some
    // legacy helpers catch errors for old-schema fallback; never treat such a
    // failed transaction's COMMIT (which can actually ROLLBACK) as success.
    if (scope.failure) throw scope.failure;
    committing = true;
    const committed = await client.query("COMMIT");
    if (committed.command !== "COMMIT") {
      committing = false;
      throw new Error("PostgreSQL did not commit the transaction.");
    }
  } catch (err: any) {
    try {
      await client.query("ROLLBACK");
    } catch {
      destroy = true;
    }
    // Transport failure at COMMIT is ambiguous. Report uncertainty through the
    // existing API 503 contract instead of attempting to re-run business writes.
    if (committing && (!err?.code || /^(08|57P0)/.test(String(err.code)) || !/^[0-9A-Z]{5}$/.test(String(err.code)))) {
      destroy = true;
      throw new NeonSqlError("Transaction commit outcome could not be confirmed.", {
        isWriteOperation: true,
        failureKind: "transport",
        retryable: false,
        definiteFailure: false,
        commitOutcomeUncertain: true,
      });
    }
    throw err;
  } finally {
    scope.active = false;
    client.release(destroy);
  }
  // No downstream network I/O may occur before a successful commit.
  for (const callback of scope.afterCommit) {
    try { await callback(); } catch { /* Existing best-effort delivery semantics. */ }
  }
  return result!;
}

/** Defer side-effects which must observe committed database state. */
export async function afterSqlCommit(callback: () => Promise<unknown>): Promise<void> {
  const scope = transactionScope.getStore();
  if (scope?.active) {
    scope.afterCommit.push(callback);
    return;
  }
  await callback();
}


function isLocalPgUrl(urlStr: string): boolean {
  try {
    const withProto = /^postgres(ql)?:\/\//.test(urlStr) ? urlStr : `postgresql://${urlStr}`;
    const u = new URL(withProto);
    return ["localhost", "127.0.0.1", "::1"].includes(u.hostname);
  } catch {
    return false;
  }
}

async function localPgSql<T = any>(query: string, params: any[] = []): Promise<T[]> {
  // Test-only local adapter. Never used for production Neon HTTP.
  // @ts-ignore - optional local test dependency
  const pg = await import("pg");
  if (!_localPgPool) {
    _localPgPool = new pg.Pool({ connectionString: CONNECTION_STRING, max: 5 });
  }
  const res = await _localPgPool.query(query, params);
  return (res.rows || []) as T[];
}

export async function sql<T = any>(
  query: string,
  params: any[] = [],
  options: SqlOptions = {}
): Promise<T[]> {
  if (!CONNECTION_STRING) {
    throw new Error(
      "Database is not configured on the server. Add DATABASE_URL (Neon Postgres) to the deployment environment."
    );
  }

  const scope = transactionScope.getStore();
  if (scope) {
    if (!scope.active) throw new Error("Transaction is no longer active.");
    if (scope.failure) throw scope.failure;
    try {
      return (await scope.client.query(query, params)).rows as T[];
    } catch (error) {
      scope.failure = error;
      throw error;
    }
  }

  // Only pure, non-locking read queries are eligible for automatic retries.
  // Any write—including writable WITH CTEs—is executed strictly once so uncertain
  // network or HTTP 5xx failures cannot replay committed mutations.
  const isRead = options.readOnly === false ? false : isReadOnlySql(query);
  const isWriteOperation = !isRead;
  const maxAttempts = isRead ? 3 : 1;
  const baseDelayMs = options.retryDelayMs ?? 250;
  const fetchFn = options.fetchImpl ?? fetch;
  let lastError: unknown = new Error("Database request failed");

  // Strictly local test-only adapter (explicit opt-in). Production Neon HTTP path remains default.
  if (process.env.LOCAL_SQL_ADAPTER === "postgres" && isLocalPgUrl(CONNECTION_STRING)) {
    return localPgSql<T>(query, params);
  }

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    let shouldRetry = false;
    try {
      const res = await fetchFn(sqlEndpoint(), {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Neon-Connection-String": CONNECTION_STRING,
          "Neon-Array-Mode": "false",
        },
        body: JSON.stringify({ query, params }),
        cache: "no-store",
      });

      const text = await res.text();
      let data: any = {};
      let jsonValid = true;
      try {
        data = text ? JSON.parse(text) : {};
      } catch {
        jsonValid = false;
        data = { message: text };
      }

      if (res.ok && jsonValid && !data.message) {
        return (data.rows || []) as T[];
      }

      const pgCode = data && typeof data === "object" && data.code ? String(data.code) : undefined;
      const pgConstraint =
        data && typeof data === "object" && data.constraint ? String(data.constraint) : undefined;
      const pgDetail = data && typeof data === "object" && data.detail ? String(data.detail) : undefined;
      const errMessage =
        (data && typeof data === "object" && data.message) ||
        `Database request failed (HTTP ${res.status})`;

      if (!jsonValid && res.ok) {
        const invalidErr = new NeonSqlError("Invalid JSON response received from Neon SQL endpoint.", {
          httpStatus: res.status,
          isWriteOperation,
          failureKind: "invalid_response",
          retryable: isRead,
          definiteFailure: false,
          commitOutcomeUncertain: isWriteOperation,
        });
        lastError = invalidErr;
        if (!invalidErr.retryable || attempt === maxAttempts - 1) {
          throw invalidErr;
        }
        shouldRetry = true;
      } else {
        const isTransientHttp = res.status >= 500 || res.status === 429;
        const isSqlOrClientFailure = !isTransientHttp || Boolean(pgCode);
        const failureKind: SqlFailureKind = pgCode?.startsWith("23")
          ? "constraint"
          : isSqlOrClientFailure
          ? "database"
          : "http_transient";

        // Definite database rejections (constraint violations, SQL errors, 4xx) are never retried,
        // even for read queries. Write transient 5xx/429 failures are never retried because
        // PostgreSQL may have already committed before the HTTP error occurred.
        const retryable = isRead && !isSqlOrClientFailure && isTransientHttp;
        const errObj = new NeonSqlError(String(errMessage), {
          code: pgCode,
          constraint: pgConstraint,
          detail: pgDetail,
          httpStatus: res.status,
          isWriteOperation,
          failureKind,
          retryable,
          definiteFailure: isSqlOrClientFailure,
          commitOutcomeUncertain: isWriteOperation && !isSqlOrClientFailure,
        });
        lastError = errObj;
        if (!retryable || attempt === maxAttempts - 1) {
          throw errObj;
        }
        shouldRetry = true;
      }
    } catch (error: any) {
      if (error instanceof NeonSqlError) {
        lastError = error;
        if (!error.retryable || attempt === maxAttempts - 1) {
          throw error;
        }
        shouldRetry = true;
      } else {
        const name = String(error?.name || "");
        const msg = String(error?.message || "Network transport failure");
        const isTimeout = name === "AbortError" || name === "TimeoutError" || /timed?\s*out/i.test(msg);
        const transportErr = new NeonSqlError(msg, {
          isWriteOperation,
          failureKind: isTimeout ? "timeout" : "transport",
          retryable: isRead,
          definiteFailure: false,
          commitOutcomeUncertain: isWriteOperation,
        });
        lastError = transportErr;
        if (!transportErr.retryable || attempt === maxAttempts - 1) {
          throw transportErr;
        }
        shouldRetry = true;
      }
    }

    if (shouldRetry && baseDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, baseDelayMs * (attempt + 1)));
    }
  }

  throw lastError;
}

export async function sqlOne<T = any>(
  query: string,
  params: any[] = [],
  options: SqlOptions = {}
): Promise<T | null> {
  const rows = await sql<T>(query, params, options);
  return rows.length > 0 ? rows[0] : null;
}

export function num(value: any): number {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return value;
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

export function iso(value: any): string | null {
  if (!value) return null;
  if (value instanceof Date) return value.toISOString();
  const s = String(value);
  return s.includes("T") ? s : s.replace(" ", "T");
}

export function money(paise: any): string {
  const value = num(paise) / 100;
  return `₹${value.toLocaleString("en-IN", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

const B32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function ulid(): string {
  let millis = Date.now();
  let time = "";
  for (let i = 0; i < 10; i++) {
    time = B32[millis % 32] + time;
    millis = Math.floor(millis / 32);
  }
  const bytes = crypto.randomBytes(16);
  let rand = "";
  for (let i = 0; i < 16; i++) {
    rand += B32[bytes[i] % 32];
  }
  return time + rand;
}

export function newId(prefix: string): string {
  return `${prefix}_${ulid()}`.slice(0, 36);
}

export function todayCode(prefix: string): string {
  const now = new Date();
  const y = now.getUTCFullYear();
  const m = String(now.getUTCMonth() + 1).padStart(2, "0");
  const d = String(now.getUTCDate()).padStart(2, "0");
  return `${prefix}-${y}${m}${d}-`;
}

export function yearPrefix(prefix: string): string {
  return `${prefix}-${new Date().getUTCFullYear()}-`;
}

export function isUniqueViolation(error: any, tokens: string[] = []): boolean {
  const code = String(error?.code || "");
  const constraint = String(error?.constraint || "").toLowerCase();
  const detail = String(error?.detail || "").toLowerCase();
  const msg = String(error?.message || "").toLowerCase();
  const combined = `${constraint} ${detail} ${msg}`;
  const isUnique =
    code === "23505" ||
    combined.includes("duplicate key value violates unique constraint") ||
    combined.includes("unique constraint");
  if (!isUnique) return false;
  if (tokens.length === 0) return true;
  return tokens.some((tok) => combined.includes(tok.toLowerCase()));
}

export async function nextSequential(prefix: string, table: string, column: string): Promise<string> {
  const rows = await sql<Record<string, any>>(
    `select ${column} as code from ${table} where ${column} like $1`,
    [`${prefix}%`]
  );
  let max = 0;
  for (const row of rows) {
    const value = String(row.code || "");
    if (!value.startsWith(prefix)) continue;
    const suffix = value.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const n = parseInt(suffix, 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return `${prefix}${String(max + 1).padStart(4, "0")}`;
}

export async function nextSequential3(prefix: string, table: string, column: string): Promise<string> {
  const rows = await sql<Record<string, any>>(
    `select ${column} as code from ${table} where ${column} like $1`,
    [`${prefix}%`]
  );
  let max = 0;
  for (const row of rows) {
    const value = String(row.code || "");
    if (!value.startsWith(prefix)) continue;
    const suffix = value.slice(prefix.length);
    if (/^\d+$/.test(suffix)) {
      const n = parseInt(suffix, 10);
      if (Number.isFinite(n) && n > max) max = n;
    }
  }
  return `${prefix}${String(max + 1).padStart(3, "0")}`;
}
