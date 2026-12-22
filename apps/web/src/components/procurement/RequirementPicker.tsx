"use client";

import { useEffect, useId, useState } from "react";
import { fetchApi } from "@/lib/api";
import type { RequirementLineInput as Line } from "./RequirementFormView";

const control = "block mt-1 w-full min-w-0 border-2 border-[#2C2624] bg-white p-2 text-xs font-semibold focus:border-[#B94D24]";
const clearProduct = { brand_id: null, product_id: null, product_variant_id: null, orderable_variant_id: null,
  selected_product_label: null, selected_variant_label: null, verification_status: null };
const clearItem = { ...clearProduct, material_id: null, service_id: null, material_name: "", search_query: "",
  spec_notes: "", grade_type: "", size_dimensions: "", unit: "" };
export const goods = (kind?: string) => ["material", "equipment_purchase", "spare_part"].includes(kind || "material");

function useOptions(path: string, key?: string) {
  const [value, set] = useState<{path: string; rows: any[]; failed?: boolean}>({path:"", rows:[]});
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    fetchApi<any>(path, {signal:controller.signal}).then(data => {
      if (!controller.signal.aborted) set({path, rows:(key ? data[key] : data) || []});
    }).catch(() => {
      if (!controller.signal.aborted) set({path, rows:[], failed:true});
    });
    return () => controller.abort();
  }, [path, key]);
  return {...(value.path === path ? value : {rows:[],failed:false}),loading:!!path && value.path !== path};
}

export default function RequirementPicker({item, patch, categories, services, error}: {
  item: Line; patch: (change:Partial<Line>) => void; categories:any[]; services:any[]; error?:string;
}) {
  const id = useId();
  const material = goods(item.requirement_kind);
  const [open, show] = useState(false);
  const [active, highlight] = useState(-1);
  const [results, setResults] = useState<any[]>([]);
  const [status, setStatus] = useState("");
  const sub = useOptions(material && item.category_id ? "/catalogue/categories/" + item.category_id + "/subcategories" : "", "subcategories");
  const options = useOptions(item.material_id ? "/catalogue/materials/" + item.material_id + "/options" : "");
  const q = item.search_query.trim();
  useEffect(() => {
    setResults([]);
    highlight(-1);
    setStatus("");
    if (!open || q.length < 2) return;
    const controller = new AbortController();
    setStatus("Searching…");
    const timer = setTimeout(async () => {
      const params = new URLSearchParams({q, limit:"12"});
      const cat = material ? item.category_id : item.service_category_id;
      if (cat) params.set("category_id",cat);
      if (material && item.subcategory_id) params.set("subcategory_id",item.subcategory_id);
      try {
        const data = await fetchApi<{items:any[]}>((material ? "/catalogue/materials?" : "/services?")+params, {signal:controller.signal});
        if (!controller.signal.aborted) {
          setResults(data.items);
          setStatus(data.items.length ? "" : "No matches in this category.");
        }
      } catch {
        if (!controller.signal.aborted) setStatus("Search unavailable. Retry or enter a custom item.");
      }
    },250);
    return () => {clearTimeout(timer);controller.abort();};
  },[q, open, material, item.category_id, item.subcategory_id, item.service_category_id]);

  function select(row?:any) {
    show(false);
    if (!row) return;
    const inconsistent = /\btiles?\b/i.test(row.name) && /bags?/i.test(row.unit);
    patch({...clearProduct, material_name:row.name, search_query:row.name, material_id:material ? row.id : null,
      service_id:material ? null : row.id, service_category_id:material ? null : row.category?.id,
      category_id:row.category_id || null, subcategory_id:row.subcategory_id || null,
      subcategory_name:row.subcategory_name || row.category?.name || "General",
      unit: inconsistent ? "" : row.unit || row.pricing_unit || "", spec_notes:row.spec || row.rfq_details_prompt || item.spec_notes});
  }
  const paths = options.rows;
  const choices = (rows:any[], key:string, label:string) =>
    Array.from(new Map<string,string>(rows.filter(row=>row[key]).map(row=>[row[key],row[label]])).entries())
      .map(([value,name])=><option key={value} value={value}>{name}</option>);
  const products = paths.filter(row=>!item.brand_id || row.brand_id === item.brand_id);
  const variants = products.filter(row=>row.product_id === item.product_id);
  const packs = variants.filter(row=>row.variant_id === item.product_variant_id && row.orderable_id);
  return <div className="space-y-3 text-xs font-bold">
    <div className="grid gap-3 sm:grid-cols-3">
      <label>Requirement kind<select className={control} value={item.requirement_kind || "material"} onChange={e=>{
        show(false);
        patch({...clearItem, requirement_kind:e.target.value as Line["requirement_kind"], category_id:null, subcategory_id:null,
          subcategory_name:"General",service_category_id:null,capacity_or_workers:"",duration_text:""});
      }}>
        <option value="material">Construction material</option><option value="service">Construction service</option>
        <option value="equipment_purchase">Equipment purchase</option><option value="equipment">Equipment rental</option>
        <option value="spare_part">Spare part</option><option value="labour">Labour / trade crew</option>
      </select></label>
      {material ? <>
        <label>Category<select aria-label="Category" className={control} value={item.category_id || ""} onChange={e=>patch({...clearItem,
          category_id:e.target.value || null,subcategory_id:null,subcategory_name:"General"})}>
          <option value="">All categories</option>{choices(categories,"id","name")}
        </select></label>
        <label>Subcategory<select aria-label="Subcategory" className={control} disabled={!item.category_id} value={item.subcategory_id || ""}
          onChange={e=>patch({...clearItem,subcategory_id:e.target.value || null,
            subcategory_name:e.target.value ? e.target.selectedOptions[0].text : "General"})}>
          <option value="">{sub.loading ? "Loading..." : sub.failed ? "Unavailable" : "All subcategories"}</option>{choices(sub.rows,"id","name")}
        </select></label>
      </> : <label>Service category<select className={control} value={item.service_category_id || ""}
        onChange={e=>patch({...clearItem,service_category_id:e.target.value || null,subcategory_name:"General"})}>
        <option value="">All services</option>{choices(services,"id","name")}
      </select></label>}
    </div>
    <div onBlur={e=>{if (!e.currentTarget.contains(e.relatedTarget)) show(false);}}>
      <label htmlFor={id}>{material ? "Material" : "Service"} or custom name *</label>
      <input id={id} role="combobox" aria-autocomplete="list" aria-expanded={open && !!q} aria-controls={id+"-list"}
        aria-activedescendant={open && active>=0 ? id+"-"+active : undefined}
        className={control} value={item.search_query} placeholder={material ? "Search cement, steel, brick…" : "Search services…"}
        onFocus={()=>{if (!item.material_id && !item.service_id) show(true);}}
        onChange={e=>{
          show(true);
          const reset = item.material_id || item.service_id ? {...clearItem, category_id:null, subcategory_id:null, subcategory_name:"General"} : {};
          patch({...reset, ...clearProduct, material_name:e.target.value,search_query:e.target.value});
        }}
        onKeyDown={e=>{
          if (e.key==="Escape") show(false);
          if (["ArrowUp","ArrowDown"].includes(e.key)) {
            e.preventDefault(); show(true);
            const next = Math.max(0,Math.min(results.length,active+(e.key==="ArrowUp"?-1:1)));
            highlight(next);document.getElementById(id+"-"+next)?.scrollIntoView({block:"nearest"});
          }
          if (e.key==="Enter" && open) { e.preventDefault();select(results[active]); }
        }} />
      {error && <p role="alert">{error}</p>}
      {open && q && <div className="border-2 border-t-0 border-[#2C2624] bg-white">
        {status && <p role="status" className="p-2">{status}</p>}
        <div role="listbox" id={id+"-list"} className="max-h-60 overflow-y-auto">
          {[...results,null].map((row,i)=><button key={row?.id || "custom"} type="button" role="option" id={id+"-"+i}
            aria-selected={active===i} onMouseDown={e=>e.preventDefault()} onClick={()=>select(row)}
            className={"block w-full border-b p-2 text-left hover:bg-[#FFE1C3] "+(active===i ? "bg-[#FFE1C3]" : "")}>
            {row ? <><strong>{row.name}</strong><span className="block font-normal">
              {[row.category_name || row.category?.name,row.subcategory_name,row.unit || row.pricing_unit].filter(Boolean).join(" · ")}
            </span></> : "Use custom item “"+q+"”"}
          </button>)}
        </div>
      </div>}
    </div>
    {item.material_id && <>
      <div className="grid gap-3 sm:grid-cols-3">
        <label>Brand<select className={control} value={item.brand_id || ""} onChange={e=>patch({...clearProduct,brand_id:e.target.value || null})}>
          <option value="">No brand preference</option>{choices(paths,"brand_id","brand_name")}
        </select></label>
        <label>Product / model<select className={control} disabled={!products.length} value={item.product_id || ""} onChange={e=>{
          const product=products.find(row=>row.product_id===e.target.value);
          patch({...clearProduct,brand_id:product?.brand_id || item.brand_id,product_id:product?.product_id,selected_product_label:product?.product_name});
        }}>
          <option value="">Any product</option>{choices(products,"product_id","product_name")}
        </select></label>
        <label>Variant<select className={control} disabled={!variants.some(row=>row.variant_id)} value={item.product_variant_id || ""}
          onChange={e=>patch({product_variant_id:e.target.value || null,orderable_variant_id:null,
            selected_variant_label:e.target.value ? e.target.selectedOptions[0].text : null})}>
          <option value="">Any variant</option>{choices(variants,"variant_id","variant_name")}
        </select></label>
        {!!packs.length && <label>Pack / SKU<select className={control} value={item.orderable_variant_id || ""}
          onChange={e=>patch({orderable_variant_id:e.target.value || null})}><option value="">Any pack</option>
          {packs.map(row=><option key={row.orderable_id} value={row.orderable_id}>{row.display_label} {row.sku_code}</option>)}
        </select></label>}
      </div>
      {!paths.length && <p className="font-normal">{options.loading ? "Loading products..." : options.failed ? "Product options unavailable." : "No verified product options loaded."} Add specifications below or request a generic quote.</p>}
      {(!item.unit || item.unit==="Unit") && <p className="text-[#7D301A]">Confirm the unit for this material before submitting.</p>}
    </>}
  </div>;
}
