"use client";

import React, { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { API_BASE_URL } from "@/lib/api";
import {
  deriveDigestView,
  sanitizeDigestError,
  type DigestRowPhase,
  type DigestView,
} from "@/components/procurement/digest/digest-status-presenter";

type ErrorKind = "unauthorized" | "forbidden" | "not-found" | "error" | null;

export interface RfqDigestStatusPanelProps {
  rfqId: string;
  /** Builder JWT. When omitted the panel reads nb_token from localStorage. */
  token?: string;
  /** Override the session-authenticated BFF endpoint (defaults to the builder procurement route). */
  endpoint?: string;
  /** Optional RFQ number shown as a heading hint before data loads. */
  rfqNumber?: string;
}

const defaultEndpoint = (rfqId: string) =>
  `${API_BASE_URL}/procurement/rfqs/${encodeURIComponent(rfqId)}/digest-status`;

function badgeClass(phase: DigestRowPhase): string {
  switch (phase) {
    case "delivered":
      return "bg-[#15803D] text-white";
    case "pending":
      return "bg-[#FFE1C3] text-[#2C2624]";
    case "processing":
      return "bg-[#2C2624] text-white";
    case "failed":
      return "bg-[#B94D24] text-white";
    case "superseded":
    case "cancelled":
      return "bg-[#E5E0D8] text-[#2C2624]/70";
    default:
      return "bg-[#FEF7EC] text-[#2C2624]";
  }
}

function Meta({
  label,
  value,
  sub,
  highlight,
  mono,
}: {
  label: string;
  value: React.ReactNode;
  sub?: string | null;
  highlight?: boolean;
  mono?: boolean;
}) {
  return (
    <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
      <div className="text-[10px] font-black uppercase tracking-wider text-[#2C2624]/65">{label}</div>
      <div
        className={`mt-0.5 text-sm font-black text-[#2C2624] ${mono ? "font-mono" : ""} ${
          highlight ? "text-[#15803D]" : ""
        }`}
      >
        {value}
      </div>
      {sub ? <div className="mt-0.5 text-[10px] font-bold text-[#2C2624]/60">{sub}</div> : null}
    </div>
  );
}

export default function RfqDigestStatusPanel({
  rfqId,
  token,
  endpoint,
  rfqNumber,
}: RfqDigestStatusPanelProps) {
  const [view, setView] = useState<DigestView | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [errorKind, setErrorKind] = useState<ErrorKind>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState<number>(0);

  const load = useCallback(
    async (authToken?: string) => {
      setLoading(true);
      setErrorKind(null);
      setErrorMessage(null);

      const resolvedToken =
        authToken ||
        (typeof window !== "undefined" ? localStorage.getItem("nb_token") || "" : "");

      if (!resolvedToken) {
        setLoading(false);
        setErrorKind("unauthorized");
        return;
      }

      const url = endpoint || defaultEndpoint(rfqId);

      try {
        const res = await fetch(url, {
          method: "GET",
          headers: {
            Authorization: `Bearer ${resolvedToken}`,
            Accept: "application/json",
          },
          cache: "no-store",
        });

        if (res.status === 401) {
          setErrorKind("unauthorized");
          setLoading(false);
          return;
        }
        if (res.status === 403) {
          setErrorKind("forbidden");
          setLoading(false);
          return;
        }
        if (res.status === 404) {
          // Cross-organisation and missing RFQs are intentionally indistinguishable,
          // and the session BFF route may not be deployed yet. Never imply success.
          setErrorKind("not-found");
          setLoading(false);
          return;
        }
        if (!res.ok) {
          let detail = `Request failed (HTTP ${res.status}).`;
          try {
            const errJson = await res.json();
            if (errJson?.detail) {
              detail = sanitizeDigestError(errJson.detail) || detail;
            }
          } catch {
            /* non-JSON error body; keep the safe default message */
          }
          setErrorKind("error");
          setErrorMessage(detail);
          setLoading(false);
          return;
        }

        const json = await res.json().catch(() => null);
        const looksLikeError =
          !json || (json.detail && !Array.isArray(json.checkpoints) && !json.rfq_id);
        if (looksLikeError) {
          setErrorKind("error");
          setErrorMessage(sanitizeDigestError(json?.detail) || "Digest status is unavailable.");
          setLoading(false);
          return;
        }

        setView(deriveDigestView(json));
        setLoading(false);
      } catch {
        setErrorKind("error");
        setErrorMessage("Could not load digest status. Check your connection and try again.");
        setLoading(false);
      }
    },
    [rfqId, endpoint]
  );

  useEffect(() => {
    load(token);
  }, [load, token, reloadKey]);

  const refresh = () => setReloadKey((k) => k + 1);

  return (
    <section
      aria-label="RFQ digest and delivery status"
      className="space-y-4 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6"
    >
      <div className="flex flex-wrap items-start justify-between gap-3 border-b-2 border-[#2C2624] pb-3">
        <div>
          <div className="text-[10px] font-black uppercase tracking-wider text-[#2C2624]/60">
            Builder Portal · RFQ · Quote Digest
          </div>
          <h2 className="text-base font-black uppercase tracking-tight text-[#2C2624] sm:text-lg">
            Quote Digest &amp; Delivery Status
          </h2>
        </div>
        <button
          type="button"
          onClick={refresh}
          disabled={loading}
          className="border-2 border-[#2C2624] bg-white px-3 py-1.5 text-[11px] font-black uppercase text-[#2C2624] transition hover:bg-[#FEF7EC] disabled:opacity-50"
        >
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </div>

      {loading && (
        <div role="status" className="py-10 text-center text-xs font-black uppercase text-[#2C2624]/70">
          Loading digest status…
        </div>
      )}

      {!loading && errorKind === "unauthorized" && (
        <div className="space-y-3 border-2 border-[#2C2624] bg-[#FEF7EC] p-5 text-center">
          <p className="text-xs font-black uppercase text-[#2C2624]">Builder sign-in required</p>
          <p className="text-[11px] font-bold text-[#2C2624]/70">
            Sign in to view this RFQ&apos;s digest and webhook delivery status.
          </p>
          <Link
            href="/portal/builder"
            className="inline-block border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 text-xs font-black uppercase text-white shadow-[2px_2px_0px_#2C2624]"
          >
            Go to Builder Portal
          </Link>
        </div>
      )}

      {!loading && (errorKind === "forbidden" || errorKind === "not-found") && (
        <div role="status" className="space-y-2 border-2 border-[#2C2624] bg-[#FEF7EC] p-5">
          <p className="text-xs font-black uppercase text-[#2C2624]">Digest status unavailable</p>
          <p className="text-[11px] font-bold leading-relaxed text-[#2C2624]/80">
            No digest status is available for this RFQ right now. Digest checkpoints are created when
            the quotation collection window is scheduled; if this RFQ predates digest tracking, the
            status service is not yet deployed, or the RFQ belongs to another organisation, nothing is
            shown. An empty status does not mean a digest was delivered.
          </p>
          <button
            type="button"
            onClick={refresh}
            className="border-2 border-[#2C2624] bg-white px-3 py-1.5 text-[11px] font-black uppercase text-[#2C2624] hover:bg-[#FFE1C3]"
          >
            Try again
          </button>
        </div>
      )}

      {!loading && errorKind === "error" && (
        <div role="alert" className="space-y-2 border-2 border-[#7D301A] bg-white p-4">
          <p className="text-xs font-black uppercase text-[#7D301A]">Could not load digest status</p>
          <p className="break-words text-[11px] font-bold text-[#2C2624]">
            {errorMessage || "Unexpected error."}
          </p>
          <button
            type="button"
            onClick={refresh}
            className="border-2 border-[#2C2624] bg-white px-3 py-1.5 text-[11px] font-black uppercase text-[#2C2624] hover:bg-[#FEF7EC]"
          >
            Retry
          </button>
        </div>
      )}

      {!loading && !errorKind && view && (
        <div className="space-y-4">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <Meta label="RFQ" value={view.rfqNumber || rfqNumber || rfqId} mono />
            <Meta label="Collection generation" value={view.generation ?? "—"} />
            <Meta
              label="Collection deadline"
              value={view.collectionDeadline || "Not set"}
              sub={view.extensionCount > 0 ? `Extended ${view.extensionCount} time(s)` : null}
            />
            <Meta label="Next scheduled update" value={view.nextScheduledDigest || "No pending digest"} />
            <Meta
              label="Last successful digest"
              value={view.lastSuccessfulDigest || "No successful delivery yet"}
              highlight={Boolean(view.lastSuccessfulDigest)}
            />
            <Meta label="Final collection status" value={view.finalCollectionStatus} />
            <Meta label="Previous updates" value={`${view.previousUpdates.length} delivered`} />
            <Meta label="Extension history" value={view.extensionHistory.length > 0 ? `${view.extensionHistory.length} extension(s)` : "No extensions"} />
          </div>
          {view.extensionHistory.length > 0 && (
            <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-[11px] text-[#2C2624]">
              <div className="font-black uppercase">Extension history</div>
              <ul className="mt-2 space-y-1">
                {view.extensionHistory.map((e, i) => (
                  <li key={`${e.generation ?? "g"}-${i}`}>
                    Gen {e.generation ?? "—"}: {e.previousDeadline || "—"} → {e.newDeadline || "—"}
                    {e.extendedAt ? ` (${e.extendedAt})` : ""}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {view.isEmpty ? (
            <div className="space-y-2 border-2 border-[#2C2624] bg-[#FEF7EC] p-5 text-center">
              <p className="text-xs font-black uppercase text-[#2C2624]">No digest scheduled yet</p>
              <p className="mx-auto max-w-xl text-[11px] font-bold leading-relaxed text-[#2C2624]/70">
                No quotation digest checkpoints exist for this RFQ. Stage status, quote counts and
                delivery history appear once the collection window schedules digest deliveries. No
                digest has been delivered for this RFQ.
              </p>
            </div>
          ) : (
            <>
              <div className="text-[11px] font-black uppercase tracking-wide text-[#2C2624]/70">
                {view.rows.length} checkpoint(s) · {view.summary.delivered} delivered ·{" "}
                {view.summary.pending} pending · {view.summary.processing} processing ·{" "}
                {view.summary.failed} failed
                {view.summary.superseded > 0 || view.summary.cancelled > 0
                  ? ` · ${view.summary.superseded} superseded · ${view.summary.cancelled} cancelled`
                  : ""}
              </div>

              <div className="overflow-x-auto border-2 border-[#2C2624]">
                <table className="min-w-full text-left text-xs">
                  <thead className="bg-[#FEF7EC] text-[10px] font-black uppercase text-[#2C2624]">
                    <tr>
                      <th className="border-b-2 border-[#2C2624] px-3 py-2">Stage / Schedule</th>
                      <th className="border-b-2 border-[#2C2624] px-3 py-2">Status</th>
                      <th className="border-b-2 border-[#2C2624] px-3 py-2 text-right">New</th>
                      <th className="border-b-2 border-[#2C2624] px-3 py-2 text-right">Revised</th>
                      <th className="border-b-2 border-[#2C2624] px-3 py-2 text-right">Cumulative</th>
                      <th className="border-b-2 border-[#2C2624] px-3 py-2">Delivery / Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {view.rows.map((row) => (
                      <tr key={row.key} className="border-t border-[#2C2624]/20 align-top">
                        <td className="px-3 py-2">
                          <div className="font-black uppercase text-[#2C2624]">{row.stageLabel}</div>
                          <div className="text-[10px] font-bold text-[#2C2624]/60">
                            Gen {row.generation ?? "—"} · Seq {row.sequence}
                          </div>
                          <div className="text-[10px] font-bold text-[#2C2624]/60">
                            Scheduled {row.scheduledAt || "—"}
                          </div>
                        </td>
                        <td className="px-3 py-2">
                          <span
                            className={`inline-block border border-[#2C2624] px-1.5 py-0.5 text-[10px] font-black uppercase ${badgeClass(
                              row.phase
                            )}`}
                          >
                            {row.statusLabel}
                          </span>
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-black text-[#2C2624]">
                          {row.newCount === null ? "—" : row.newCount}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-black text-[#2C2624]">
                          {row.revisedCount === null ? "—" : row.revisedCount}
                        </td>
                        <td className="px-3 py-2 text-right font-mono font-black text-[#2C2624]">
                          {row.cumulativeCount === null ? "—" : row.cumulativeCount}
                        </td>
                        <td className="max-w-[280px] px-3 py-2">
                          {row.phase === "delivered" ? (
                            <span className="text-[11px] font-bold text-[#15803D]">
                              Delivered{row.deliveredAt ? ` · ${row.deliveredAt}` : ""}
                            </span>
                          ) : row.lastError ? (
                            <span className="block break-words text-[11px] font-bold text-[#7D301A]">
                              {row.lastError}
                            </span>
                          ) : row.phase === "failed" ? (
                            <span className="text-[11px] font-bold text-[#7D301A]">Delivery failed.</span>
                          ) : (
                            <span className="text-[11px] font-bold text-[#2C2624]/50">
                              {row.phase === "superseded"
                                ? "Superseded by a newer collection generation."
                                : row.phase === "cancelled"
                                ? "Cancelled."
                                : row.phase === "processing"
                                ? "Digest is being prepared or delivered."
                                : "Waiting for delivery."}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>

              <p className="text-[10px] font-bold leading-relaxed text-[#2C2624]/55">
                Quote counts finalize only after a digest is confirmed delivered. Scheduled digests
                show &ldquo;—&rdquo; until then; an empty or unpopulated schedule is not a successful
                delivery.
              </p>
            </>
          )}
        </div>
      )}
    </section>
  );
}
