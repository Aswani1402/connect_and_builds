"use client";

import React, { useState, useEffect } from "react";
import { fetchApi } from "@/lib/api";

interface Category {
  id: string;
  name: string;
  subcategory_count?: number;
  subcategories_count?: number;
  material_count?: number;
  materials_count?: number;
}

interface Subcategory {
  id: string;
  name: string;
  material_count?: number;
  materials_count?: number;
}

interface Material {
  id: string;
  material_code?: string | null;
  category_id: string;
  subcategory_id: string;
  subcategory_name?: string | null;
  category_name?: string | null;
  grade_variant?: string | null;
  aliases?: string[];
  product_type?: string;
  brand_name?: string;
  product_name?: string;
  variant_name?: string;
  same_name_different_context?: boolean;
  name: string;
  spec: string | null;
  unit: string;
}

export default function CataloguePage() {
  const [categories, setCategories] = useState<Category[]>([]);
  const [subcategories, setSubcategories] = useState<Subcategory[]>([]);
  const [selectedCat, setSelectedCat] = useState<string>("");
  const [selectedSubcat, setSelectedSubcat] = useState<string>("");
  const [search, setSearch] = useState<string>("");
  const [materials, setMaterials] = useState<Material[]>([]);
  const [total, setTotal] = useState<number>(0);
  const [page, setPage] = useState<number>(1);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadError, setLoadError] = useState(false);
  const [retryCount, setRetryCount] = useState(0);
  const [cartCount, setCartCount] = useState<number>(0);
  const [cartNotice, setCartNotice] = useState<string | null>(null);

  useEffect(() => {
    try {
      const raw = localStorage.getItem("nb_requisition_cart");
      const cart = raw ? JSON.parse(raw) : [];
      setCartCount(Array.isArray(cart) ? cart.length : 0);
    } catch {
      setCartCount(0);
    }
  }, []);

  useEffect(() => {
    fetchApi<Category[]>("/catalogue/categories")
      .then((data) => {
        setCategories(data);
        try {
          const params = new URLSearchParams(window.location.search);
          const categoryName = params.get("category");
          if (categoryName) {
            const match = data.find((c) => c.name.toLowerCase() === categoryName.toLowerCase());
            if (match) setSelectedCat(match.id);
          }
        } catch {
          // ignore
        }
      })
      .catch((err) => console.error("Error loading categories:", err));
  }, []);

  const addToCart = (material: any) => {
    try {
      const raw = localStorage.getItem("nb_requisition_cart");
      const parsed = raw ? JSON.parse(raw) : [];
      const cart = Array.isArray(parsed) ? parsed : [];
      if (!cart.find((item: any) => item.material_id === material.id)) {
        cart.push({
          material_id: material.id,
          material_name: material.name,
          subcategory_name: material.subcategory_name || "General",
          unit: material.unit || "Unit",
          quantity: 1,
        });
      }
      localStorage.setItem("nb_requisition_cart", JSON.stringify(cart));
      setCartCount(cart.length);
      setCartNotice(`${material.name} added to requisition cart.`);
      setTimeout(() => setCartNotice(null), 2500);
    } catch {
      // ignore storage errors
    }
  };

  const clearCart = () => {
    localStorage.removeItem("nb_requisition_cart");
    setCartCount(0);
  };

  useEffect(() => {
    if (!selectedCat) {
      setSubcategories([]);
      setSelectedSubcat("");
      return;
    }
    const controller = new AbortController();
    setSubcategories([]);
    fetchApi<{ subcategories: Subcategory[] } | Subcategory[]>(`/catalogue/categories/${selectedCat}/subcategories`, { signal: controller.signal })
      .then((res) => {
        if (!controller.signal.aborted) setSubcategories(Array.isArray(res) ? res : res.subcategories || []);
      })
      .catch(() => { if (!controller.signal.aborted) setSubcategories([]); });
    return () => controller.abort();
  }, [selectedCat]);

  useEffect(() => {
    setLoading(true);
    setLoadError(false);
    const params = new URLSearchParams({
      page: page.toString(),
      limit: "30",
    });
    if (selectedCat) params.append("category_id", selectedCat);
    if (selectedSubcat) params.append("subcategory_id", selectedSubcat);
    if (search) params.append("q", search);

    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      fetchApi<{ items: Material[]; total: number }>(`/catalogue/materials?${params.toString()}`, {
        signal: controller.signal,
      })
        .then((res) => {
          if (controller.signal.aborted) return;
          setMaterials(res.items);
          setTotal(res.total);
        })
        .catch((err) => {
          if (controller.signal.aborted) return;
          console.error("Error loading materials:", err);
          setLoadError(true);
          setMaterials([]);
          setTotal(0);
        })
        .finally(() => { if (!controller.signal.aborted) setLoading(false); });
    }, search ? 200 : 0);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [selectedCat, selectedSubcat, search, page, retryCount]);

  return (
    <div className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-10 space-y-8">
      <div>
        <h1 className="text-3xl font-extrabold text-[#2C2624]">Materials Catalogue</h1>
        <p className="text-sm text-[#2C2624] mt-1">
          Browse and search 6,319 verified construction material specifications across India.
        </p>
      </div>

      {/* Filters Strip */}
      <div className="flex flex-col lg:flex-row gap-4 bg-white p-4 border-2 border-[#2C2624] shadow-[3px_3px_0px_#2C2624]">
        <div className="min-w-0 flex-1">
          <input
            type="search"
            aria-label="Search catalogue"
            placeholder="Search by material, product, brand or specification"
            value={search}
            onChange={(e) => {
              setSearch(e.target.value);
              setPage(1);
            }}
            className="w-full border-2 border-[#2C2624] bg-white px-4 py-2.5 text-sm font-bold text-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition focus:border-[#7D301A] focus:outline-none focus:ring-2 focus:ring-[#B94D24] focus:ring-offset-2 focus:ring-offset-[#FEF7EC]"
          />
        </div>
        <div className="w-full lg:w-64">
          <select
            aria-label="Material category"
            value={selectedCat}
            onChange={(e) => {
              setSelectedCat(e.target.value);
              setSelectedSubcat("");
              setPage(1);
            }}
            className="w-full border-2 border-[#2C2624] bg-white px-3 py-2.5 text-sm font-bold text-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition focus:border-[#7D301A] focus:outline-none focus:ring-2 focus:ring-[#B94D24] focus:ring-offset-2 focus:ring-offset-[#FEF7EC]"
          >
            <option value="">All Categories</option>
            {categories.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name} ({c.material_count ?? c.materials_count ?? 0})
              </option>
            ))}
          </select>
        </div>
        {subcategories.length > 0 && (
          <div className="w-full lg:w-64">
            <select
              aria-label="Material subcategory"
              value={selectedSubcat}
              onChange={(e) => {
                setSelectedSubcat(e.target.value);
                setPage(1);
              }}
              className="w-full border-2 border-[#2C2624] bg-white px-3 py-2.5 text-sm font-bold text-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition focus:border-[#7D301A] focus:outline-none focus:ring-2 focus:ring-[#B94D24] focus:ring-offset-2 focus:ring-offset-[#FEF7EC]"
            >
              <option value="">All Subcategories</option>
              {subcategories.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({s.material_count ?? s.materials_count ?? 0})
                </option>
              ))}
            </select>
          </div>
        )}
      </div>

      {/* Materials Table */}
      <div className="overflow-hidden border-2 border-[#2C2624] bg-white shadow-[3px_3px_0px_#2C2624]">
        <div className="flex flex-wrap justify-between items-center gap-2 border-b-2 border-[#2C2624] bg-[#FEF7EC] px-4 py-3 sm:px-6">
          <span className="text-xs font-semibold text-[#2C2624] uppercase tracking-wider">
            {loading ? "Loading materials…" : loadError ? "Catalogue unavailable" : `Showing ${materials.length} of ${total} Materials`}
          </span>
          <span className="text-xs text-[#2C2624]">Page {page}</span>
        </div>

        {loading ? (
          <div role="status" className="py-16 text-center text-sm text-[#2C2624]">Loading verified catalogue data...</div>
        ) : loadError ? (
          <div role="alert" className="space-y-3 p-8 text-center text-sm font-bold">
            <p>Could not load the catalogue. Please try again.</p>
            <button type="button" onClick={() => setRetryCount((count) => count + 1)} className="border-2 border-[#2C2624] bg-[#FFE1C3] px-4 py-3">Retry</button>
          </div>
        ) : materials.length === 0 ? (
          <div role="status" className="space-y-3 p-8 text-center text-sm font-bold">
            <p>No materials match the current search and filters.</p>
            <button type="button" onClick={() => { setSearch(""); setSelectedCat(""); setSelectedSubcat(""); setPage(1); }} className="border-2 border-[#2C2624] bg-[#FFE1C3] px-4 py-3">Clear filters</button>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="min-w-full divide-y-2 divide-[#2C2624] text-left text-sm">
              <thead className="bg-[#FFE1C3] text-[#2C2624] text-xs font-black uppercase tracking-wide">
                <tr>
                  <th className="px-4 py-2.5 sm:px-6">Category / Subcategory</th>
                  <th className="px-4 py-2.5 sm:px-6">Material type / Product</th>
                  <th className="px-4 py-2.5 sm:px-6">Standard Unit</th>
                  <th className="px-4 py-2.5 text-right sm:px-6">Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#2C2624]">
                {materials.map((m) => (
                  <tr key={m.id} className="hover:bg-[#FFE1C3]/50 transition">
                    <td className="max-w-md px-4 py-3 font-medium text-[#2C2624] sm:px-6">
                      <div className="text-xs font-bold">{m.category_name}</div>
                      {m.subcategory_name}
                      {m.same_name_different_context && (
                        <div className="text-xs text-[#7D301A]">Name also used in other sections</div>
                      )}
                    </td>
                    <td className="px-4 py-3 font-semibold text-[#2C2624] sm:px-6">
                      <a href={`/catalogue/${m.id}`} className="hover:text-[#7D301A] hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]">
                        {m.name}
                      </a>
                      {m.product_name && (
                        <div className="mt-1 text-xs font-normal">
                          {[m.product_type !== m.name && m.product_type, m.brand_name, m.product_name, m.variant_name]
                            .filter(Boolean).join(" / ")}
                        </div>
                      )}
                      {m.grade_variant && (
                        <span className="ml-2 text-[11px] font-mono text-[#2C2624]">({m.grade_variant})</span>
                      )}
                    </td>
                    <td className="px-4 py-3 sm:px-6">
                      <span className="inline-block border border-[#2C2624] bg-[#FEF7EC] px-2 py-1 text-xs font-bold text-[#2C2624]">
                        {m.unit}
                      </span>
                    </td>
                    <td className="whitespace-nowrap px-4 py-3 text-right sm:px-6">
                      <a
                        href={`/catalogue/${m.id}`}
                        className="mr-3 text-xs font-black uppercase tracking-wide text-[#2C2624] underline underline-offset-4 transition hover:text-[#B94D24] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]"
                      >
                        Vendors →
                      </a>
                      <button
                        onClick={() => addToCart(m)}
                        className="border-2 border-[#2C2624] bg-[#FFE1C3] px-2.5 py-1.5 text-xs font-black uppercase tracking-wide text-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition hover:bg-[#B94D24] hover:text-white active:translate-x-[1px] active:translate-y-[1px] active:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]"
                      >
                        + Requisition
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {/* Pagination */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t-2 border-[#2C2624] bg-[#FEF7EC] px-4 py-3 sm:px-6">
          <button
            disabled={loading || loadError || page <= 1}
            onClick={() => setPage((p) => Math.max(1, p - 1))}
            className="border-2 border-[#2C2624] bg-white px-3.5 py-2 text-xs font-black uppercase tracking-wide text-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition hover:bg-[#FFE1C3] disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]"
          >
            Previous
          </button>
          <span className="text-xs text-[#2C2624]">Page {page}</span>
          <button
            disabled={loading || loadError || page * 30 >= total}
            onClick={() => setPage((p) => p + 1)}
            className="border-2 border-[#2C2624] bg-white px-3.5 py-2 text-xs font-black uppercase tracking-wide text-[#2C2624] shadow-[2px_2px_0px_#2C2624] transition hover:bg-[#FFE1C3] disabled:cursor-not-allowed disabled:opacity-40 disabled:shadow-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#B94D24] focus-visible:ring-offset-2 focus-visible:ring-offset-[#FEF7EC]"
          >
            Next
          </button>
        </div>
      </div>

      {cartNotice && (
        <div className="fixed bottom-24 right-4 z-50 px-4 py-2 bg-[#2C2624] text-white text-xs font-black uppercase border-2 border-[#2C2624] shadow-[3px_3px_0px_#B94D24]">
          ✓ {cartNotice}
        </div>
      )}

      {cartCount > 0 && (
        <div className="fixed bottom-4 left-4 right-4 sm:left-auto z-50 flex items-center gap-2 bg-white border-4 border-[#2C2624] shadow-[4px_4px_0px_#2C2624] p-2">
          <a
            href="/post-requirement?cart=1"
            className="px-4 py-2.5 bg-[#B94D24] text-white font-black text-xs uppercase border-2 border-[#2C2624] shadow-[2px_2px_0px_#2C2624] hover:translate-x-[1px] hover:translate-y-[1px] hover:shadow-none transition"
          >
            🛒 Requisition Cart ({cartCount}) → Post Requirement
          </a>
          <button
            onClick={clearCart}
            className="px-2.5 py-2 bg-white text-[#2C2624] font-black text-[10px] uppercase border-2 border-[#2C2624]"
          >
            Clear
          </button>
        </div>
      )}
    </div>
  );
}
