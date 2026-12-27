"use client";

import React, { useEffect, useRef, useState } from "react";
import { fetchApi } from "@/lib/api";
import { IMPORT_FILE_TOO_LARGE, MAX_IMPORT_BYTES } from "@/lib/catalogue-upload-limits";

interface VendorCatalogManagerProps {
  token: string;
}

const EMPTY_FORM = {
  material_id: "",
  material_label: "",
  product_name: "",
  brand: "",
  specification: "",
  unit: "Bags",
  unit_price_inr: "",
  gst_rate_bps: "1800",
  gst_included: false,
  availability_status: "in_stock",
  min_order_qty: "1",
  delivery_locations: "Nagercoil, Marthandam",
};

export default function VendorCatalogManager({ token }: VendorCatalogManagerProps) {
  const [listings, setListings] = useState<any[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [showForm, setShowForm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [form, setForm] = useState(EMPTY_FORM);

  // Material search autocomplete
  const [matQuery, setMatQuery] = useState("");
  const [matResults, setMatResults] = useState<any[]>([]);

  // Batch 3: File import workflow (Upload -> Preview -> Edit/Reject -> Confirm -> Approval -> Publish)
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [uploadingImport, setUploadingImport] = useState(false);
  const [confirmingImport, setConfirmingImport] = useState(false);
  const [activeBatch, setActiveBatch] = useState<any>(null);
  const [importHistory, setImportHistory] = useState<any[]>([]);
  const [expandedRow, setExpandedRow] = useState<string | null>(null);
  const [rowDrafts, setRowDrafts] = useState<Record<string, any>>({});
  const [showConfirmPreview, setShowConfirmPreview] = useState(false);
  const [confirmKey, setConfirmKey] = useState<string>("");
  const [rowBusy, setRowBusy] = useState<string | null>(null);

  const loadListings = async () => {
    if (!token) return;
    setLoading(true);
    setError(null);
    try {
      const [data, hist] = await Promise.all([
        fetchApi<any[]>("/vendors/me/listings", {
          headers: { Authorization: `Bearer ${token}` },
        }),
        fetchApi<any[]>("/vendors/me/imports", {
          headers: { Authorization: `Bearer ${token}` },
        }).catch(() => []),
      ]);
      setListings(Array.isArray(data) ? data : []);
      setImportHistory(Array.isArray(hist) ? hist : []);
    } catch (err: any) {
      setError(err.message || "Could not load your product catalogue.");
    } finally {
      setLoading(false);
    }
  };

  const uploadAttempt = useRef<{ fingerprint: string; key: string } | null>(null);

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingImport(true);
    setError(null);
    setNotice(null);
    try {
      if (file.size > MAX_IMPORT_BYTES) throw new Error(IMPORT_FILE_TOO_LARGE);
      const buf = await file.arrayBuffer();
      const digest = await crypto.subtle.digest("SHA-256", buf);
      const fingerprint = JSON.stringify([file.name, file.type, Array.from(new Uint8Array(digest)).map((b) => b.toString(16).padStart(2, "0")).join("")]);
      if (uploadAttempt.current?.fingerprint !== fingerprint) {
        uploadAttempt.current = { fingerprint, key: crypto.randomUUID() };
      }
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const contentBase64 = btoa(bin);
      const batch = await fetchApi<any>("/vendors/me/imports/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}`, "Idempotency-Key": uploadAttempt.current!.key },
        body: JSON.stringify({ filename: file.name, content_type: file.type || "", content_base64: contentBase64 }),
      });
      uploadAttempt.current = null;
      setActiveBatch(batch);
      setShowImportPanel(true);
      setExpandedRow(null);
      setRowDrafts({});
      setShowConfirmPreview(false);
      setConfirmKey("");
      setNotice(`Extracted ${batch.total_rows} row(s) (${batch.valid_rows} ready, ${batch.invalid_rows} with errors). Review, correct and explicitly confirm below.`);
      await loadListings();
    } catch (err: any) {
      setError(err.message || "File upload/parsing failed.");
    } finally {
      setUploadingImport(false);
      e.target.value = "";
    }
  };

  const openBatchDetail = async (batchId: string) => {
    const detail = await fetchApi<any>(`/vendors/me/imports/${batchId}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    setActiveBatch(detail);
    setExpandedRow(null);
    setRowDrafts({});
    setShowConfirmPreview(false);
    setConfirmKey("");
    setShowImportPanel(true);
  };

  const refreshActiveBatch = async () => {
    if (!activeBatch) return;
    const updated = await fetchApi<any>(`/vendors/me/imports/${activeBatch.id}`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    setActiveBatch(updated);
  };

  const handleUpdateImportRow = async (rowId: string, patch: any, label = "Row updated and revalidated.") => {
    if (!activeBatch) return;
    setRowBusy(rowId);
    setError(null);
    setNotice(null);
    try {
      await fetchApi(`/vendors/me/imports/${activeBatch.id}/rows/${rowId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(patch),
      });
      await refreshActiveBatch();
      setNotice(label);
      setConfirmKey("");
      setShowConfirmPreview(false);
    } catch (err: any) {
      setError(err.message || "Failed to update preview row.");
    } finally {
      setRowBusy(null);
    }
  };

  const handleRevalidateImport = async () => {
    if (!activeBatch) return;
    setUploadingImport(true);
    setError(null);
    setNotice(null);
    try {
      const updated = await fetchApi<any>(`/vendors/me/imports/${activeBatch.id}/revalidate`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      setActiveBatch(updated);
      setNotice("Revalidated all rows against the current catalogue hierarchy.");
    } catch (err: any) {
      setError(err.message || "Revalidation failed.");
    } finally {
      setUploadingImport(false);
    }
  };

  const handleResolveDuplicate = async (rowId: string, body: any) => {
    if (!activeBatch) return;
    setRowBusy(rowId);
    setError(null);
    setNotice(null);
    try {
      await fetchApi(`/vendors/me/imports/${activeBatch.id}/rows/${rowId}/duplicate-resolution`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(body),
      });
      await refreshActiveBatch();
      setNotice("Duplicate resolution saved.");
      setConfirmKey("");
      setShowConfirmPreview(false);
    } catch (err: any) {
      setError(err.message || "Could not resolve duplicate.");
    } finally {
      setRowBusy(null);
    }
  };

  const handleDownloadSource = async () => {
    if (!activeBatch) return;
    setError(null);
    try {
      const res = await fetchApi<any>(`/vendors/me/imports/${activeBatch.id}/download-url`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      if (!res?.url) throw new Error("Source file URL unavailable");
      const response = await fetch(res.url, { headers: { Authorization: `Bearer ${token}` } });
      if (!response.ok) throw new Error("Could not download source file");
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = activeBatch.filename || "catalogue-source";
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err: any) {
      setError(err.message || "Source file is unavailable.");
    }
  };

  const newIdempotencyKey = () => {
    try {
      if (typeof crypto !== "undefined" && typeof (crypto as any).randomUUID === "function") {
        return (crypto as any).randomUUID();
      }
    } catch {}
    return `imp-${activeBatch?.id || "batch"}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  };

  const handleConfirmImport = async () => {
    if (!activeBatch) return;
    const key = confirmKey || newIdempotencyKey();
    setConfirmKey(key);
    setConfirmingImport(true);
    setError(null);
    try {
      const readyIds = (activeBatch.rows || [])
        .filter((r: any) => r.row_status === "ready" && !["skipped", "rejected"].includes(r.approval_status))
        .map((r: any) => r.workflow_row_id || r.id);
      const res: any = await fetchApi(`/vendors/me/imports/${activeBatch.id}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ confirmed: true, idempotency_key: key, selected_row_ids: readyIds }),
      });
      setNotice(
        `Submitted ${res.confirmed_rows} record(s) for admin approval. Status: ${String(res.submission_status || res.approval_status || "pending_approval").replace(/_/g, " ")}.`
      );
      setShowConfirmPreview(false);
      setConfirmKey("");
      await openBatchDetail(activeBatch.id).catch(() => {});
      await loadListings();
    } catch (err: any) {
      setError(err.message || "Import confirmation failed. Retry with the same confirmation to avoid duplicates.");
    } finally {
      setConfirmingImport(false);
    }
  };

  useEffect(() => {
    loadListings();
  }, [token]);

  const handleMaterialSearch = async (q: string) => {
    setMatQuery(q);
    if (q.trim().length < 2) {
      setMatResults([]);
      return;
    }
    try {
      const res: any = await fetchApi(`/catalogue/materials?q=${encodeURIComponent(q)}&limit=8`);
      setMatResults(res.items || []);
    } catch {
      setMatResults([]);
    }
  };

  const openAddForm = () => {
    setEditingId(null);
    setForm(EMPTY_FORM);
    setMatQuery("");
    setMatResults([]);
    setShowForm(true);
  };

  const openEditForm = (item: any) => {
    setEditingId(item.id);
    setForm({
      material_id: item.material_id || "",
      material_label: item.material_name || "",
      product_name: item.product_name || "",
      brand: item.brand || "",
      specification: item.specification || "",
      unit: item.unit || "Unit",
      unit_price_inr: item.unit_price_paise !== null && item.unit_price_paise !== undefined ? String(item.unit_price_paise / 100) : "",
      gst_rate_bps: item.gst_rate_bps !== null && item.gst_rate_bps !== undefined ? String(item.gst_rate_bps) : "",
      gst_included: Boolean(item.gst_included),
      availability_status: item.availability_status || "in_stock",
      min_order_qty: item.min_order_qty !== null && item.min_order_qty !== undefined ? String(item.min_order_qty) : "",
      delivery_locations: Array.isArray(item.delivery_locations) ? item.delivery_locations.join(", ") : "",
    });
    setMatQuery(item.material_name || "");
    setMatResults([]);
    setShowForm(true);
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!form.product_name.trim()) {
      setError("Product name is required.");
      return;
    }
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      const payload = {
        material_id: form.material_id || null,
        product_name: form.product_name.trim(),
        brand: form.brand.trim() || null,
        specification: form.specification.trim() || null,
        unit: form.unit.trim() || "Unit",
        unit_price_inr: form.unit_price_inr.trim() !== "" ? Number(form.unit_price_inr) : null,
        gst_rate_bps: form.gst_rate_bps.trim() !== "" ? Number(form.gst_rate_bps) : null,
        gst_included: form.gst_included,
        availability_status: form.availability_status,
        min_order_qty: form.min_order_qty.trim() !== "" ? Number(form.min_order_qty) : null,
        delivery_locations: form.delivery_locations
          .split(",")
          .map((x) => x.trim())
          .filter(Boolean),
      };

      if (editingId) {
        await fetchApi(`/vendors/me/listings/${editingId}`, {
          method: "PUT",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
        });
        setNotice("Product listing updated. Any material/brand/price changes require admin approval before builder display.");
      } else {
        await fetchApi("/vendors/me/listings", {
          method: "POST",
          headers: { Authorization: `Bearer ${token}` },
          body: JSON.stringify(payload),
        });
        setNotice("Product listing added and submitted for admin review.");
      }
      setShowForm(false);
      setEditingId(null);
      await loadListings();
    } catch (err: any) {
      setError(err.message || "Could not save product listing.");
    } finally {
      setSaving(false);
    }
  };

  const handleToggleActive = async (item: any) => {
    try {
      const endpoint = item.is_active
        ? `/vendors/me/listings/${item.id}/deactivate`
        : `/vendors/me/listings/${item.id}/activate`;
      await fetchApi(endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
      });
      await loadListings();
    } catch (err: any) {
      setError(err.message || "Failed to toggle listing state.");
    }
  };

  return (
    <div className="space-y-6">
      <div className="bg-white border-4 border-[#2C2624] p-6 shadow-[4px_4px_0px_#2C2624] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#2C2624] pb-3">
          <div>
            <h2 className="text-lg font-black uppercase text-[#2C2624]">
              My Branded Product Listings ({listings.length})
            </h2>
            <p className="text-xs font-bold text-[#2C2624]">
              Manage your actual products, brands, specifications, pricing, GST, MOQ, and delivery towns. Approved listings appear to builders.
            </p>
          </div>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              onClick={() => setShowImportPanel(!showImportPanel)}
              className="px-4 py-2 bg-[#FFE1C3] text-[#2C2624] font-black uppercase text-xs border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
            >
              📥 {showImportPanel ? "Hide Import Panel" : "Import CSV / Excel / PDF"}
            </button>
            <button
              type="button"
              onClick={openAddForm}
              className="px-4 py-2 bg-[#B94D24] text-white font-black uppercase text-xs border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]"
            >
              + Add Product Listing
            </button>
          </div>
        </div>

        {showImportPanel && (
          <div className="p-5 bg-[#B94D24]/40 border-3 border-[#2C2624] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3 border-b-2 border-[#2C2624] pb-2">
              <div>
                <h3 className="text-sm font-black uppercase">Catalogue Bulk Import (CSV, XLSX, XLS, PDF)</h3>
                <p className="text-[11px] font-bold text-[#2C2624]">
                  Max 3 MiB per file. Columns: product_name, brand, unit, price, gst_rate, moq, delivery_locations. Rows require your confirmation before submission.
                </p>
              </div>
              <label className="px-4 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] cursor-pointer hover:bg-[#B94D24] hover:text-white">
                {uploadingImport ? "Extracting Rows..." : "Choose File (.csv, .xlsx, .xls, .pdf)"}
                <input
                  type="file"
                  accept=".csv,.xlsx,.xls,.pdf"
                  disabled={uploadingImport}
                  onChange={handleUploadFile}
                  className="hidden"
                />
              </label>
            </div>

            {activeBatch && (() => {
              const summary = activeBatch.summary || {};
              const rows: any[] = activeBatch.rows || [];
              const subStatus = activeBatch.submission_status || activeBatch.approval_status || "draft";
              const editable = activeBatch.can_edit !== false && !["pending_approval", "approved", "published", "partially_published"].includes(subStatus);
              const readyCount = rows.filter((r: any) => r.row_status === "ready" && !["skipped", "rejected"].includes(r.approval_status)).length;
              const statusColor =
                subStatus === "rejected"
                  ? "bg-[#B94D24] text-white"
                  : subStatus === "correction_requested"
                  ? "bg-[#FFE1C3] text-[#7D301A]"
                  : subStatus === "published" || subStatus === "partially_published" || subStatus === "approved"
                  ? "bg-green-200 text-[#2C2624]"
                  : "bg-white text-[#2C2624]";
              return (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-black uppercase">
                  <span className="flex flex-wrap items-center gap-2">
                    <span>Preview: {activeBatch.filename}</span>
                    <span className={`px-2 py-0.5 border-2 border-[#2C2624] ${statusColor}`}>
                      {String(subStatus).replace(/_/g, " ")}
                    </span>
                    {activeBatch.submitted_at && (
                      <span className="text-[10px] font-bold normal-case">
                        Submitted {new Date(activeBatch.submitted_at).toLocaleString()}
                      </span>
                    )}
                    {activeBatch.storage_object_stored && (
                      <button
                        type="button"
                        onClick={handleDownloadSource}
                        className="px-2 py-0.5 bg-white border border-[#2C2624] text-[10px] font-black uppercase"
                      >
                        ⬇ Source File
                      </button>
                    )}
                  </span>
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={uploadingImport}
                      onClick={handleRevalidateImport}
                      className="px-3 py-1.5 bg-white text-[#2C2624] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                    >
                      {uploadingImport ? "Revalidating..." : "↻ Revalidate"}
                    </button>
                    <button
                      type="button"
                      disabled={confirmingImport || readyCount === 0 || !editable}
                      onClick={() => {
                        setConfirmKey(confirmKey || newIdempotencyKey());
                        setShowConfirmPreview(true);
                      }}
                      className="px-4 py-1.5 bg-[#FFE1C3] text-[#2C2624] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                    >
                      {subStatus === "rejected" || subStatus === "correction_requested"
                        ? `Review & Resubmit (${readyCount})`
                        : `Review & Submit for Approval (${readyCount})`}
                    </button>
                  </div>
                </div>

                {activeBatch.rejection_reason && (
                  <div className="p-3 bg-[#B94D24] border-2 border-[#2C2624] text-xs font-black text-white">
                    Rejection reason: {activeBatch.rejection_reason}
                  </div>
                )}
                {activeBatch.correction_notes && (
                  <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-black text-[#7D301A]">
                    Corrections requested: {activeBatch.correction_notes}
                  </div>
                )}
                {!editable && (
                  <div className="p-2 bg-white border-2 border-[#2C2624] text-[11px] font-bold">
                    This submission is locked while awaiting admin review or after approval/publication.
                  </div>
                )}

                <div className="grid grid-cols-2 md:grid-cols-6 gap-2 text-center">
                  {[
                    ["Total", activeBatch.total_rows ?? summary.total_records ?? rows.length],
                    ["Parsed", summary.parsed_records ?? activeBatch.valid_rows ?? 0],
                    ["Invalid", activeBatch.invalid_rows ?? summary.invalid_records ?? 0],
                    ["Ready", summary.ready_records ?? readyCount],
                    ["Skipped", summary.skipped_records ?? 0],
                    ["Duplicates", summary.duplicate_rows ?? 0],
                  ].map(([label, value]) => (
                    <div key={String(label)} className="bg-white border-2 border-[#2C2624] px-2 py-1.5">
                      <div className="text-[10px] font-black uppercase text-[#2C2624]/70">{label}</div>
                      <div className="text-sm font-black">{String(value)}</div>
                    </div>
                  ))}
                </div>

                {((summary.low_confidence_rows || []).length > 0 ||
                  (summary.unmatched_categories || []).length > 0 ||
                  (summary.missing_required_fields || []).length > 0 ||
                  (summary.extraction_warnings || []).length > 0) && (
                  <div className="p-3 bg-white border-2 border-[#2C2624] text-[11px] font-bold space-y-1">
                    {(summary.low_confidence_rows || []).length > 0 && (
                      <div>
                        <span className="font-black uppercase">Low-confidence rows needing manual verification: </span>
                        {(summary.low_confidence_rows || []).join(", ")}
                      </div>
                    )}
                    {(summary.unmatched_categories || []).length > 0 && (
                      <div>
                        <span className="font-black uppercase">Unmatched categories: </span>
                        {(summary.unmatched_categories || []).join(", ")}
                      </div>
                    )}
                    {(summary.missing_required_fields || []).length > 0 && (
                      <div>
                        <span className="font-black uppercase">Missing required fields: </span>
                        {(summary.missing_required_fields || [])
                          .map((m: any) => `Row ${m.row_number}: ${m.field}`)
                          .join(", ")}
                      </div>
                    )}
                    {(summary.extraction_warnings || []).length > 0 && (
                      <div>
                        <span className="font-black uppercase">Extraction warnings: </span>
                        {(summary.extraction_warnings || [])
                          .slice(0, 8)
                          .map((w: any) => `Row ${w.row_number}: ${w.message}`)
                          .join("; ")}
                      </div>
                    )}
                  </div>
                )}

                {showConfirmPreview && (
                  <div className="p-4 bg-[#FEF7EC] border-3 border-[#2C2624] space-y-2 text-[11px] font-bold">
                    <div className="flex items-center justify-between border-b-2 border-[#2C2624] pb-1">
                      <span className="text-xs font-black uppercase">Final Import Confirmation</span>
                      <button
                        type="button"
                        onClick={() => setShowConfirmPreview(false)}
                        className="px-2 py-0.5 bg-white border border-[#2C2624] text-[10px] font-black uppercase"
                      >
                        Cancel
                      </button>
                    </div>
                    <div>
                      Ready for submission: <b>{readyCount}</b> &bull; Rejected/invalid: <b>{activeBatch.invalid_rows ?? 0}</b> &bull; Skipped:{" "}
                      <b>{summary.skipped_records ?? 0}</b> &bull; Duplicate rows: <b>{summary.duplicate_rows ?? 0}</b>
                    </div>
                    <div>
                      Existing catalogue matches: <b>{(summary.existing_catalogue_matches || []).length}</b> &bull; Proposed new entries:{" "}
                      <b>{(summary.proposed_new_catalogue_entries || []).length}</b>
                    </div>
                    {(summary.duplicate_resolutions || []).length > 0 && (
                      <div>
                        Duplicate resolutions:{" "}
                        {(summary.duplicate_resolutions || [])
                          .map((d: any) => `Row ${d.row_number}: ${d.action}`)
                          .join("; ")}
                      </div>
                    )}
                    {(summary.category_proposals || []).length > 0 && (
                      <div>
                        Category proposals pending admin review:{" "}
                        {(summary.category_proposals || []).map((p: any) => `${p.proposed_name}${p.proposed_parent_name ? ` (${p.proposed_parent_name})` : ""}`).join(", ")}
                      </div>
                    )}
                    {subStatus === "rejected" || subStatus === "correction_requested" ? (
                      <div className="text-[#7D301A]">
                        Only corrected rows are resubmitted. Edit at least one rejected/correction row before resubmitting.
                      </div>
                    ) : (
                      <div>
                        Records are submitted as <b>Pending approval</b>. Nothing is published publicly until an administrator approves and publishes it.
                      </div>
                    )}
                    <button
                      type="button"
                      disabled={confirmingImport || readyCount === 0}
                      onClick={handleConfirmImport}
                      className="px-4 py-1.5 bg-[#B94D24] text-white border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-xs font-black uppercase disabled:opacity-50"
                    >
                      {confirmingImport
                        ? "Submitting..."
                        : subStatus === "rejected" || subStatus === "correction_requested"
                        ? "✓ Confirm & Resubmit for Approval"
                        : "✓ Confirm & Submit for Approval"}
                    </button>
                  </div>
                )}

                {rows.length === 0 ? (
                  <div className="p-4 bg-white border-2 border-[#2C2624] text-xs font-bold">
                    No records were extracted from this file. Check the file format and try uploading again.
                  </div>
                ) : (
                <div className="overflow-x-auto max-h-96 bg-white border-2 border-[#2C2624]">
                  <table className="min-w-full divide-y divide-black text-left text-[11px]">
                    <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                      <tr>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]"># / Source</th>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">Product / Match</th>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">Brand / Unit / Price</th>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">Validation, Duplicates &amp; Status</th>
                        <th className="px-2 py-1.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y border-[#2C2624] font-bold">
                      {rows.map((r: any) => {
                        const rowId = r.id;
                        const expanded = expandedRow === rowId;
                        const draft = rowDrafts[rowId] || {
                          product_name: r.product_name || "",
                          brand: r.brand || "",
                          category_name: r.category_name || "",
                          subcategory_name: r.subcategory_name || "",
                          material_type: r.material_type || "",
                          model_name: r.model_name || "",
                          sku_code: r.sku_code || "",
                          description: r.description || "",
                          specification: r.specification || "",
                          unit: r.unit || "Unit",
                          unit_price_inr: r.unit_price_paise !== null && r.unit_price_paise !== undefined ? String(r.unit_price_paise / 100) : "",
                          gst_rate_bps: r.gst_rate_bps !== null && r.gst_rate_bps !== undefined ? String(r.gst_rate_bps) : "",
                          gst_included: Boolean(r.gst_included),
                          availability_status: r.availability_status || "in_stock",
                          min_order_qty: r.min_order_qty !== null && r.min_order_qty !== undefined ? String(r.min_order_qty) : "",
                          delivery_locations: Array.isArray(r.delivery_locations) ? r.delivery_locations.join(", ") : "",
                        };
                        const setDraft = (key: string, val: any) =>
                          setRowDrafts((prev) => ({ ...prev, [rowId]: { ...draft, [key]: val } }));
                        const skipped = r.approval_status === "skipped" || r.duplicate_action === "skip";
                        return (
                        <React.Fragment key={rowId}>
                        <tr className={r.row_status === "error" || (r.validation_errors || []).length ? "bg-[#B94D24] text-white" : skipped ? "opacity-50" : r.requires_manual_correction ? "bg-[#FFE1C3]" : ""}>
                          <td className="px-2 py-1.5 border-r border-[#2C2624] font-mono">
                            <div>{r.row_number}</div>
                            <div className="text-[9px] font-bold normal-case opacity-80">
                              {r.source_document || activeBatch.filename}
                              {r.source_page ? ` p.${r.source_page}` : ""}
                              {r.source_row_ref ? ` row ${r.source_row_ref}` : ""}
                            </div>
                          </td>
                          <td className="px-2 py-1.5 border-r border-[#2C2624]">
                            <div>{r.product_name || "—"}</div>
                            <div className="text-[10px] mt-0.5">
                              {r.matches?.material_id || r.suggested_material_name
                                ? `Match (${r.match_confidence}): ${r.suggested_material_name || r.matches?.material_id}`
                                : "Unmatched material"}
                              {r.brand ? ` • ${r.brand}` : " • Brand missing"}
                            </div>
                            {(r.category_name || r.subcategory_name) && (
                              <div className="text-[10px]">
                                {r.category_name || "?"}{r.subcategory_name ? ` → ${r.subcategory_name}` : ""}
                              </div>
                            )}
                          </td>
                          <td className="px-2 py-1.5 border-r border-[#2C2624]">
                            {r.brand || "—"} &bull; {r.unit} &bull; {r.unit_price_inr || "On RFQ"}
                            {r.sku_code && <div className="text-[10px]">SKU: {r.sku_code}</div>}
                          </td>
                          <td className="px-2 py-1.5 border-r border-[#2C2624]">
                            <span className="uppercase px-1.5 py-0.5 border border-current text-[9px] mr-1">{r.row_status}</span>
                            <span className="uppercase px-1.5 py-0.5 border border-current text-[9px] mr-1">{r.approval_status || "draft"}</span>
                            {r.requires_manual_correction && <span className="text-[#7D301A] mr-1">Manual verification required</span>}
                            {r.extraction_confidence && r.extraction_confidence !== "high" && (
                              <span className="mr-1">Confidence: {r.extraction_confidence}</span>
                            )}
                            {r.duplicate_flag && (
                              <div>⚠ {r.duplicate_reason} {r.duplicate_action && r.duplicate_action !== "pending" ? `→ ${r.duplicate_action}` : "(unresolved)"}</div>
                            )}
                            {(r.validation_errors || []).length > 0 && (
                              <div>{r.validation_errors.join("; ")}</div>
                            )}
                            {r.approval_reason && <div>Reviewer: {r.approval_reason}</div>}
                            {r.is_corrected && <div className="text-[9px] uppercase">Corrected</div>}
                          </td>
                          <td className="px-2 py-1.5 text-right whitespace-nowrap">
                            <button
                              type="button"
                              onClick={() => setExpandedRow(expanded ? null : rowId)}
                              className="px-2 py-0.5 bg-white text-[#2C2624] border border-[#2C2624] text-[10px] font-black uppercase mr-1"
                            >
                              {expanded ? "Close" : "Inspect / Edit"}
                            </button>
                            {editable && r.approval_status !== "skipped" && (
                              <button
                                type="button"
                                disabled={rowBusy === rowId}
                                onClick={() => handleUpdateImportRow(rowId, { row_status: "rejected" }, `Row ${r.row_number} skipped.`)}
                                className="px-2 py-0.5 bg-[#FFE1C3] text-[#7D301A] border border-[#2C2624] text-[10px] font-black uppercase disabled:opacity-50"
                              >
                                Skip Row
                              </button>
                            )}
                          </td>
                        </tr>
                        {expanded && (
                          <tr>
                            <td colSpan={5} className="p-4 bg-[#FEF7EC] space-y-3">
                              <div className="grid grid-cols-1 md:grid-cols-3 gap-2 text-[11px]">
                                {[
                                  ["product_name", "Product / Material Name"],
                                  ["brand", "Brand / Manufacturer"],
                                  ["category_name", "Category"],
                                  ["subcategory_name", "Subcategory"],
                                  ["material_type", "Material Type"],
                                  ["model_name", "Model / Product Name"],
                                  ["sku_code", "SKU / Product Code"],
                                  ["unit", "Unit"],
                                  ["unit_price_inr", "Unit Price (INR)"],
                                  ["gst_rate_bps", "GST (bps, e.g. 1800)"],
                                  ["min_order_qty", "Min Order Qty"],
                                  ["delivery_locations", "Delivery Locations (comma separated)"],
                                ].map(([key, label]) => (
                                  <label key={key} className="block">
                                    <span className="block text-[10px] font-black uppercase mb-0.5">{label}</span>
                                    <input
                                      type="text"
                                      value={draft[key] ?? ""}
                                      disabled={!editable}
                                      onChange={(e) => setDraft(key, e.target.value)}
                                      className="w-full border-2 border-[#2C2624] px-1.5 py-1 text-[11px] font-bold bg-white disabled:opacity-60"
                                    />
                                  </label>
                                ))}
                                <label className="block">
                                  <span className="block text-[10px] font-black uppercase mb-0.5">Availability</span>
                                  <select
                                    value={draft.availability_status || "in_stock"}
                                    disabled={!editable}
                                    onChange={(e) => setDraft("availability_status", e.target.value)}
                                    className="w-full border-2 border-[#2C2624] px-1.5 py-1 text-[11px] font-bold bg-white disabled:opacity-60"
                                  >
                                    <option value="in_stock">In stock</option>
                                    <option value="made_to_order">Made to order</option>
                                    <option value="limited">Limited</option>
                                    <option value="out_of_stock">Out of stock</option>
                                  </select>
                                </label>
                                <label className="flex items-center gap-2 pt-4 text-[11px] font-bold">
                                  <input
                                    type="checkbox"
                                    checked={Boolean(draft.gst_included)}
                                    disabled={!editable}
                                    onChange={(e) => setDraft("gst_included", e.target.checked)}
                                  />
                                  GST included in price
                                </label>
                                <label className="block md:col-span-2">
                                  <span className="block text-[10px] font-black uppercase mb-0.5">Specification</span>
                                  <textarea
                                    rows={2}
                                    value={draft.specification ?? ""}
                                    disabled={!editable}
                                    onChange={(e) => setDraft("specification", e.target.value)}
                                    className="w-full border-2 border-[#2C2624] px-1.5 py-1 text-[11px] font-bold bg-white disabled:opacity-60"
                                  />
                                </label>
                                <label className="block md:col-span-3">
                                  <span className="block text-[10px] font-black uppercase mb-0.5">Description</span>
                                  <textarea
                                    rows={2}
                                    value={draft.description ?? ""}
                                    disabled={!editable}
                                    onChange={(e) => setDraft("description", e.target.value)}
                                    className="w-full border-2 border-[#2C2624] px-1.5 py-1 text-[11px] font-bold bg-white disabled:opacity-60"
                                  />
                                </label>
                              </div>

                              <div className="text-[10px] font-bold bg-white border border-[#2C2624] p-2 space-y-1">
                                <div>
                                  <b>Original extracted value:</b>{" "}
                                  {JSON.stringify(r.original || r.extracted || {})}
                                </div>
                                {r.is_corrected && r.corrected && (
                                  <div>
                                    <b>Corrected value:</b> {JSON.stringify(r.corrected)}
                                  </div>
                                )}
                                <div>
                                  <b>Source reference:</b> {r.source_document || activeBatch.filename}
                                  {r.source_page ? `, page ${r.source_page}` : ""}
                                  {r.source_row_ref ? `, row ${r.source_row_ref}` : ""}
                                </div>
                                {r.extraction_confidence && <div><b>Extraction confidence:</b> {r.extraction_confidence}</div>}
                                {(r.matching_fields || []).length > 0 && <div><b>Matching fields:</b> {(r.matching_fields || []).join(", ")}</div>}
                              </div>

                              {(r.duplicate_candidates || []).length > 0 && (
                                <div className="space-y-2">
                                  <div className="text-[11px] font-black uppercase">Duplicate candidates</div>
                                  {(r.duplicate_candidates || []).map((c: any, idx: number) => (
                                    <div key={idx} className="p-2 bg-white border-2 border-[#2C2624] text-[10px] font-bold space-y-1">
                                      <div className="flex flex-wrap items-center justify-between gap-2">
                                        <span className="uppercase">
                                          {String(c.type || "duplicate").replace(/_/g, " ")} • confidence: {c.confidence} • suggested: {c.suggested_action}
                                        </span>
                                        {editable && (
                                          <span className="flex flex-wrap gap-1">
                                            <button
                                              type="button"
                                              disabled={rowBusy === rowId}
                                              onClick={() => handleResolveDuplicate(rowId, { action: "skip", target_type: c.target_type, target_id: c.target_id })}
                                              className="px-2 py-0.5 bg-[#FFE1C3] border border-[#2C2624] uppercase"
                                            >
                                              Skip row
                                            </button>
                                            <button
                                              type="button"
                                              disabled={rowBusy === rowId}
                                              onClick={() => handleResolveDuplicate(rowId, { action: "create_new", target_type: c.target_type, target_id: c.target_id })}
                                              className="px-2 py-0.5 bg-white border border-[#2C2624] uppercase"
                                            >
                                              Import as new
                                            </button>
                                            {["vendor_listing", "catalogue_material", "catalogue_product", "orderable_variant"].includes(c.target_type) && (
                                              <button
                                                type="button"
                                                disabled={rowBusy === rowId}
                                                onClick={() =>
                                                  handleResolveDuplicate(rowId, {
                                                    action: c.target_type === "vendor_listing" ? "update_existing" : c.target_type === "catalogue_material" ? "link_existing" : "resolve_existing",
                                                    target_type: c.target_type,
                                                    target_id: c.target_id,
                                                  })
                                                }
                                                className="px-2 py-0.5 bg-[#B94D24] text-white border border-[#2C2624] uppercase"
                                              >
                                                {c.target_type === "vendor_listing" ? "Update existing listing" : "Link / resolve to existing"}
                                              </button>
                                            )}
                                          </span>
                                        )}
                                      </div>
                                      <div>{c.reason}</div>
                                      <div className="grid grid-cols-1 md:grid-cols-2 gap-2">
                                        <div className="p-1 border border-[#2C2624] break-all">
                                          <div className="uppercase text-[9px]">Existing record</div>
                                          {JSON.stringify(c.existing_record || {})}
                                        </div>
                                        <div className="p-1 border border-[#2C2624] break-all">
                                          <div className="uppercase text-[9px]">Uploaded record</div>
                                          {JSON.stringify(c.uploaded_record || {})}
                                        </div>
                                      </div>
                                      {(c.differences || []).length > 0 && (
                                        <div>
                                          <b>Differences:</b>{" "}
                                          {(c.differences || [])
                                            .map((d: any) => `${d.field}: existing=${JSON.stringify(d.existing)} vs uploaded=${JSON.stringify(d.uploaded)}`)
                                            .join("; ")}
                                        </div>
                                      )}
                                    </div>
                                  ))}
                                </div>
                              )}

                              {editable && (
                                <div className="flex flex-wrap gap-2">
                                  <button
                                    type="button"
                                    disabled={rowBusy === rowId}
                                    onClick={() => handleUpdateImportRow(rowId, draft, `Row ${r.row_number} corrected and revalidated.`)}
                                    className="px-3 py-1.5 bg-[#B94D24] text-white border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] text-[11px] font-black uppercase disabled:opacity-50"
                                  >
                                    {rowBusy === rowId ? "Saving..." : "Save Corrections & Revalidate"}
                                  </button>
                                  {r.approval_status === "skipped" && (
                                    <button
                                      type="button"
                                      disabled={rowBusy === rowId}
                                      onClick={() => handleResolveDuplicate(rowId, { action: "pending" })}
                                      className="px-3 py-1.5 bg-white border-2 border-[#2C2624] text-[11px] font-black uppercase"
                                    >
                                      Restore Skipped Row
                                    </button>
                                  )}
                                </div>
                              )}
                            </td>
                          </tr>
                        )}
                        </React.Fragment>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
                )}
              </div>
              );
            })()}

            {importHistory.length > 0 && (
              <div className="pt-2 border-t border-[#2C2624]/20">
                <div className="text-[11px] font-black uppercase mb-1">Import History &amp; Approval Tracking</div>
                <div className="flex flex-wrap gap-2">
                  {importHistory.slice(0, 8).map((b: any) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={() => openBatchDetail(b.id).catch((err: any) => setError(err.message || "Could not load import batch."))}
                      className="px-2.5 py-1 bg-white border border-[#2C2624] text-[10px] font-bold hover:bg-[#FFE1C3] text-left"
                    >
                      <div>{b.filename} ({String(b.file_type || "").toUpperCase()}) &bull; {b.status}</div>
                      <div className="text-[9px] uppercase">
                        Submission: {String(b.submission_status || "draft").replace(/_/g, " ")} ({b.confirmed_rows}/{b.total_rows})
                      </div>
                      {b.rejection_reason && <div className="text-[9px] text-[#7D301A] normal-case">Rejected: {b.rejection_reason}</div>}
                      {b.correction_notes && <div className="text-[9px] text-[#7D301A] normal-case">Correction requested: {b.correction_notes}</div>}
                    </button>
                  ))}
                </div>
              </div>
            )}

            {activeBatch && (activeBatch.history || []).length > 0 && (
              <div className="pt-2 border-t border-[#2C2624]/20">
                <div className="text-[11px] font-black uppercase mb-1">Approval History</div>
                <ul className="space-y-1 text-[10px] font-bold">
                  {(activeBatch.history || []).slice().reverse().map((h: any) => (
                    <li key={h.id} className="bg-white border border-[#2C2624] px-2 py-1">
                      <span className="uppercase font-black">{String(h.action || "").replace(/_/g, " ")}</span>
                      {h.actor_role ? ` • ${h.actor_role}` : ""} • {h.created_at ? new Date(h.created_at).toLocaleString() : ""}
                      {h.reason ? ` • Reason: ${h.reason}` : ""}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {error && (
          <div className="p-3 bg-[#B94D24] border-2 border-[#2C2624] text-xs font-black text-[#7D301A]">
            ⚠ {error}
          </div>
        )}
        {notice && (
          <div className="p-3 bg-[#FFE1C3] border-2 border-[#2C2624] text-xs font-black text-[#7D301A]">
            ✓ {notice}
          </div>
        )}

        {showForm && (
          <form onSubmit={handleSave} className="p-5 bg-[#FEF7EC] border-3 border-[#2C2624] space-y-4">
            <div className="flex items-center justify-between border-b-2 border-[#2C2624] pb-2">
              <h3 className="text-sm font-black uppercase">
                {editingId ? "Edit Product Listing" : "New Product Listing"}
              </h3>
              <button
                type="button"
                onClick={() => setShowForm(false)}
                className="text-xs font-black uppercase px-2 py-0.5 bg-white border border-[#2C2624]"
              >
                Cancel
              </button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              <div className="relative">
                <label className="block text-xs font-black uppercase mb-1">
                  Link Canonical Material (Optional)
                </label>
                <input
                  type="text"
                  value={matQuery}
                  onChange={(e) => {
                    handleMaterialSearch(e.target.value);
                    if (!e.target.value.trim()) setForm({ ...form, material_id: "", material_label: "" });
                  }}
                  placeholder="Search catalogue (e.g. OPC 53 Cement, TMT Bar)"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
                {form.material_id && (
                  <div className="mt-1 text-[10px] font-black text-[#7D301A]">
                    ✓ Linked: {form.material_label || form.material_id}
                  </div>
                )}
                {matResults.length > 0 && (
                  <div className="absolute z-20 left-0 right-0 bg-white border-2 border-[#2C2624] max-h-48 overflow-y-auto shadow-[4px_4px_0px_#2C2624]">
                    {matResults.map((m) => (
                      <button
                        type="button"
                        key={m.id}
                        onClick={() => {
                          setForm({
                            ...form,
                            material_id: m.id,
                            material_label: m.name,
                            product_name: form.product_name || m.name,
                            unit: form.unit || m.unit || "Unit",
                          });
                          setMatQuery(m.name);
                          setMatResults([]);
                        }}
                        className="w-full text-left px-3 py-2 text-xs font-bold border-b border-[#2C2624] hover:bg-[#FFE1C3]"
                      >
                        <div className="font-black">{m.name}</div>
                        <div className="text-[10px] text-[#2C2624]">
                          Default Unit: {m.unit}
                        </div>
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div>
                <label className="block text-xs font-black uppercase mb-1">
                  Product Name *
                </label>
                <input
                  type="text"
                  required
                  value={form.product_name}
                  onChange={(e) => setForm({ ...form, product_name: e.target.value })}
                  placeholder="e.g. UltraTech OPC 53 Grade Cement"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase mb-1">Brand</label>
                <input
                  type="text"
                  value={form.brand}
                  onChange={(e) => setForm({ ...form, brand: e.target.value })}
                  placeholder="e.g. UltraTech, Ramco, JSW"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase mb-1">Unit *</label>
                <input
                  type="text"
                  required
                  value={form.unit}
                  onChange={(e) => setForm({ ...form, unit: e.target.value })}
                  placeholder="Bags, Kg, Tonnes, Nos, Sq.Ft"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
              </div>

              <div>
                <label className="block text-xs font-black uppercase mb-1">Unit Price (INR, Optional)</label>
                <input
                  type="number"
                  step="0.01"
                  min="0"
                  value={form.unit_price_inr}
                  onChange={(e) => setForm({ ...form, unit_price_inr: e.target.value })}
                  placeholder="e.g. 385.00"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-mono font-bold"
                />
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <label className="block text-xs font-black uppercase mb-1">GST Rate</label>
                  <select
                    value={form.gst_rate_bps}
                    onChange={(e) => setForm({ ...form, gst_rate_bps: e.target.value })}
                    className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                  >
                    <option value="">Not specified</option>
                    <option value="0">0% Exempt</option>
                    <option value="500">5% GST</option>
                    <option value="1200">12% GST</option>
                    <option value="1800">18% GST</option>
                    <option value="2800">28% GST</option>
                  </select>
                </div>
                <div className="flex items-end pb-2">
                  <label className="flex items-center gap-2 text-xs font-bold cursor-pointer">
                    <input
                      type="checkbox"
                      checked={form.gst_included}
                      onChange={(e) => setForm({ ...form, gst_included: e.target.checked })}
                      className="w-4 h-4 accent-[#B94D24]"
                    />
                    <span>GST Included</span>
                  </label>
                </div>
              </div>

              <div>
                <label className="block text-xs font-black uppercase mb-1">Availability</label>
                <select
                  value={form.availability_status}
                  onChange={(e) => setForm({ ...form, availability_status: e.target.value })}
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                >
                  <option value="in_stock">In Stock</option>
                  <option value="limited">Limited Stock</option>
                  <option value="made_to_order">Made to Order</option>
                  <option value="out_of_stock">Out of Stock</option>
                </select>
              </div>

              <div>
                <label className="block text-xs font-black uppercase mb-1">Minimum Order Qty</label>
                <input
                  type="number"
                  min="1"
                  value={form.min_order_qty}
                  onChange={(e) => setForm({ ...form, min_order_qty: e.target.value })}
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-mono font-bold"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-black uppercase mb-1">Delivery Locations (comma separated)</label>
                <input
                  type="text"
                  value={form.delivery_locations}
                  onChange={(e) => setForm({ ...form, delivery_locations: e.target.value })}
                  placeholder="Coimbatore, Chennai, Bengaluru, Kochi"
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
              </div>

              <div className="md:col-span-2">
                <label className="block text-xs font-black uppercase mb-1">Specification / Technical Notes</label>
                <textarea
                  rows={2}
                  value={form.specification}
                  onChange={(e) => setForm({ ...form, specification: e.target.value })}
                  placeholder="IS standard, grade, packaging weight, batch details..."
                  className="w-full bg-white border-2 border-[#2C2624] p-2 text-xs font-bold"
                />
              </div>
            </div>

            <div className="flex justify-end gap-2">
              <button
                type="submit"
                disabled={saving}
                className="px-5 py-2 bg-[#2C2624] text-white font-black uppercase text-xs border-2 border-[#2C2624] hover:bg-[#B94D24] hover:text-white"
              >
                {saving ? "Saving..." : editingId ? "Update Listing" : "Save Product Listing"}
              </button>
            </div>
          </form>
        )}

        {loading ? (
          <div className="p-8 text-center text-xs font-black uppercase text-[#2C2624]">
            Loading your product catalogue...
          </div>
        ) : listings.length === 0 ? (
          <div className="p-8 bg-[#FEF7EC] border-2 border-dashed border-[#2C2624] text-center text-xs font-bold text-[#2C2624]">
            You have not added any product listings yet. Add products manually or import your CSV/Excel/PDF rate sheet.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y-2 divide-black text-left text-xs">
              <thead className="bg-[#FEF7EC] font-black uppercase">
                <tr>
                  <th className="px-3 py-2 border-r border-[#2C2624]">Product &amp; Brand</th>
                  <th className="px-3 py-2 border-r border-[#2C2624]">Price / GST</th>
                  <th className="px-3 py-2 border-r border-[#2C2624]">Availability / MOQ</th>
                  <th className="px-3 py-2 border-r border-[#2C2624]">Delivery</th>
                  <th className="px-3 py-2 border-r border-[#2C2624]">Review / State</th>
                  <th className="px-3 py-2 text-right">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y border-[#2C2624] font-bold">
                {listings.map((item) => (
                  <tr key={item.id} className={!item.is_active ? "opacity-60 bg-[#FEF7EC]" : "hover:bg-[#FFE1C3]/40"}>
                    <td className="px-3 py-2.5 border-r border-[#2C2624]">
                      <div className="font-black text-[#2C2624]">{item.product_name}</div>
                      <div className="text-[11px] text-[#2C2624]">
                        {item.brand ? `Brand: ${item.brand}` : "Brand: Unspecified"}
                        {item.material_name ? ` • Material: ${item.material_name}` : ""}
                      </div>
                      {item.specification && (
                        <div className="text-[10px] text-[#2C2624] max-w-xs truncate">{item.specification}</div>
                      )}
                    </td>
                    <td className="px-3 py-2.5 border-r border-[#2C2624] font-mono">
                      <div>{item.unit_price_inr ? `${item.unit_price_inr} / ${item.unit}` : `On RFQ (${item.unit})`}</div>
                      <div className="text-[10px] text-[#2C2624]">
                        {item.gst_rate_bps !== null && item.gst_rate_bps !== undefined
                          ? `GST ${item.gst_rate_bps / 100}% (${item.gst_included ? "Incl." : "Excl."})`
                          : "GST unspecified"}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 border-r border-[#2C2624] uppercase text-[11px]">
                      <div>{item.availability_status}</div>
                      <div className="text-[10px] text-[#2C2624]">MOQ: {item.min_order_qty ?? "—"}</div>
                    </td>
                    <td className="px-3 py-2.5 border-r border-[#2C2624] text-[11px] max-w-xs truncate">
                      {Array.isArray(item.delivery_locations) && item.delivery_locations.length > 0
                        ? item.delivery_locations.join(", ")
                        : "—"}
                    </td>
                    <td className="px-3 py-2.5 border-r border-[#2C2624] uppercase text-[10px]">
                      <span
                        className={`inline-block px-2 py-0.5 border border-[#2C2624] ${
                          item.listing_status === "approved"
                            ? "bg-[#FFE1C3]"
                            : item.listing_status === "rejected"
                            ? "bg-[#FFE1C3]"
                            : "bg-[#FFE1C3]"
                        }`}
                      >
                        {item.listing_status}
                      </span>
                      <div className="mt-1 text-[#2C2624]">
                        {item.is_active ? "Active" : "Inactive"} &bull; {item.updated_at ? String(item.updated_at).split("T")[0] : ""}
                      </div>
                    </td>
                    <td className="px-3 py-2.5 text-right space-x-1.5">
                      <button
                        type="button"
                        onClick={() => openEditForm(item)}
                        className="px-2 py-1 bg-white text-[#2C2624] font-black uppercase text-[10px] border border-[#2C2624] hover:bg-[#FEF7EC]"
                      >
                        Edit
                      </button>
                      <button
                        type="button"
                        onClick={() => handleToggleActive(item)}
                        className="px-2 py-1 bg-[#2C2624] text-white font-black uppercase text-[10px] border border-[#2C2624]"
                      >
                        {item.is_active ? "Deactivate" : "Activate"}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
