"use client";

import React, { useEffect, useState } from "react";
import Link from "next/link";
import { fetchApi } from "@/lib/api";
import IntegrationActivity from "./IntegrationActivity";

const ALL_EVENTS = [
  "rfq.created",
  "rfq.collection_extended",
  "quote.received",
  "rfq.comparison_ready",
  "rfq.completed",
  "purchase_order.created",
  "purchase_order.status_updated",
];

function formatTimestamp(value: string | null | undefined): string {
  if (!value) return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("en-IN", { dateStyle: "medium", timeStyle: "short" });
}

export default function BuilderIntegrationsPage() {
  const [tab, setTab] = useState<"config" | "activity">("config");
  const [token, setToken] = useState<string>("");
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState<string | null>(null);

  const [data, setData] = useState<any>(null);
  const [keyLabel, setKeyLabel] = useState<string>("");
  const [revealedApiKey, setRevealedApiKey] = useState<string | null>(null);
  const [revealedKeyName, setRevealedKeyName] = useState<string>("");
  const [showApiKey, setShowApiKey] = useState(false);
  const [savingWebhook, setSavingWebhook] = useState(false);
  const [generatingKey, setGeneratingKey] = useState(false);
  const [keyToTest, setKeyToTest] = useState("");
  const [keyTestBusy, setKeyTestBusy] = useState(false);
  const [keyTestMessage, setKeyTestMessage] = useState("");
  const [keyTestPassed, setKeyTestPassed] = useState(false);

  const [webhookUrl, setWebhookUrl] = useState<string>("");
  const [webhookEnabled, setWebhookEnabled] = useState<boolean>(true);
  const [webhookEvents, setWebhookEvents] = useState<string[]>(ALL_EVENTS);
  const [revealedWebhookSecret, setRevealedWebhookSecret] = useState<string | null>(null);
  const [customWebhookSecret, setCustomWebhookSecret] = useState<string>("");
  const [testing, setTesting] = useState<boolean>(false);
  const [testResult, setTestResult] = useState<any>(null);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<boolean>(false);

  const [displayName, setDisplayName] = useState<string>("");
  const [comparisonWindow, setComparisonWindow] = useState<string>("60");
  const [savingConfig, setSavingConfig] = useState<boolean>(false);

  const copyText = async (label: string, value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(label);
      setTimeout(() => setCopied(null), 2000);
    } catch {
      setError("Copy failed. Select the value and copy it manually.");
    }
  };

  const loadConfig = async (authToken: string) => {
    try {
      const res: any = await fetchApi("/integrations/config", {
        headers: { Authorization: `Bearer ${authToken}` },
      });
      setData(res);
      const intg = res.integration || {};
      setDisplayName(String(intg.display_name || ""));
      setComparisonWindow(String(intg.comparison_window_minutes ?? 60));
      const ep = Array.isArray(res.webhooks) && res.webhooks[0] ? res.webhooks[0] : null;
      if (ep) {
        setWebhookUrl(ep.url || "");
        setWebhookEnabled(Boolean(ep.is_enabled));
        const savedEvents = Array.isArray(ep.subscribed_events)
          ? ep.subscribed_events.filter((e: any) => ALL_EVENTS.includes(String(e)))
          : [];
        setWebhookEvents(savedEvents.length > 0 ? savedEvents : ALL_EVENTS);
      }
    } catch (err: any) {
      setError(err?.message || "Failed to load integration settings.");
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const t = typeof window !== "undefined" ? localStorage.getItem("nb_token") || "" : "";
    setToken(t);
    if (!t) {
      setLoading(false);
      return;
    }
    loadConfig(t);
  }, []);

  const testApiKey = async (raw: string) => {
    setKeyTestMessage(""); setKeyTestPassed(false); setKeyTestBusy(true);
    try {
      if (!raw || raw !== raw.trim() || raw.toLowerCase().startsWith("bearer ") || raw.includes("…") || raw.includes("...")) {
        throw new Error("Use the complete raw API key only (not its masked prefix, quotes or Bearer).");
      }
      const headers = { Authorization: "Bearer " + raw };
      const auth = await fetch("/api/v1/integrations/auth-check",{headers,cache:"no-store",redirect:"error"});
      const result = await auth.json().catch(()=>({}));
      if (!auth.ok) throw new Error("HTTP "+auth.status+": "+(result.detail || "API authentication failed."));
      if (!data?.organization?.id || result.organization_id !== data.organization.id) {
        throw new Error("This key belongs to another builder organisation. Generate a key in the correct account.");
      }
      // Verify the exact legacy GET path already configured by partner applications.
      const check = await fetch("/api/v1/integrations/purchase-orders",{headers,cache:"no-store",redirect:"error"});
      const response = await check.json().catch(()=>({}));
      if (!check.ok || !Array.isArray(response.purchase_orders)) throw new Error("Purchase-order check failed (HTTP "+check.status+").");
      setKeyTestPassed(true);
      setKeyTestMessage("API key verified for this organisation. HTTP 200 with valid purchase-order JSON. Your external app must now run its own test using this exact raw key.");
      await loadConfig(token);
    } catch(e:any) { setKeyTestMessage(e.message || "API key check failed."); }
    finally { setKeyToTest(""); setKeyTestBusy(false); }
  };

  const handleGenerateKey = async () => {
    setError(null);
    setNotice(null);
    const name = keyLabel.trim();
    if (!name) {
      setError("API key name is required. Enter a name like 'My ERP Integration' so you can identify this key later.");
      return;
    }
    if (name.length > 100) {
      setError("API key name must be 100 characters or fewer.");
      return;
    }
    setGeneratingKey(true);
    try {
      const res: any = await fetchApi("/integrations/api-keys", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ label: name }),
      });
      setRevealedApiKey(res.api_key);
      setRevealedKeyName(name);
      setShowApiKey(false);
      setKeyLabel("");
      setNotice(`API key "${name}" generated. Copy the secret now — it is shown only once and cannot be retrieved again.`);
      await loadConfig(token);
    } catch (err: any) {
      setError(err?.message || "Failed to generate an API key.");
    } finally {
      setGeneratingKey(false);
    }
  };

  const handleRegenerateKey = async (keyId: string, label: string) => {
    setError(null);
    setNotice(null);
    if (!window.confirm("Regenerate this API key? A new secret will be generated and the current key will be revoked immediately. Any systems using the old key will stop working.")) {
      return;
    }
    try {
      const res: any = await fetchApi(`/integrations/api-keys/${encodeURIComponent(keyId)}/regenerate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      setRevealedApiKey(res.api_key);
      setRevealedKeyName(label);
      setShowApiKey(false);
      setNotice("New API key generated. The previous key was revoked immediately. Copy the new secret now — it is shown only once.");
      await loadConfig(token);
    } catch (err: any) {
      setError(err?.message || "Failed to regenerate the API key.");
    }
  };

  const handleRevokeKey = async (keyId: string) => {
    if (!window.confirm("Revoke this API key? Applications using it will lose access immediately.")) return;
    setError(null);
    setNotice(null);
    try {
      await fetchApi(`/integrations/api-keys/${encodeURIComponent(keyId)}/revoke`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      setRevealedApiKey(null);
      setNotice("API key revoked. Requests using it will now be rejected.");
      await loadConfig(token);
    } catch (err: any) {
      setError(err?.message || "Failed to revoke the API key.");
    }
  };

  const handleSaveWebhook = async (rotateSecret = false) => {
    setError(null);
    setNotice(null);
    if (rotateSecret && customWebhookSecret) {
      setError("Clear the custom secret field to generate a new secret instead.");
      return;
    }
    if (rotateSecret && !window.confirm("Rotate the signing secret? Update the receiver before the next delivery.")) return;
    if (customWebhookSecret && data?.webhooks?.[0] &&
        !window.confirm("Replace the current signing secret with the external application-provided value? Update the receiver before the next delivery.")) return;
    setTestResult(null);
    if (webhookEvents.length === 0) {
      setError("Select at least one event for the webhook to receive.");
      return;
    }
    setSavingWebhook(true);
    try {
      const res: any = await fetchApi("/integrations/webhook", {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({
          url: webhookUrl,
          subscribed_events: webhookEvents,
          is_enabled: webhookEnabled,
          rotate_secret: rotateSecret,
          ...(customWebhookSecret ? { signing_secret: customWebhookSecret } : {}),
        }),
      });
      if (res.custom_secret_saved) {
        setRevealedWebhookSecret(null);
        setCustomWebhookSecret("");
      } else if (res.signing_secret) {
        setRevealedWebhookSecret(res.signing_secret);
      }
      setNotice(res.custom_secret_saved ? "Custom webhook signing secret saved securely." : rotateSecret ? "Webhook saved and signing secret rotated." : "Webhook URL saved.");
      await loadConfig(token);
    } catch (err: any) {
      setError(err?.message || "Failed to save the webhook URL.");
    } finally {
      setSavingWebhook(false);
    }
  };

  const handleTestEvent = async () => {
    setError(null);
    setNotice(null);
    setTestResult(null);
    setTesting(true);
    try {
      const res: any = await fetchApi("/integrations/webhook/test", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      setTestResult(res);
      await loadConfig(token);
    } catch (err: any) {
      setTestResult({ status: "failed", error: err?.message || "Test event delivery failed." });
    } finally {
      setTesting(false);
    }
  };

  const handleRetryDelivery = async (deliveryId: string) => {
    setError(null);
    setNotice(null);
    setRetryingId(deliveryId);
    try {
      const res: any = await fetchApi(`/integrations/webhook/deliveries/${encodeURIComponent(deliveryId)}/retry`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      setNotice(
        `Delivery retry completed: ${String(res.status || "unknown")}${
          res.last_http_status ? ` (HTTP ${res.last_http_status})` : ""
        }.`
      );
      await loadConfig(token);
    } catch (err: any) {
      setError(err?.message || "Could not retry this webhook delivery.");
    } finally {
      setRetryingId(null);
    }
  };

  const handleRefresh = async () => {
    if (!token) return;
    setError(null);
    setRefreshing(true);
    await loadConfig(token);
    setRefreshing(false);
  };

  const handleSaveIntegrationConfig = async (patch: Record<string, any>, successMessage: string) => {
    setError(null);
    setNotice(null);
    setSavingConfig(true);
    try {
      await fetchApi("/integrations/config", {
        method: "PATCH",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(patch),
      });
      setNotice(successMessage);
      await loadConfig(token);
    } catch (err: any) {
      setError(err?.message || "Failed to update integration settings.");
    } finally {
      setSavingConfig(false);
    }
  };

  if (loading) {
    return (
      <div className="mx-auto max-w-5xl px-4 py-16 text-center text-sm font-semibold">
        Loading integration settings…
      </div>
    );
  }

  if (!token) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <div className="space-y-4 border-4 border-[#2C2624] bg-white p-8 text-center shadow-[4px_4px_0px_#2C2624]">
          <h1 className="text-xl font-black uppercase">Builder sign-in required</h1>
          <p className="text-xs font-bold text-[#2C2624]">
            Sign in as a Builder or Admin to manage the API key and webhook for your external app.
          </p>
          <Link
            href="/portal/builder"
            className="inline-block border-2 border-[#2C2624] bg-[#B94D24] px-5 py-2.5 text-sm font-semibold text-white shadow-[3px_3px_0px_#2C2624]"
          >
            Go to Builder Portal
          </Link>
        </div>
      </div>
    );
  }

  const apiStatus = data?.api?.status || "unconfigured";
  const apiBaseUrl = data?.api?.api_base_url || null;
  const inboundEndpoints: Array<{ method: string; path: string; description: string }> = data?.api?.inbound_endpoints || [];
  const endpoints = Array.isArray(data?.api_keys) ? data.api_keys : [];
  const activeWebhook = Array.isArray(data?.webhooks) && data.webhooks[0] ? data.webhooks[0] : null;
  const webhookActive = Boolean(activeWebhook && activeWebhook.is_enabled);
  const connection = data?.connection_status || {};
  const isConnected = connection.status === "connected";
  const webhookDirty = !activeWebhook || webhookUrl.trim() !== activeWebhook.url ||
    webhookEnabled !== Boolean(activeWebhook.is_enabled) || Boolean(customWebhookSecret) ||
    [...webhookEvents].sort().join(",") !== [...(activeWebhook.subscribed_events || [])].sort().join(",");
  const authCheckPath = "/integrations/purchase-orders";
  const deliveries: any[] = Array.isArray(data?.recent_deliveries) ? data.recent_deliveries : [];
  const deliveryStatusStyle = (status: string) => {
    const s = String(status || "").toLowerCase();
    if (s === "delivered") return "bg-[#15803D] text-white";
    if (s === "retrying" || s === "pending") return "bg-[#FFE1C3] text-[#2C2624]";
    return "bg-[#B94D24] text-white";
  };

  return (
    <div className="mx-auto max-w-5xl space-y-6 px-4 py-8 sm:px-6 lg:px-8">
      <div className="flex flex-col gap-2 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6 sm:flex-row sm:items-center sm:justify-between">
        <div>
            <div className="mb-1 text-[11px] font-black uppercase tracking-wider text-[#2C2624]">
            Builder Portal → Settings → Integrations
          </div>
          <h1 className="text-2xl font-bold tracking-tight text-[#2C2624]">Builder API Integration</h1>
          <p className="mt-1 text-sm text-[#2C2624]/80">
            Connect your external procurement app. Share our API credentials, then save their webhook.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <span
            className={`border-2 border-[#2C2624] px-3 py-1.5 text-[11px] font-black uppercase ${
              isConnected ? "bg-[#15803D] text-white" : "bg-[#FEF7EC] text-[#2C2624]"
            }`}
          >
            {isConnected ? "Configured" : "Setup incomplete"}
          </span>
          <button
            type="button"
            onClick={handleRefresh}
            disabled={refreshing}
            className="border-2 border-[#2C2624] bg-white px-3 py-1.5 text-sm font-semibold hover:bg-[#FEF7EC] disabled:opacity-50"
          >
            {refreshing ? "Refreshing…" : "Refresh Status"}
          </button>
          <Link
            href="/portal/builder/integrations/documentation"
            className="border-2 border-[#2C2624] bg-[#FEF7EC] px-4 py-2 text-sm font-semibold  hover:bg-white"
          >
            Documentation →
          </Link>
        </div>
      </div>

      {error && (
        <div className="border-2 border-[#2C2624] bg-[#B94D24] p-3 text-sm font-semibold text-white">
          {error}
        </div>
      )}
      {notice && (
        <div className="border-2 border-[#2C2624] bg-[#FFE1C3] p-3 text-sm font-semibold text-[#2C2624]">
          {notice}
        </div>
      )}

      <nav aria-label="Integration views" className="flex flex-wrap gap-2 border-2 border-[#2C2624] bg-white p-2">
        <button type="button" aria-pressed={tab === "config"} onClick={() => setTab("config")} className={tab === "config" ? "border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 font-semibold text-white" : "border-2 border-transparent px-4 py-2 font-semibold hover:bg-[#FEF7EC]"}>API Configuration</button>
        <button type="button" aria-pressed={tab === "activity"} onClick={() => setTab("activity")} className={tab === "activity" ? "border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 font-semibold text-white" : "border-2 border-transparent px-4 py-2 font-semibold hover:bg-[#FEF7EC]"}>Connection &amp; Activity</button>
      </nav>
      {tab === "activity" && <IntegrationActivity data={data} token={token} onRefresh={handleRefresh} refreshing={refreshing} onRetry={handleRetryDelivery} retryingId={retryingId} />}
      {tab === "config" && <>
      {/* A. API CONFIGURATION */}
      <section className="space-y-5 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-3">
          <h2 className="text-lg font-bold">A. API Configuration — share with your external app</h2>
          <span className="border-2 border-[#2C2624] bg-[#FEF7EC] px-2 py-0.5 text-[10px] font-black uppercase">
            {data?.organization?.name || "Builder organisation"}
          </span>
        </div>

        <p className="text-sm text-[#2C2624]/80">Enter these values in your external application's API configuration. The key authorizes that app to access procurement records for your organisation only.</p>
        <div className="grid gap-4 sm:grid-cols-2">
          {[
            ["Integration Name", "Connect and Build – Procurement"],
            ["External Website Name", "Connect and Build"],
            ["Authentication Type", "Bearer token"],
            ["API Secret", "Not required — leave blank"],
            ["Documented Health / Auth Check Path (GET)", authCheckPath],
          ].map(([label, value]) => (
            <div key={label} className="min-w-0 space-y-1">
              <label className="block text-sm font-semibold" htmlFor={"partner-" + label.replace(/[^a-zA-Z0-9]+/g, "-")}>{label}</label>
              <div className="flex gap-2">
                <input id={"partner-" + label.replace(/[^a-zA-Z0-9]+/g, "-")} className="min-w-0 flex-1 border-2 border-[#2C2624] bg-[#FAFAF9] p-2.5 text-sm" readOnly value={value} />
                {label !== "API Secret" && <button type="button" onClick={() => copyText(label, value)} className="border-2 border-[#2C2624] px-3 text-sm font-semibold hover:bg-[#FEF7EC]">{copied === label ? "Copied" : "Copy"}</button>}
              </div>
            </div>
          ))}
        </div>
        <p className="text-xs text-[#2C2624]/70">The authenticated GET check lists purchase orders only; it does not create or change any RFQ. An empty list with HTTP 200 is a successful authentication check. New clients can use /integrations/auth-check to check authentication without loading purchase orders.</p>
        <div className="space-y-3">
          <h3 className="text-sm font-semibold">External API Base URL</h3>

        {apiStatus === "unconfigured" || !apiBaseUrl ? (
          <div className="space-y-2 border-2 border-[#2C2624] bg-[#FEF7EC] p-4">
            <div className="text-sm font-semibold text-[#7D301A]">Configuration required</div>
            <p className="text-xs font-bold text-[#2C2624]">
              The permanent production domain has not been confirmed for this deployment, so no API URL is shown.
              The owner must assign the production domain in Vercel (Project → Settings → Domains) and set the
              non-secret <code>PUBLIC_APP_URL</code> environment variable (for example{" "}
              <code>https://your-domain.example</code>) in the Production environment. The API base URL will then be{" "}
              <code>https://your-domain.example/api/v1</code>.
            </p>
          </div>
        ) : (
          <>
            <p className="mb-3 text-sm leading-6">
              Use a Bearer key from your server. Send a unique Idempotency-Key (up to 128 characters)
              for each new requirement. Retry with the same key and payload. Open the RFQ endpoint
              to retrieve the current line items and purchase order references.
            </p>
            <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
              <input
                type="text"
                readOnly
                aria-label="External API Base URL"
                value={apiBaseUrl}
                onClick={(e) => (e.target as HTMLInputElement).select()}
                className="min-w-0 flex-1 border-2 border-[#2C2624] bg-[#FEF7EC] p-2.5 font-mono text-sm"
              />
              <button
                type="button"
                onClick={() => copyText("api-url", apiBaseUrl)}
                className="border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-2.5 text-sm font-semibold "
              >
                {copied === "api-url" ? "Copied" : "Copy"}
              </button>
            </div>
            {apiStatus === "local" && (
              <p className="text-[10px] font-black uppercase text-[#7D301A]">Local development URL — not for production.</p>
            )}
            {apiStatus === "preview" && (
              <p className="text-[10px] font-black uppercase text-[#7D301A]">
                Preview deployment URL — the permanent production API URL must be confirmed before go-live.
              </p>
            )}
            <p className="text-sm text-[#2C2624]/80">
              Your application sends authenticated procurement requests to these endpoints, using{" "}
              <code>Authorization: Bearer &lt;API key&gt;</code>.
            </p>
            <details className="space-y-2"><summary className="cursor-pointer text-sm font-semibold">View API endpoints</summary><ul className="space-y-1.5">
              {inboundEndpoints.map((endpoint) => (
                <li key={`${endpoint.method}-${endpoint.path}`} className="border-2 border-[#2C2624] bg-[#FEF7EC] p-2 text-xs">
                  <span className="mr-2 font-black">{endpoint.method}</span>
                  <code className="font-mono font-bold">{endpoint.path}</code>
                  <div className="mt-0.5 text-xs font-normal text-[#2C2624]/70">{endpoint.description}</div>
                </li>
              ))}
            </ul></details>
          </>
        )}
        </div>
        <div className="space-y-2">
          <label htmlFor="api-key-name" className="block text-sm font-semibold text-[#2C2624]">
            API Key Name <span className="text-[#B94D24]">*</span>
          </label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input
              id="api-key-name"
              type="text"
              value={keyLabel}
              onChange={(e) => setKeyLabel(e.target.value)}
              placeholder="My Company ERP"
              maxLength={100}
              aria-required="true"
              className="min-w-0 flex-1 border-2 border-[#2C2624] p-2.5 text-sm"
            />
            <button
              type="button"
              onClick={handleGenerateKey}
              disabled={generatingKey || !data}
              className="border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2.5 text-sm font-semibold text-white "
            >
              {generatingKey ? "Generating…" : "Generate API Key"}
            </button>
          </div>
          <p className="text-xs font-normal text-[#2C2624]/60">
            Give this key a name that identifies its purpose (for example, “My ERP Integration”). The name is stored as a label only — it is not the secret key.
          </p>
        </div>

        {revealedApiKey && (
          <div className="space-y-2 border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
            <div className="text-sm font-semibold">New key generated — {revealedKeyName || "API key"} (copy it now; it will not be shown again)</div>
            <div className="flex gap-2">
              <input
                type={showApiKey ? "text" : "password"}
                readOnly
                aria-label="New API key"
                value={revealedApiKey}
                onClick={(e) => (e.target as HTMLInputElement).select()}
                className="min-w-0 flex-1 border-2 border-[#2C2624] bg-white p-2 font-mono text-xs font-bold"
              />
              <button
                type="button"
                onClick={() => copyText("api-key", revealedApiKey)}
                className="border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-2 text-sm font-semibold "
              >
                {copied === "api-key" ? "Copied" : "Copy"}
              </button>
            </div>
            <div className="flex flex-wrap gap-3">
              <button type="button" disabled={keyTestBusy} onClick={()=>testApiKey(revealedApiKey)} className="text-sm font-semibold underline">{keyTestBusy?"Testing…":"Test this API key"}</button>
              <button type="button" onClick={() => setShowApiKey(v => !v)} className="text-sm font-semibold underline">{showApiKey ? "Hide key" : "Show key"}</button>
              <button type="button" onClick={() => copyText("api-key-name", revealedKeyName)} className="text-sm font-semibold underline">{copied === "api-key-name" ? "Name copied" : "Copy API key name"}</button>
              <button type="button" onClick={() => { setRevealedApiKey(null); setShowApiKey(false); }} className="text-sm font-semibold underline">Done — hide permanently</button>
            </div>
            <p className="text-xs">Share the key through a secure channel or enter it directly in your external app. Never paste it into chat or email.</p>
          </div>
        )}

        <div className="space-y-2">
          {endpoints.length === 0 && (
            <p className="text-xs font-bold text-[#2C2624]/70">No API keys yet. Generate one to connect your app.</p>
          )}
          {endpoints.map((k: any) => (
            <div key={k.id} className="flex flex-wrap items-center justify-between gap-2 border-2 border-[#2C2624] p-3 text-xs">
              <div className="space-y-0.5">
                <div className="text-[10px] font-black uppercase text-[#2C2624]">{k.label || "Unnamed key"}</div>
                <div className="font-mono text-[11px] font-black text-[#2C2624]/80">{k.key_prefix}…</div>
                <div className="text-xs font-normal text-[#2C2624]/70">
                  Created {formatTimestamp(k.created_at)} · Last used {formatTimestamp(k.last_used_at)}
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <span
                  className={`border-2 border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${
                    k.is_active ? "bg-[#15803D] text-white" : "bg-[#E5E0D8] text-[#2C2624]/70"
                  }`}
                >
                  {k.is_active ? "Active" : k.revoked_at ? "Revoked" : "Inactive"}
                </span>
                {k.is_active && (
                  <>
                    <button type="button" onClick={() => copyText("key-label-" + k.id, k.label || "")} disabled={!k.label} className="border-2 border-[#2C2624] px-2.5 py-1 text-xs font-semibold">{copied === "key-label-" + k.id ? "Copied" : "Copy name"}</button>
                    <button
                      type="button"
                      onClick={() => handleRegenerateKey(k.id, k.label || "API key")}
                      className="border-2 border-[#2C2624] bg-white px-2.5 py-1 text-[10px] font-black uppercase hover:bg-[#FEF7EC]"
                    >
                      Regenerate
                    </button>
                    <button
                      type="button"
                      onClick={() => handleRevokeKey(k.id)}
                      className="border-2 border-[#2C2624] bg-white px-2.5 py-1 text-[10px] font-black uppercase text-[#7D301A] hover:bg-[#FFE1C3]"
                    >
                      Revoke
                    </button>
                  </>
                )}
              </div>
            </div>
          ))}
        </div>
        <div className="space-y-2 border-2 border-[#2C2624] bg-[#FEF7EC] p-4">
          <h3 className="font-bold">Verify API Key</h3>
          <p className="text-sm">If your external application reports HTTP 401, enter the complete key here to verify it against the current builder organisation and the actual purchase-order endpoint. This check does not create an RFQ.</p>
          <label htmlFor="key-to-verify" className="text-sm font-semibold">Full API key</label>
          <div className="flex flex-col gap-2 sm:flex-row">
            <input id="key-to-verify" type="password" autoComplete="off" spellCheck={false} value={keyToTest} onChange={e=>setKeyToTest(e.target.value)} placeholder="Paste full API key (not the prefix)" className="min-w-0 flex-1 border-2 border-[#2C2624] bg-white p-2.5 text-sm font-mono"/>
            <button type="button" onClick={()=>testApiKey(keyToTest)} disabled={keyTestBusy || !keyToTest || !data} className="border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2.5 text-sm font-bold text-white disabled:opacity-50">{keyTestBusy?"Testing…":"Test API Connection"}</button>
          </div>
          {keyTestMessage && <p role="status" className={"text-sm font-semibold "+(keyTestPassed?"text-green-800":"text-[#7D301A]")}>{keyTestMessage}</p>}
        </div>
        <p className="text-xs font-normal text-[#2C2624]/60">
          Full API keys are shown only once at generation or regeneration. Store the key securely; if it is lost,
          regenerate a new key. Keys are kept only as a SHA-256 hash for authentication. Revoking or regenerating stops
          the old key immediately.
        </p>
      </section>

      {/* 3. BUILDER WEBHOOK URL */}
      <section className="space-y-5 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-3">
          <h2 className="text-lg font-bold">B. External App Webhook Configuration</h2>
          <span
            className={`border-2 border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${
              webhookActive ? "bg-[#FFE1C3]" : "bg-[#FEF7EC] text-[#2C2624]/60"
            }`}
          >
            {webhookActive ? "Active" : "Inactive"}
          </span>
        </div>

        <p className="text-sm text-[#2C2624]/80">
          Paste the webhook URL and signing secret supplied by your external application. Connect and Build sends RFQ, quotation, comparison and purchase order events to this HTTPS receiver.
        </p>

        <div>
          <label htmlFor="amal-webhook-url" className="mb-1 block text-sm font-semibold">External Webhook URL</label>
          <input
            id="amal-webhook-url"
            type="url"
            value={webhookUrl}
            onChange={(e) => setWebhookUrl(e.target.value)}
            placeholder="https://your-app.example/webhooks/connect-and-build"
            className="w-full border-2 border-[#2C2624] p-2.5 font-mono text-sm"
          />
        </div>

        <div className="space-y-1">
          <label htmlFor="custom-webhook-secret" className="block text-sm font-semibold">
            Webhook Signing Secret
          </label>
          <input
            id="custom-webhook-secret"
            type="password"
            autoComplete="new-password"
            spellCheck={false}
            value={customWebhookSecret}
            onChange={(e) => setCustomWebhookSecret(e.target.value)}
            placeholder="Enter the secret supplied by your external app"
            maxLength={512}
            className="w-full border-2 border-[#2C2624] p-2.5 font-mono text-sm"
          />
          <p className="text-xs font-normal text-[#2C2624]/70">
            {activeWebhook?.secret_prefix ? "A signing secret is saved. " : "No signing secret saved yet. "}
            Leave blank to keep your existing secret, or generate one for a new endpoint. Enter an external application-provided
            secret (16–512 UTF-8 bytes) to use it exactly as supplied. It is encrypted and never displayed again.
          </p>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-2 text-sm font-semibold">
          <input
            type="checkbox"
            checked={webhookEnabled}
            onChange={(e) => setWebhookEnabled(e.target.checked)}
            className="h-4 w-4 accent-[#2C2624]"
          />
          Webhook active
        </label>

        <div>
          <div className="mb-2 text-sm font-semibold">Subscribed events</div>
          <div className="grid grid-cols-1 gap-1.5 sm:grid-cols-2">
            {ALL_EVENTS.map((eventName) => {
              const checked = webhookEvents.includes(eventName);
              return (
                <label
                  key={eventName}
                  className="inline-flex cursor-pointer items-center gap-2 border-2 border-[#2C2624] bg-[#FEF7EC] px-2.5 py-1.5 font-mono text-xs font-normal"
                >
                  <input
                    type="checkbox"
                    checked={checked}
                    onChange={(e) =>
                      setWebhookEvents((prev) =>
                        e.target.checked ? [...prev, eventName] : prev.filter((ev) => ev !== eventName)
                      )
                    }
                    className="h-3.5 w-3.5 accent-[#2C2624]"
                  />
                  {eventName}
                </label>
              );
            })}
          </div>
        </div>

        {revealedWebhookSecret && (
          <div className="space-y-2 border-2 border-[#2C2624] bg-[#FFE1C3]/40 p-3">
            <div className="text-sm font-semibold">Signing secret — copy it now, it is shown only once</div>
            <div className="flex gap-2">
              <input
                type="text"
                readOnly
                value={revealedWebhookSecret}
                onClick={(e) => (e.target as HTMLInputElement).select()}
                className="min-w-0 flex-1 border-2 border-[#2C2624] bg-white p-2 font-mono text-xs font-bold"
              />
              <button
                type="button"
                onClick={() => copyText("webhook-secret", revealedWebhookSecret)}
                className="border-2 border-[#2C2624] bg-[#FFE1C3] px-3 py-2 text-sm font-semibold "
              >
                {copied === "webhook-secret" ? "Copied" : "Copy"}
              </button>
            </div>
            <p className="text-xs font-normal text-[#2C2624]/70">
              Verify <code>X-ConnectAndBuilds-Signature</code> using HMAC-SHA256 over the timestamp, a dot, and the exact raw body before parsing each event.
            </p>
          </div>
        )}

        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            onClick={() => handleSaveWebhook(false)}
            disabled={savingWebhook || !data || !webhookUrl.trim()}
            className="border-2 border-[#2C2624] bg-[#B94D24] px-4 py-2 text-sm font-semibold text-white hover:bg-[#7D301A] disabled:opacity-50"
          >
            {savingWebhook ? "Saving…" : "Save Webhook Configuration"}
          </button>
          <button
            type="button"
            onClick={() => handleSaveWebhook(true)}
            disabled={savingWebhook || Boolean(customWebhookSecret) || !activeWebhook}
            className="border-2 border-[#2C2624] bg-white px-4 py-2 text-sm font-semibold hover:bg-[#FEF7EC] disabled:cursor-not-allowed disabled:opacity-60"
          >
            Rotate Signing Secret
          </button>
          <button
            type="button"
            onClick={handleTestEvent}
            disabled={testing || savingWebhook || webhookDirty || !webhookEnabled || !activeWebhook?.is_enabled}
            className="border-2 border-[#2C2624] bg-[#FFE1C3] px-4 py-2 text-sm font-semibold  disabled:cursor-not-allowed disabled:opacity-60"
          >
            {testing ? "Sending…" : "Connect / Test Webhook"}
          </button>
        </div>

        {testResult && (
          <div role="status" className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-xs font-bold text-[#2C2624]">
            Test event: <span className="font-black uppercase">{String(testResult.status || "unknown")}</span>
            {testResult.http_status ? ` · HTTP ${testResult.http_status}` : ""}
            {testResult.error ? ` · ${testResult.error}` : ""}
          </div>
        )}
      </section>

      {/* 0. CONNECTION STATUS */}
      <section className="space-y-5 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-3">
          <h2 className="text-lg font-bold">C. Connection Status</h2>
          <span
            className={`border-2 border-[#2C2624] px-2 py-0.5 text-[10px] font-black uppercase ${
              connection.integration_active ? "bg-[#15803D] text-white" : "bg-[#FEF7EC] text-[#2C2624]"
            }`}
          >
            Integration {connection.integration_active ? "Active" : "Inactive"}
          </span>
        </div>
        <p className="text-sm text-[#2C2624]/80">Configuration is not proof of connection. First run your external app’s authenticated GET test, then the webhook test here. Check both last successful timestamps below.</p>
        <div className="grid grid-cols-1 gap-3 text-sm sm:grid-cols-2">
          <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
            <div className="text-[10px] font-black uppercase text-[#2C2624]/70">API Key Status</div>
            <div className="mt-0.5 font-black text-[#2C2624]">
              {connection.api_key_status === "active"
                ? `Active (${connection.active_api_keys} key${connection.active_api_keys === 1 ? "" : "s"})`
                : "Not configured"}
            </div>
            <div className="mt-1 text-xs font-normal text-[#2C2624]/80">
              Last successful API request: {formatTimestamp(connection.last_successful_api_request)}
            </div>
          </div>
          <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
            <div className="text-[10px] font-black uppercase text-[#2C2624]/70">Webhook Status</div>
            <div className="mt-0.5 font-black text-[#2C2624]">
              {connection.webhook_active ? "Active" : "Not configured"}
            </div>
            <div className="mt-1 text-xs font-normal text-[#2C2624]/80">
              Last successful webhook delivery: {formatTimestamp(connection.last_successful_webhook_delivery)}
            </div>
          </div>
          <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
            <div className="text-[10px] font-black uppercase text-[#2C2624]/70">Configured Callback URL</div>
            <div className="mt-0.5 break-all font-mono text-xs font-normal text-[#2C2624]">
              {connection.callback_url || "No callback URL configured yet"}
            </div>
          </div>
          <div className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3">
            <div className="text-[10px] font-black uppercase text-[#2C2624]/70">Latest Error</div>
            <div className="mt-0.5 break-words text-xs font-normal text-[#2C2624]">
              {connection.last_error ? (
                <>
                  {connection.last_error}
                  {connection.last_error_at && (
                    <span className="block text-xs font-normal text-[#2C2624]/70">
                      Recorded {formatTimestamp(connection.last_error_at)}
                    </span>
                  )}
                </>
              ) : (
                "No delivery errors recorded."
              )}
            </div>
          </div>
        </div>
        {testResult && (
          <div role="status" className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-xs font-bold text-[#2C2624]">
            Latest connection test: <span className="font-black uppercase">{String(testResult.status || "unknown")}</span>
            {testResult.http_status ? ` · HTTP ${testResult.http_status}` : ""}
            {testResult.error ? ` · ${testResult.error}` : ""}
          </div>
        )}
      </section>

      {/* 0b. INTEGRATION SETTINGS */}
      <section className="space-y-5 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-3">
          <h2 className="text-lg font-bold">Integration Settings</h2>
          <span className="text-[10px] font-black uppercase text-[#2C2624]/70">ID: {data?.integration?.id || "—"}</span>
        </div>
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
          <label className="block">
            <div className="mb-1 text-[10px] font-black uppercase text-[#2C2624]/70">Display Name</div>
            <input
              type="text"
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              className="w-full border-2 border-[#2C2624] p-2.5 text-sm"
              placeholder="Integration display name"
            />
          </label>
          <label className="block">
            <div className="mb-1 text-[10px] font-black uppercase text-[#2C2624]/70">Comparison Window (minutes)</div>
            <input
              type="number"
              min={0}
              max={1440}
              value={comparisonWindow}
              onChange={(e) => setComparisonWindow(e.target.value)}
              className="w-full border-2 border-[#2C2624] p-2.5 text-sm"
            />
          </label>
        </div>
        <div className="flex flex-wrap gap-2">
          <button
            type="button"
            disabled={savingConfig}
            onClick={() => handleSaveIntegrationConfig({
              display_name: displayName,
              comparison_window_minutes: Number(comparisonWindow || 60),
            }, "Integration settings saved.")}
            className="border-2 border-[#2C2624] bg-[#2C2624] px-4 py-2 text-sm font-semibold text-white hover:bg-[#B94D24] disabled:opacity-50"
          >
            {savingConfig ? "Saving…" : "Save Settings"}
          </button>
          <button
            type="button"
            disabled={savingConfig}
            onClick={() => handleSaveIntegrationConfig({ is_enabled: !connection.integration_active }, connection.integration_active ? "Integration disabled. Inbound API requests will be rejected until re-enabled." : "Integration enabled.")}
            className="border-2 border-[#2C2624] bg-white px-4 py-2 text-sm font-semibold hover:bg-[#FEF7EC] disabled:opacity-50"
          >
            {connection.integration_active ? "Disable Integration" : "Enable Integration"}
          </button>
        </div>
        <p className="text-xs font-normal text-[#2C2624]/60">
          Disabling the integration blocks inbound authenticated API requests for this organization. Existing credentials remain stored but cannot be used while disabled.
        </p>
      </section>

      {/* 4. WEBHOOK DELIVERY HISTORY */}
      <section className="space-y-5 border-4 border-[#2C2624] bg-white p-5 shadow-[4px_4px_0px_#2C2624] sm:p-6">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b-2 border-[#2C2624] pb-3">
          <h2 className="text-lg font-bold">D. Webhook Delivery History</h2>
          <span className="text-[10px] font-black uppercase text-[#2C2624]/70">
            Latest {Math.min(deliveries.length, 50)} attempts
          </span>
        </div>
        <p className="text-sm text-[#2C2624]/80">
          Shows recent events sent to your callback URL, including HTTP status, last attempt time and safe error details.
          Failed or retrying deliveries can be retried safely; event IDs stay unchanged so your receiver can ignore duplicates.
        </p>

        {deliveries.length === 0 ? (
          <p className="border-2 border-[#2C2624] bg-[#FEF7EC] p-3 text-sm text-[#2C2624]/80">
            No webhook deliveries yet. Save your callback URL and send a test event to verify the connection.
          </p>
        ) : (
          <div className="overflow-x-auto border-2 border-[#2C2624]">
            <table className="min-w-full text-left text-xs">
              <thead className="bg-[#FEF7EC] text-[10px] font-black uppercase text-[#2C2624]">
                <tr>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Event</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Related Record</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Status</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">HTTP</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Attempts</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Last Attempt</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Details</th>
                  <th className="border-b-2 border-[#2C2624] px-3 py-2">Action</th>
                </tr>
              </thead>
              <tbody>
                {deliveries.map((d: any) => {
                  const statusLower = String(d.status || "").toLowerCase();
                  const canRetry = statusLower === "retrying" || statusLower === "failed" || statusLower === "failed_permanent";
                  const lastAttempt = d.delivered_at || d.updated_at || d.created_at;
                  return (
                    <tr key={d.id} className="border-b border-[#2C2624]/20 align-top">
                      <td className="px-3 py-2 font-mono font-bold text-[#2C2624]">{d.event_type}</td>
                      <td className="px-3 py-2 font-bold text-[#2C2624]">
                        <div>{d.entity_type}: {d.entity_id}</div>
                        <div className="text-[10px] font-mono text-[#2C2624]/60">{d.event_id}</div>
                      </td>
                      <td className="px-3 py-2">
                        <span className={`inline-block border border-[#2C2624] px-1.5 py-0.5 text-[10px] font-black uppercase ${deliveryStatusStyle(d.status)}`}>
                          {String(d.status || "unknown").replace(/_/g, " ")}
                        </span>
                      </td>
                      <td className="px-3 py-2 font-mono font-bold text-[#2C2624]">
                        {d.last_http_status !== null && d.last_http_status !== undefined ? d.last_http_status : "—"}
                      </td>
                      <td className="px-3 py-2 font-mono font-bold text-[#2C2624]">{d.attempt_count ?? 0}</td>
                      <td className="px-3 py-2 font-bold text-[#2C2624]">{formatTimestamp(lastAttempt)}</td>
                      <td className="px-3 py-2 max-w-[260px] text-xs font-normal text-[#2C2624]">
                        {d.last_error ? (
                          <span className="break-words">{d.last_error}</span>
                        ) : (
                          <span className="text-[#2C2624]/60">
                            {d.next_retry_at ? `Next retry: ${formatTimestamp(d.next_retry_at)}` : "No errors"}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-2">
                        {canRetry ? (
                          <button
                            type="button"
                            onClick={() => handleRetryDelivery(d.id)}
                            disabled={retryingId === d.id}
                            className="border-2 border-[#2C2624] bg-white px-2.5 py-1 text-[10px] font-black uppercase hover:bg-[#FEF7EC] disabled:opacity-50"
                          >
                            {retryingId === d.id ? "Retrying…" : "Retry"}
                          </button>
                        ) : (
                          <span className="text-xs font-normal text-[#2C2624]/60">—</span>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
      </>}
    </div>
  );
}
