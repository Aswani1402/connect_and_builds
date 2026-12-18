"use client";

import React, { useEffect, useState } from "react";
import { fetchApi } from "@/lib/api";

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

  // Batch 3: File import workflow (Upload -> Preview -> Edit/Reject -> Confirm)
  const [showImportPanel, setShowImportPanel] = useState(false);
  const [uploadingImport, setUploadingImport] = useState(false);
  const [confirmingImport, setConfirmingImport] = useState(false);
  const [activeBatch, setActiveBatch] = useState<any>(null);
  const [importHistory, setImportHistory] = useState<any[]>([]);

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

  const handleUploadFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploadingImport(true);
    setError(null);
    setNotice(null);
    try {
      const buf = await file.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      const contentBase64 = btoa(bin);
      const batch = await fetchApi<any>("/vendors/me/imports/upload", {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ filename: file.name, content_base64: contentBase64 }),
      });
      setActiveBatch(batch);
      setShowImportPanel(true);
      setNotice(`Extracted ${batch.total_rows} row(s) (${batch.valid_rows} ready, ${batch.invalid_rows} with errors). Review & confirm below.`);
      await loadListings();
    } catch (err: any) {
      setError(err.message || "File upload/parsing failed.");
    } finally {
      setUploadingImport(false);
      e.target.value = "";
    }
  };

  const handleUpdateImportRow = async (rowId: string, patch: any) => {
    if (!activeBatch) return;
    try {
      await fetchApi(`/vendors/me/imports/${activeBatch.id}/rows/${rowId}`, {
        method: "PUT",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify(patch),
      });
      const updated = await fetchApi<any>(`/vendors/me/imports/${activeBatch.id}`, {
        headers: { Authorization: `Bearer ${token}` },
      });
      setActiveBatch(updated);
    } catch (err: any) {
      setError(err.message || "Failed to update preview row.");
    }
  };

  const handleConfirmImport = async () => {
    if (!activeBatch) return;
    setConfirmingImport(true);
    setError(null);
    try {
      const readyIds = (activeBatch.rows || [])
        .filter((r: any) => r.row_status === "ready")
        .map((r: any) => r.id);
      const res: any = await fetchApi(`/vendors/me/imports/${activeBatch.id}/confirm`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ selected_row_ids: readyIds }),
      });
      setNotice(`Confirmed ${res.confirmed_rows} listing(s) into your catalogue (pending admin review).`);
      setActiveBatch(null);
      setShowImportPanel(false);
      await loadListings();
    } catch (err: any) {
      setError(err.message || "Import confirmation failed.");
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
                  Max 5 MB. Columns: product_name, brand, unit, price, gst_rate, moq, delivery_locations. Rows require your confirmation before submission.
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

            {activeBatch && (
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-black uppercase">
                  <span>
                    Preview: {activeBatch.filename} &bull; {activeBatch.valid_rows} ready / {activeBatch.invalid_rows} errors
                  </span>
                  <button
                    type="button"
                    disabled={confirmingImport || activeBatch.valid_rows === 0}
                    onClick={handleConfirmImport}
                    className="px-4 py-1.5 bg-[#FFE1C3] text-[#2C2624] border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] disabled:opacity-50"
                  >
                    {confirmingImport ? "Confirming..." : `✓ Confirm & Submit Ready Rows (${activeBatch.valid_rows})`}
                  </button>
                </div>

                <div className="overflow-x-auto max-h-80 bg-white border-2 border-[#2C2624]">
                  <table className="min-w-full divide-y divide-black text-left text-[11px]">
                    <thead className="bg-[#FEF7EC] font-black uppercase sticky top-0">
                      <tr>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">#</th>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">Product / Match</th>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">Brand / Unit / Price</th>
                        <th className="px-2 py-1.5 border-r border-[#2C2624]">Validation &amp; Warnings</th>
                        <th className="px-2 py-1.5 text-right">Action</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y border-[#2C2624] font-bold">
                      {(activeBatch.rows || []).map((r: any) => (
                        <tr key={r.id} className={r.row_status === "error" ? "bg-[#B94D24]" : r.row_status === "rejected" ? "opacity-50" : ""}>
                          <td className="px-2 py-1.5 border-r border-[#2C2624] font-mono">{r.row_number}</td>
                          <td className="px-2 py-1.5 border-r border-[#2C2624]">
                            <input
                              type="text"
                              defaultValue={r.product_name || ""}
                              onBlur={(e) => {
                                if (e.target.value !== (r.product_name || "")) {
                                  handleUpdateImportRow(r.id, { product_name: e.target.value });
                                }
                              }}
                              className="w-full border border-[#2C2624] px-1.5 py-0.5 text-[11px]"
                            />
                            <div className="text-[10px] text-[#2C2624] mt-0.5">
                              {r.suggested_material_name ? `Match (${r.match_confidence}): ${r.suggested_material_name}` : "Unmatched"}
                            </div>
                          </td>
                          <td className="px-2 py-1.5 border-r border-[#2C2624]">
                            {r.brand || "—"} &bull; {r.unit} &bull; {r.unit_price_inr || "On RFQ"}
                          </td>
                          <td className="px-2 py-1.5 border-r border-[#2C2624]">
                            <span className="uppercase px-1.5 py-0.5 border border-[#2C2624] text-[9px] mr-1">{r.row_status}</span>
                            {r.duplicate_flag && <span className="text-[#7D301A] mr-1">⚠ {r.duplicate_reason}</span>}
                            {Array.isArray(r.validation_errors) && r.validation_errors.length > 0 && (
                              <span className="text-[#7D301A]">{r.validation_errors.join("; ")}</span>
                            )}
                          </td>
                          <td className="px-2 py-1.5 text-right">
                            {r.row_status !== "rejected" && (
                              <button
                                type="button"
                                onClick={() => handleUpdateImportRow(r.id, { row_status: "rejected" })}
                                className="px-2 py-0.5 bg-[#FFE1C3] text-[#7D301A] border border-[#2C2624] text-[10px] font-black uppercase"
                              >
                                Reject Row
                              </button>
                            )}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            )}

            {importHistory.length > 0 && (
              <div className="pt-2 border-t border-[#2C2624]/20">
                <div className="text-[11px] font-black uppercase mb-1">Recent Imports</div>
                <div className="flex flex-wrap gap-2">
                  {importHistory.slice(0, 5).map((b: any) => (
                    <button
                      key={b.id}
                      type="button"
                      onClick={async () => {
                        const detail = await fetchApi<any>(`/vendors/me/imports/${b.id}`, { headers: { Authorization: `Bearer ${token}` } });
                        setActiveBatch(detail);
                      }}
                      className="px-2.5 py-1 bg-white border border-[#2C2624] text-[10px] font-bold hover:bg-[#FFE1C3]"
                    >
                      {b.filename} ({b.file_type.toUpperCase()}) &bull; {b.status} ({b.confirmed_rows}/{b.total_rows})
                    </button>
                  ))}
                </div>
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
