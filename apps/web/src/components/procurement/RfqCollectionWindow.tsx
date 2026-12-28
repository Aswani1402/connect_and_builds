"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { fetchApi, getStoredToken } from "@/lib/api";

type WindowData = {
  id: string;
  status: string;
  collection_started_at?: string | null;
  collection_deadline?: string | null;
  collection_original_deadline?: string | null;
};
type Snapshot = WindowData & {
  server_time: string;
  rfq_status: string;
  extensions: { generation: number; created_at: string; previous_deadline: string; new_deadline: string }[];
};

const display = (value: string | number) => new Date(value).toLocaleString(undefined, {
  day: "numeric", month: "short", year: "numeric", hour: "numeric", minute: "2-digit",
  second: "2-digit", timeZoneName: "short",
});

export default function RfqCollectionWindow({ rfq, manage = false, readOnly = false }: { rfq: WindowData; manage?: boolean; readOnly?: boolean }) {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [now, setNow] = useState(Date.now);
  const [offset, setOffset] = useState(0);
  const [minutes, setMinutes] = useState("15");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const path = "/procurement/rfqs/" + encodeURIComponent(rfq.id);
  const refresh = useCallback(async () => {
    const data = await fetchApi<Snapshot>(path + "/digest-status", {
      headers: { Authorization: "Bearer " + getStoredToken() }, cache: "no-store",
    });
    setOffset(Date.parse(data.server_time) - Date.now());
    setSnapshot(data);
  }, [path]);

  useEffect(() => {
    const tick = window.setInterval(() => setNow(Date.now()), 1000);
    const reconnect = () => {
      if (manage) refresh().catch(() => setError("Could not refresh collection details. Please reload."));
      else if (navigator.onLine) window.location.reload();
    };
    if (manage) reconnect();
    window.addEventListener("online", reconnect);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener("online", reconnect);
    };
  }, [manage, refresh]);

  const current = snapshot?.collection_deadline || rfq.collection_deadline;
  const original = snapshot?.collection_original_deadline || rfq.collection_original_deadline;
  if (!current || !Number.isFinite(Date.parse(current))) return null;
  const end = Date.parse(current);
  const clock = now + offset;
  const seconds = Math.max(0, Math.ceil((end - clock) / 1000));
  const time = [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60]
    .map(n => String(n).padStart(2, "0")).join(":");
  const closed = ["closed", "cancelled", "awarded", "superseded", "expired"].includes(snapshot?.rfq_status || rfq.status);
  const state = closed ? "RFQ closed" : !seconds ? "Comparison window ended" : original && end > Date.parse(original) ? "Extended" : "Active";
  const valid = /^\d+$/.test(minutes) && +minutes >= 1 && +minutes <= 1440;

  async function confirm() {
    if (readOnly || closed || busy || !valid || !key) return;
    setBusy(true);
    setError("");
    try {
      const result = await fetchApi<{ warning?: string }>(path + "/extend-collection", {
        method: "POST", headers: { Authorization: "Bearer " + getStoredToken(), "Idempotency-Key": key },
        body: JSON.stringify({ extension_minutes: Number(minutes) }),
      });
      if (result.warning) {
        setError(result.warning);
        setBusy(false);
        return;
      }
      window.location.reload();
    } catch (e) {
      setError(e instanceof Error ? e.message : "Extension could not be confirmed. Retry this request.");
      setBusy(false);
    }
  }

  return <section className="mt-3 space-y-2 border-l-4 border-[#B94D24] bg-[#FEF7EC] p-3 text-xs text-[#2C2624]">
    <div className="flex flex-wrap justify-between gap-2 font-bold">
      <span>Comparison window · {state}</span>
      {!closed && seconds > 0 && <span role="timer" className="font-mono text-[#7D301A]">{time} remaining</span>}
    </div>
    {rfq.collection_started_at && <div>Issued {display(rfq.collection_started_at)}</div>}
    {original && <div>Original comparison deadline <time dateTime={original}>{display(original)}</time></div>}
    <div>Current comparison deadline <time dateTime={current}>{display(current)}</time></div>
    {!manage && <Link className="inline-block font-bold underline" href={"/portal/builder/rfqs/" + rfq.id}>View RFQ details and history</Link>}
    {manage && snapshot?.extensions.map(row => <div key={row.generation} className="border-t pt-2">
      Extended {display(row.created_at)} · {display(row.previous_deadline)} → {display(row.new_deadline)}
    </div>)}
    {manage && snapshot && !closed && !readOnly && (!key ?
      <button type="button" className="bg-[#2C2624] px-3 py-2 font-bold text-white" onClick={() => setKey(crypto.randomUUID())}>Extend comparison window</button>
      : <div className="space-y-2">
        <label>Additional minutes (1–1,440)
          <input type="number" min="1" max="1440" step="1" value={minutes} disabled={busy}
            className="ml-2 w-24 border border-black p-2" onChange={e => { setMinutes(e.target.value); setKey(crypto.randomUUID()); }} />
        </label>
        <div>{valid ? "Proposed deadline " + display(Math.max(clock, end) + Number(minutes) * 60000) : "Enter a whole number from 1 to 1,440."}</div>
        <button type="button" disabled={!valid || busy} onClick={confirm} className="bg-[#7D301A] p-2 font-bold text-white disabled:opacity-50">{busy ? "Saving…" : "Confirm extension"}</button>
        <button type="button" disabled={busy} onClick={() => {setKey(""); setError("");}} className="p-2 underline">Cancel</button>
      </div>)}
    <p className="text-[11px]">Comparison timing does not determine when vendor submissions close.</p>
    {error && <p role="alert" className="text-[#7D301A]">{error}</p>}
  </section>;
}
