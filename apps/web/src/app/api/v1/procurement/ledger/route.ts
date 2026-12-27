import { NextRequest, NextResponse } from "next/server";
import { sqlOne } from "@/lib/neon";
import { getAuthUser, isBuilder } from "@/lib/server-auth";
import { LedgerReport, LEDGER_EXPORT_LIMIT, LEDGER_MONEY_FIELDS, ledgerCsv } from "@/lib/procurement-ledger";
import { ledgerQuery, LedgerFilterError } from "@/lib/procurement-ledger-query";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const privateHeaders = { "Cache-Control": "private, no-store" };
const json = (body: unknown, status = 200) => NextResponse.json(body, { status, headers: privateHeaders });

export async function GET(request: NextRequest) {
  try {
    const user = await getAuthUser(request);
    if (!user) return json({ detail: "Please sign in as a builder." }, 401);
    // Platform administrators and vendor sessions are not builder ledger users.
    // Account scope comes exclusively from the server-validated session.
    if (user.org_type !== "builder" || !isBuilder(user)) return json({ detail: "Builder account required." }, 403);
    const params = new URL(request.url).searchParams;
    const format = params.get("format");
    if (format && format !== "csv" && format !== "json") return json({ detail: "Invalid report format." }, 400);
    const exportCsv = format === "csv";
    const spec = ledgerQuery(user.org_id, params, exportCsv);
    const raw = await sqlOne<any>(spec.query, spec.params);
    if (!raw) return json({ detail: "Unable to load the procurement ledger. Please retry." }, 503);
    const structured = (value: unknown) => typeof value === "string" ? JSON.parse(value) : value;
    const result: Omit<LedgerReport, "page" | "page_size"> = {
      total: Number(raw.total), totals: structured(raw.totals), rows: structured(raw.rows),
      projects: structured(raw.projects), vendors: structured(raw.vendors),
    };
    if (!Number.isSafeInteger(result.total) || result.total < 0 || !result.totals ||
        !Array.isArray(result.rows) || !Array.isArray(result.projects) || !Array.isArray(result.vendors) ||
        LEDGER_MONEY_FIELDS.some(key => typeof result.totals[key] !== "string" || !/^-?\d+$/.test(result.totals[key]))) {
      throw new Error("Invalid ledger database response.");
    }
    if (exportCsv) {
      if (result.total > LEDGER_EXPORT_LIMIT) {
        return json({ detail: `CSV export is limited to ${LEDGER_EXPORT_LIMIT} orders. Narrow the filters and try again.` }, 422);
      }
      const csv = ledgerCsv(result.rows);
      // Leave headroom under Vercel's 4.5 MB function response limit.
      if (Buffer.byteLength(csv, "utf8") > 4 * 1024 * 1024) return json({ detail: "CSV too large. Narrow the filters and try again." }, 422);
      return new NextResponse(csv, { headers: { ...privateHeaders,
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="procurement-ledger.csv"',
      } });
    }
    return json({ ...result, page: spec.page, page_size: spec.limit });
  } catch (error) {
    if (error instanceof LedgerFilterError) return json({ detail: error.message }, 400);
    // Do not misrepresent an unavailable DB as a zero-filled report.
    return json({ detail: "Unable to load the procurement ledger. Please retry." }, 503);
  }
}
